import { randomUUID } from "node:crypto";
import type { SendUserMessageOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { type ChannelAdapter, refusalMessage } from "./adapter.js";
import type { ChannelConfig } from "./config.js";
import {
  type AgentStatus,
  buildFailure,
  buildReply,
  buildStatus,
  buildUpdate,
  type CompactEvent,
  formatForSession,
  formatPeerNotice,
  type ImageRefusal,
  type InboundEvent,
  type MessageAttachment,
  type MessageEvent,
  type ParseResult,
  type PeerNoticeEvent,
  parseImagesReceipt,
  type ReplyImage,
  type ReplyQuestion,
  UPDATE_MAX_LENGTH,
} from "./protocol.js";
import { cleanAnswer, cleanReason, cleanUpdate } from "./redact.js";
import { inboundIds, NO_REPLY_REASON, type Segment } from "./turn.js";

/** What happened to an inbound event. The outcomes marked as acknowledged may be acked. */
export type AdmitOutcome =
  | "admitted"
  | "duplicate"
  | "ignored"
  | "refused"
  | "rejected"
  | "dropped";

export const ACKNOWLEDGED_OUTCOMES: ReadonlySet<AdmitOutcome> = new Set([
  "admitted",
  "duplicate",
  "ignored",
]);

/** The part of the Oh My Pi session that the dispatcher uses. */
export interface SessionPort {
  send(content: string, options: SendUserMessageOptions): Promise<void>;
  abort(): void;
  isIdle(): boolean;
}

export interface DispatcherOptions {
  readonly config: ChannelConfig;
  readonly session: SessionPort;
  readonly adapter: ChannelAdapter | undefined;
  readonly log: (line: string) => void;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Waits between two attempts to deliver (tests replace it). */
  readonly wait?: (ms: number) => Promise<void>;
  /**
   * Called before a reply or a failure report for `messageId` leaves: what must reach the service
   * first. Undefined
   * when there is nothing to wait for. It must settle on its own in a short time.
   */
  readonly beforeOutcome?: (messageId: string) => Promise<void> | undefined;
  /**
   * Takes a `compact` event in its turn among the inbound events. It must not wait for the
   * compaction. Without it a `compact` event is acknowledged and ignored.
   */
  readonly compact?: (event: CompactEvent) => "admitted" | "duplicate";
  /** True: the model can read attachments with the attachment tool, and is told so. */
  readonly attachments?: boolean;
  /** True when the model has the peer tools: peer notices then enter the session. */
  readonly peers?: boolean;
  /** Called after the open conversation was closed by the service. */
  readonly closed?: (conversationId: string) => void;
}

/**
 * The outcome of a reply. `questionRefused`: the reply was accepted, its question was not shown,
 * for the reason the service gave (cleaned: one line, secrets hidden). `images`: present when not
 * every image of the reply was shown. `suggestionNotShown`: the suggestion passed with this reply
 * was not shown, and why (left out here, or refused by the service).
 */
export type ReplyResult =
  | {
      ok: true;
      questionRefused?: string;
      images?: ImagesNotShown;
      suggestionNotShown?: string;
      summaryWanted?: true;
    }
  | { ok: false; reason: string };

/** The outcome of a suggestion kept for the answer that the end of the run sends. */
export type SuggestionResult = { ok: true } | { ok: false; reason: string };

/** The images of a reply that the service did not show. */
export interface ImagesNotShown {
  /** Those it named, in the order of the reply, with cleaned reasons. */
  readonly refused: readonly ImageRefusal[];
  /** How many more are missing from its count. */
  readonly unnamed: number;
}

/**
 * The outcome of an update. `refused`: the service did not show it, for the reason it gave (a known
 * code or a cleaned sentence). `unsupported`: the service has no updates. `ok: false`: it was not
 * sent at all.
 */
export type UpdateResult =
  | { ok: true; refused?: string; unsupported?: true }
  | { ok: false; reason: string };

const MAX_REMEMBERED = 1000;

/** Waits before each attempt to deliver what the end of a run owes the service. */
const ATTEMPT_DELAYS_MS: readonly number[] = [0, 1_000, 5_000];

/** The reply a message gets when the answer to a later one covers it. */
export const IMAGE_NOT_CONFIRMED_REASON =
  "the service did not confirm that it showed it (it may not take images)";
export const ANSWERED_LATER_TEXT = "Answered together with a later message.";
export const UNDELIVERED_REASON = "The agent answered, but the answer could not be delivered";
export const CLOSED_REASON = "The agent was closed before it answered";
export const SWITCHED_REASON = "The agent moved to another session before it answered";
/** Why a suggestion was not shown, in words for the model. */
export const SUGGESTION_UNSUPPORTED = "this service does not take suggestions";
export const SUGGESTION_ALREADY_GIVEN = "one was already given for this message";
export const SUGGESTION_TOO_LATE =
  "the answer to this message is already final, and a suggestion goes only with the answer";

/**
 * Applies inbound events to the agent session, one at a time and in arrival order.
 *
 * - One conversation is open at a time. Messages of another conversation are refused and are not
 *   acknowledged, so the service delivers them again once the open conversation closes.
 * - A message is admitted once. Duplicates (same messageId, or same delivery) are acknowledged
 *   without running again.
 * - Interrupt stops the current turn only. Tool results already produced stay in the session.
 * - Agent state is reported to the service for the open conversation.
 * - A message is never left waiting: when a run ends, or the session goes away, every message
 *   without a reply gets the final answer of the model, a note, or a failure report.
 */
export class Dispatcher {
  readonly #options: DispatcherOptions;
  #queue: Promise<unknown> = Promise.resolve();
  #pending = 0;
  #active: string | undefined;
  readonly #remembered = new RecentSet(MAX_REMEMBERED);
  readonly #conversationOf = new RecentMap<string>(MAX_REMEMBERED);
  /** The attachments of admitted messages that have some. */
  readonly #attachmentsOf = new RecentMap<readonly MessageAttachment[]>(MAX_REMEMBERED);
  readonly #answered = new RecentSet(MAX_REMEMBERED);
  readonly #reportedFailed = new RecentSet(MAX_REMEMBERED);
  /** Messages whose end is being sent now, so a second end of a run does not send it twice. */
  readonly #settling = new Set<string>();
  /** Admitted messages that have neither a reply nor a report yet, oldest first. */
  readonly #waiting = new Set<string>();
  /** Message ids that have entered the session, oldest first. */
  readonly #entered = new RecentSet(MAX_REMEMBERED);
  /** Messages whose suggestion was given: kept for their answer, or sent with it. One each. */
  readonly #suggested = new RecentSet(MAX_REMEMBERED);
  /** Suggestions kept for the answer that the end of the run sends (plain-text answers). */
  readonly #heldSuggestions = new RecentMap<string>(MAX_REMEMBERED);

  constructor(options: DispatcherOptions) {
    this.#options = options;
  }

  get activeConversation(): string | undefined {
    return this.#active;
  }

  /** The conversation of a message that has no reply or report yet, undefined otherwise. */
  conversationOfOpen(messageId: string): string | undefined {
    return this.#isOpen(messageId) ? this.#conversationOf.get(messageId) : undefined;
  }

  /** A message entered the session: it is remembered even if a compaction removes it later. */
  heard(message: unknown): void {
    for (const messageId of inboundIds(message)) {
      this.#entered.add(messageId);
    }
  }

  /** The messages that entered the session and have no reply or report yet, oldest first. */
  get enteredOpenMessages(): string[] {
    return this.#entered.values().filter((messageId) => this.#isOpen(messageId));
  }

  submit(event: InboundEvent, deliveryId?: string): Promise<AdmitOutcome> {
    if (this.#pending >= this.#options.config.limits.maxPending) {
      return Promise.resolve("dropped");
    }
    this.#pending += 1;
    const run = this.#queue.then(async () => {
      try {
        return await this.#apply(event, deliveryId);
      } finally {
        this.#pending -= 1;
      }
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Runs `fn` after the inbound events submitted before it, and before those submitted after it
   * are applied. It does not count toward `maxPending`.
   */
  exclusive(fn: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Reports the agent state for the open conversation. Best effort: errors are logged. */
  setStatus(status: AgentStatus): void {
    const conversation = this.#active;
    const adapter = this.#options.adapter;
    if (conversation === undefined || adapter?.status === undefined) {
      return;
    }
    adapter.status(buildStatus(conversation, status, this.#now())).catch((error: unknown) => {
      this.#options.log(`status was not reported (${errorName(error)})`);
    });
  }

  /**
   * An attachment the model may read: one listed by a message admitted in this session, while that
   * message's conversation is the open one.
   */
  findAttachment(
    messageId: string,
    attachmentId: string,
  ): ParseResult<{ conversationId: string; attachment: MessageAttachment }> {
    const conversationId = this.#conversationOf.get(messageId);
    if (conversationId === undefined) {
      return { ok: false, reason: "unknown messageId" };
    }
    if (conversationId !== this.#active) {
      return { ok: false, reason: "the conversation of that message is closed" };
    }
    const attachment = this.#attachmentsOf.get(messageId)?.find((item) => item.id === attachmentId);
    if (attachment === undefined) {
      return { ok: false, reason: "that message has no attachment with this id" };
    }
    return { ok: true, value: { conversationId, attachment } };
  }

  /** The conversation of a message of this session, while it is the open one. */
  openConversationOf(messageId: string): string | undefined {
    const conversationId = this.#conversationOf.get(messageId);
    return conversationId === this.#active ? conversationId : undefined;
  }

  /** True when a reply to this message can be handed to an adapter. */
  canReply(messageId: string): boolean {
    return this.#conversationOf.get(messageId) !== undefined && this.#options.adapter !== undefined;
  }

  /**
   * Keeps a suggestion for the answer to this message that has not left yet: it goes with that
   * answer (the final text at the end of the run, or a later reply), and is dropped when the run
   * ends without one. One per message; never after the answer.
   */
  holdSuggestion(messageId: string, suggestion: string): SuggestionResult {
    if (this.#conversationOf.get(messageId) === undefined) {
      return { ok: false, reason: "unknown messageId" };
    }
    if (this.#options.adapter === undefined) {
      return { ok: false, reason: "replies are not configured" };
    }
    if (this.#options.adapter.suggestions !== true) {
      return { ok: false, reason: SUGGESTION_UNSUPPORTED };
    }
    if (!this.#isOpen(messageId)) {
      return { ok: false, reason: SUGGESTION_TOO_LATE };
    }
    if (this.#suggested.has(messageId)) {
      return { ok: false, reason: SUGGESTION_ALREADY_GIVEN };
    }
    this.#heldSuggestions.set(messageId, suggestion);
    this.#suggested.add(messageId);
    return { ok: true };
  }

  async reply(
    messageId: string,
    text: string,
    question?: ReplyQuestion,
    images: readonly ReplyImage[] = [],
    suggestion?: string,
  ): Promise<ReplyResult> {
    const conversation = this.#conversationOf.get(messageId);
    if (conversation === undefined) {
      return { ok: false, reason: "unknown messageId" };
    }
    const adapter = this.#options.adapter;
    if (adapter === undefined) {
      return { ok: false, reason: "replies are not configured" };
    }
    // A suggestion goes only with the first answer to a message, to a service that takes it: the
    // one kept for this answer, or the one of this call.
    const held = this.#heldSuggestions.get(messageId);
    let notShown: string | undefined;
    let sent: string | undefined;
    if (this.#answered.has(messageId)) {
      notShown = suggestion === undefined ? undefined : SUGGESTION_TOO_LATE;
    } else if (held !== undefined) {
      sent = held;
      notShown = suggestion === undefined ? undefined : SUGGESTION_ALREADY_GIVEN;
    } else if (suggestion !== undefined) {
      if (adapter.suggestions !== true) {
        notShown = SUGGESTION_UNSUPPORTED;
      } else if (this.#suggested.has(messageId)) {
        notShown = SUGGESTION_ALREADY_GIVEN;
      } else {
        sent = suggestion;
      }
    }
    const reply = buildReply(
      conversation,
      messageId,
      text,
      { messageId: this.#newId(), at: this.#now() },
      question,
      images,
      sent,
    );
    await this.#outcomeIsNext(messageId);
    try {
      const receipt = await adapter.reply(reply);
      this.#answered.add(messageId);
      this.#waiting.delete(messageId);
      this.#heldSuggestions.delete(messageId);
      if (sent !== undefined) {
        this.#suggested.add(messageId);
        if (typeof receipt?.suggestionRefused === "string") {
          const reason = cleanReason(receipt.suggestionRefused) ?? "no reason given";
          if (sent === suggestion) {
            notShown = reason;
          } else {
            this.#options.log("the service did not show the suggestion of an answer");
          }
        }
      }
      const refused =
        question !== undefined && typeof receipt?.questionRefused === "string"
          ? (cleanReason(receipt.questionRefused) ?? "no reason given")
          : undefined;
      const imagesMissing = imagesNotShown(receipt?.images, images.length);
      return {
        ok: true,
        ...(refused === undefined ? {} : { questionRefused: refused }),
        ...(imagesMissing === undefined ? {} : { images: imagesMissing }),
        ...(notShown === undefined ? {} : { suggestionNotShown: notShown }),
        ...(receipt?.summaryWanted === true ? { summaryWanted: true as const } : {}),
      };
    } catch (error) {
      const detail = refusalMessage(error) ?? `the request failed (${errorName(error)})`;
      return { ok: false, reason: `the service did not accept the reply: ${detail}` };
    }
  }

  /**
   * A short update for the person while the agent works on a message. The service decides on the
   * limits (how many, how often, twice in a row); here only what cannot be sent is refused: an
   * unknown message, one that already has its reply, text that is empty after cleaning.
   */
  async update(messageId: string, text: string): Promise<UpdateResult> {
    const conversation = this.#conversationOf.get(messageId);
    if (conversation === undefined) {
      return { ok: false, reason: "unknown messageId" };
    }
    const adapter = this.#options.adapter;
    if (adapter?.update === undefined) {
      return { ok: true, unsupported: true };
    }
    if (this.#answered.has(messageId)) {
      return { ok: true, refused: "agent_update_closed" };
    }
    const clean = cleanUpdate(text, UPDATE_MAX_LENGTH);
    if (clean === undefined) {
      return { ok: false, reason: "text must be a non-empty string" };
    }
    const update = buildUpdate(conversation, messageId, clean, {
      messageId: this.#newId(),
      at: this.#now(),
    });
    try {
      const receipt = await adapter.update(update);
      if (receipt?.unsupported === true) {
        return { ok: true, unsupported: true };
      }
      if (typeof receipt?.refused === "string") {
        return { ok: true, refused: cleanReason(receipt.refused) ?? "no reason given" };
      }
      return { ok: true };
    } catch (error) {
      const detail = refusalMessage(error) ?? `the request failed (${errorName(error)})`;
      return { ok: false, reason: detail };
    }
  }

  /**
   * Closes what a finished run left open. For each message without a reply or a report: the final
   * text of the model as its reply (when the run completed with one), a note when a later message
   * got the answer, or a failure report. Refused calls are tried again, and a message that could
   * not be closed stays open for the end of the next run.
   */
  async settle(segments: readonly Segment[]): Promise<void> {
    const order = segments.flatMap((segment) => segment.messageIds);
    const open = new Set(order.filter((messageId) => this.#isOpen(messageId)));
    // Taken before the first wait.
    for (const messageId of open) {
      this.#settling.add(messageId);
    }
    try {
      for (const segment of segments) {
        const mine = segment.messageIds.filter((messageId) => open.has(messageId));
        // Covered: a message that came after it already has its answer.
        const covered = mine.filter((messageId) =>
          order.slice(order.indexOf(messageId) + 1).some((later) => this.#answered.has(later)),
        );
        await this.#close(
          segment,
          mine.filter((id) => !covered.includes(id)),
          covered,
        );
      }
    } finally {
      for (const messageId of open) {
        this.#settling.delete(messageId);
        // A suggestion goes only with the answer the run ended with: it is not kept for later.
        this.#heldSuggestions.delete(messageId);
      }
    }
  }

  /** The session goes away: every open message is reported, with one attempt. */
  async abandon(reason: string): Promise<void> {
    const open = [...this.#waiting].filter((messageId) => this.#isOpen(messageId));
    for (const messageId of open) {
      this.#heldSuggestions.delete(messageId);
    }
    await Promise.all(open.map((messageId) => this.#reportFailure(messageId, reason, [0])));
  }

  /** True while some admitted message has neither a reply nor a report. */
  get hasOpenMessages(): boolean {
    return [...this.#waiting].some((messageId) => this.#isOpen(messageId));
  }

  async #close(segment: Segment, due: string[], covered: string[]): Promise<void> {
    const { config } = this.#options;
    const newest = due.at(-1);
    const text =
      newest !== undefined && config.replies.fromFinalText && segment.text !== undefined
        ? cleanAnswer(segment.text, config.limits.maxReplyLength)
        : undefined;
    // A kept suggestion goes only with the final text: never with a note or a failure report.
    for (const messageId of [...covered, ...due]) {
      if (messageId !== newest || text === undefined) {
        this.#heldSuggestions.delete(messageId);
      }
    }
    let notes = covered;
    if (newest !== undefined && text !== undefined) {
      if (await this.#deliverReply(newest, text)) {
        notes = [...covered, ...due.slice(0, -1)];
      } else {
        for (const messageId of due) {
          await this.#reportFailure(messageId, UNDELIVERED_REASON);
        }
      }
    } else {
      const reason =
        segment.reason ?? (segment.outcome === "completed" ? NO_REPLY_REASON : undefined);
      for (const messageId of due) {
        await this.#reportFailure(messageId, reason);
      }
    }
    for (const messageId of notes) {
      if (!(await this.#deliverReply(messageId, ANSWERED_LATER_TEXT))) {
        await this.#reportFailure(messageId, UNDELIVERED_REASON);
      }
    }
  }

  #isOpen(messageId: string): boolean {
    return (
      this.#conversationOf.get(messageId) !== undefined &&
      !this.#answered.has(messageId) &&
      !this.#reportedFailed.has(messageId) &&
      !this.#settling.has(messageId)
    );
  }

  async #deliverReply(messageId: string, text: string): Promise<boolean> {
    for (const delay of ATTEMPT_DELAYS_MS) {
      await this.#wait(delay);
      // The model may have answered while this waited.
      if (this.#answered.has(messageId) || (await this.reply(messageId, text)).ok) {
        return true;
      }
    }
    this.#options.log("an answer could not be delivered");
    return false;
  }

  async #reportFailure(
    messageId: string,
    reason: string | undefined,
    delays: readonly number[] = ATTEMPT_DELAYS_MS,
  ): Promise<void> {
    const conversation = this.#conversationOf.get(messageId);
    if (conversation === undefined) {
      return;
    }
    const adapter = this.#options.adapter;
    if (adapter?.failure === undefined) {
      this.#options.log("a message got no answer and the adapter does not report failures");
      return;
    }
    const shown =
      this.#options.config.failures.includeReason && reason !== undefined
        ? cleanReason(reason)
        : undefined;
    const report = buildFailure(conversation, messageId, shown, {
      messageId: this.#newId(),
      at: this.#now(),
    });
    await this.#outcomeIsNext(messageId);
    let failure = "unknown";
    for (const delay of delays) {
      await this.#wait(delay);
      if (this.#answered.has(messageId)) {
        return;
      }
      try {
        await adapter.failure(report);
        this.#reportedFailed.add(messageId);
        this.#waiting.delete(messageId);
        return;
      } catch (error) {
        failure = errorName(error);
      }
    }
    this.#options.log(`failure was not reported (${failure})`);
  }

  async #outcomeIsNext(messageId: string): Promise<void> {
    const pending = this.#options.beforeOutcome?.(messageId);
    if (pending !== undefined) {
      await pending;
    }
  }

  async #wait(ms: number): Promise<void> {
    if (ms === 0) {
      return;
    }
    await (this.#options.wait?.(ms) ?? new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async #apply(event: InboundEvent, deliveryId: string | undefined): Promise<AdmitOutcome> {
    const { config, session } = this.#options;
    if (event.type === "message") {
      return this.#applyMessage(event, config);
    }
    if (event.type === "compact") {
      // Deduplicated by requestId, which a redelivery keeps.
      return this.#options.compact?.(event) ?? "ignored";
    }
    if (event.type === "peer_notice") {
      return this.#applyPeerNotice(event);
    }

    const key = deliveryId === undefined ? undefined : `delivery:${deliveryId}`;
    if (key !== undefined && this.#remembered.has(key)) {
      return "duplicate";
    }
    if (event.conversationId !== this.#active) {
      return "ignored";
    }

    if (event.type === "interrupt") {
      if (!session.isIdle()) {
        session.abort();
      }
      if (key !== undefined) {
        this.#remembered.add(key);
      }
      await this.#notify(
        () => this.#options.adapter?.interrupt?.(event.conversationId),
        "interrupt",
      );
      return "admitted";
    }

    this.#active = undefined;
    if (key !== undefined) {
      this.#remembered.add(key);
    }
    this.#options.closed?.(event.conversationId);
    await this.#notify(() => this.#options.adapter?.close?.(event.conversationId), "close");
    return "admitted";
  }

  async #applyMessage(event: MessageEvent, config: ChannelConfig): Promise<AdmitOutcome> {
    const key = `message:${event.messageId}`;
    if (this.#remembered.has(key)) {
      return "duplicate";
    }
    if (this.#active !== undefined && this.#active !== event.conversationId) {
      return "refused";
    }
    const options: SendUserMessageOptions = {
      deliverAs: config.delivery.deliverAs,
      attribution: event.attribution,
    };
    try {
      await this.#options.session.send(
        formatForSession(event, config.context.include, {
          plainText: config.replies.plainText,
          images: config.replies.images,
          attachments: this.#options.attachments === true,
          suggestions: this.#options.adapter?.suggestions === true,
        }),
        options,
      );
    } catch (error) {
      this.#options.log(`message ${event.messageId} was not admitted (${errorName(error)})`);
      return "rejected";
    }
    this.#active = event.conversationId;
    this.#remembered.add(key);
    this.#conversationOf.set(event.messageId, event.conversationId);
    if (event.attachments !== undefined) {
      this.#attachmentsOf.set(event.messageId, event.attachments);
    }
    this.#waiting.add(event.messageId);
    return "admitted";
  }

  /**
   * A notice opens no conversation and owes no reply. It always waits for the end of what the agent
   * is doing, whatever `delivery.deliverAs` says, and it is never attributed to a person.
   */
  async #applyPeerNotice(event: PeerNoticeEvent): Promise<AdmitOutcome> {
    if (this.#options.peers !== true) {
      return "ignored";
    }
    const key = `peer:${event.messageId}`;
    if (this.#remembered.has(key)) {
      return "duplicate";
    }
    try {
      await this.#options.session.send(formatPeerNotice(event), {
        deliverAs: "followUp",
        attribution: "agent",
      });
    } catch (error) {
      this.#options.log(`a peer notice was not admitted (${errorName(error)})`);
      return "rejected";
    }
    this.#remembered.add(key);
    return "admitted";
  }

  async #notify(call: () => Promise<void> | undefined, label: string): Promise<void> {
    try {
      await call();
    } catch (error) {
      this.#options.log(`${label} was not reported (${errorName(error)})`);
    }
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  #newId(): string {
    return this.#options.newId?.() ?? randomUUID();
  }
}

/**
 * Reads what a receipt says about the `sent` images of a reply. A receipt that does not speak of
 * images comes from a service that does not know them: none was shown. Undefined: all were shown.
 */
function imagesNotShown(raw: unknown, sent: number): ImagesNotShown | undefined {
  if (sent === 0) {
    return undefined;
  }
  const receipt = parseImagesReceipt(raw);
  if (receipt === undefined) {
    const refused = Array.from({ length: sent }, (_, index) => ({
      index,
      reason: IMAGE_NOT_CONFIRMED_REASON,
    }));
    return { refused, unnamed: 0 };
  }
  const reasons = new Map<number, string>();
  for (const { index, reason } of receipt.refused ?? []) {
    if (Number.isInteger(index) && index >= 0 && index < sent && !reasons.has(index)) {
      reasons.set(index, cleanReason(reason) ?? "no reason given");
    }
  }
  const refused = [...reasons]
    .sort(([a], [b]) => a - b)
    .map(([index, reason]) => ({ index, reason }));
  const unnamed = Math.max(0, sent - refused.length - receipt.shown);
  return refused.length === 0 && unnamed === 0 ? undefined : { refused, unnamed };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

class RecentSet {
  readonly #values = new Set<string>();
  readonly #capacity: number;

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  has(value: string): boolean {
    return this.#values.has(value);
  }

  /** Oldest first. */
  values(): string[] {
    return [...this.#values];
  }

  delete(value: string): void {
    this.#values.delete(value);
  }

  add(value: string): void {
    this.#values.add(value);
    if (this.#values.size > this.#capacity) {
      const oldest = this.#values.values().next();
      if (oldest.value !== undefined) {
        this.#values.delete(oldest.value);
      }
    }
  }
}

class RecentMap<V> {
  readonly #values = new Map<string, V>();
  readonly #capacity: number;

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  get(key: string): V | undefined {
    return this.#values.get(key);
  }

  delete(key: string): void {
    this.#values.delete(key);
  }

  set(key: string, value: V): void {
    this.#values.set(key, value);
    if (this.#values.size > this.#capacity) {
      const oldest = this.#values.keys().next();
      if (oldest.value !== undefined) {
        this.#values.delete(oldest.value);
      }
    }
  }
}
