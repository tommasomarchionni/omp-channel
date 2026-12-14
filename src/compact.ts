import type { ContextReading, SetTimer } from "./context.js";
import {
  buildCompacted,
  buildCompaction,
  COMPACT_SUMMARY_MAX_LENGTH,
  type CompactEvent,
  type CompactionFields,
  type CompactFailureCode,
  type OutboundCompacted,
  type OutboundCompaction,
} from "./protocol.js";
import { cleanReason, cleanSummary } from "./redact.js";

/** The fixed reasons a service receives when a compaction does not run. */
export const EXPIRED_REASON = "The request expired before the compaction could start";
export const BUSY_REASON = "Another compaction is running or waiting";
export const NOT_CURRENT_REASON = "The conversation is not the open one";
export const COMPACT_SWITCHED_REASON = "The agent moved to another session before it compacted";
export const COMPACT_CLOSED_REASON = "The agent was closed before it compacted";
export const NO_COMPACT_REASON = "This Oh My Pi cannot compact from an extension";

/** Waits before each attempt to deliver an outcome. */
const ATTEMPT_DELAYS_MS: readonly number[] = [0, 1_000, 5_000];
const MAX_REMEMBERED = 1000;

/** The part of the Oh My Pi session that a compaction uses. */
export interface CompactSession {
  /** No run in progress. */
  isIdle(): boolean;
  /** Oh My Pi holds messages that will start a run. */
  hasPendingMessages(): boolean;
  /** Asks Oh My Pi to compact. Rejects when it refuses or fails. */
  compact(instructions: string | undefined): Promise<void>;
  /** The context use now, undefined when Oh My Pi gives no numbers. */
  usage(): ContextReading | undefined;
}

export interface CompactRequestsOptions {
  readonly session: CompactSession;
  /** Undefined: the transport does not take outcomes, they are only logged. */
  readonly send: ((outcome: OutboundCompacted) => Promise<void>) | undefined;
  /** The open conversation of the dispatcher. */
  readonly activeConversation: () => string | undefined;
  /**
   * Runs `fn` between two inbound events, so no message is being handed to Oh My Pi while the
   * compaction starts.
   */
  readonly exclusive: (fn: () => Promise<void>) => Promise<void>;
  /** Whether the error text of Oh My Pi may be sent (`failures.includeReason`). */
  readonly includeReason: boolean;
  readonly now: () => Date;
  /** A requested compaction is starting now. */
  readonly started?: (event: CompactEvent) => void;
  readonly timer: SetTimer;
  readonly wait: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
}

interface Waiting {
  readonly event: CompactEvent;
  readonly cancelExpiry: () => void;
}

/**
 * The `compact` requests of a service (docs/protocol.md, section 3.6). A request is answered once
 * and runs at most once. It waits while a run is in progress or Oh My Pi holds messages that will
 * start one, so the compaction never cuts into a turn; it is refused when it has expired, when it
 * is not for the open conversation, or while another compaction runs or waits.
 */
export class CompactRequests {
  readonly #options: CompactRequestsOptions;
  readonly #seen = new Set<string>();
  #waiting: Waiting | undefined;
  #running = false;
  #automatic = false;
  /** The entry of the last `session_compact` event while a compaction of ours runs. */
  #entry: Record<string, unknown> | undefined;
  #noAdapterLogged = false;

  constructor(options: CompactRequestsOptions) {
    this.#options = options;
  }

  /** Takes a request from the dispatcher. Never waits: the outcome goes to the service later. */
  submit(event: CompactEvent): "admitted" | "duplicate" {
    if (this.#seen.has(event.requestId)) {
      return "duplicate";
    }
    this.#remember(event.requestId);
    if (this.#expired(event)) {
      this.#fail(event, "expired", EXPIRED_REASON);
    } else if (event.conversationId !== this.#options.activeConversation()) {
      this.#fail(event, "not-current", NOT_CURRENT_REASON);
    } else if (this.#waiting !== undefined || this.#running || this.#automatic) {
      this.#fail(event, "busy", BUSY_REASON);
    } else {
      const expiresIn = Date.parse(event.expiresAt) - this.#options.now().getTime();
      const cancelExpiry = this.#options.timer(expiresIn, () => {
        if (this.#waiting?.event === event) {
          this.#waiting = undefined;
          this.#fail(event, "expired", EXPIRED_REASON);
        }
      });
      this.#waiting = { event, cancelExpiry };
      this.poke();
    }
    return "admitted";
  }

  /** A run ended, or anything else that may let a waiting request start. */
  poke(): void {
    if (this.#waiting === undefined || this.#running || !this.#ready()) {
      return;
    }
    void this.#options.exclusive(async () => this.#start());
  }

  /** Oh My Pi wrote a compaction entry (`session_compact`). */
  compacted(entry: unknown): void {
    if (this.#running && isRecord(entry)) {
      this.#entry = entry;
    }
  }

  /** Oh My Pi started (true) or ended (false) a compaction of its own. */
  automatic(running: boolean): void {
    this.#automatic = running;
    if (!running) {
      this.poke();
    }
  }

  /** The session goes away: a waiting request is answered, with `attempts` delays. */
  async abandon(reason: string, delays: readonly number[] = ATTEMPT_DELAYS_MS): Promise<void> {
    const waiting = this.#waiting;
    if (waiting === undefined) {
      return;
    }
    this.#waiting = undefined;
    waiting.cancelExpiry();
    await this.#deliver(
      this.#outcome(waiting.event, { outcome: "failed", code: "closed", reason }),
      delays,
    );
  }

  #ready(): boolean {
    const { session } = this.#options;
    return session.isIdle() && !session.hasPendingMessages() && !this.#automatic;
  }

  /** Runs between two inbound events: the checks and the call to Oh My Pi see the same state. */
  async #start(): Promise<void> {
    const waiting = this.#waiting;
    if (waiting === undefined || this.#running || !this.#ready()) {
      return;
    }
    const { event } = waiting;
    this.#waiting = undefined;
    waiting.cancelExpiry();
    if (this.#expired(event)) {
      this.#fail(event, "expired", EXPIRED_REASON);
      return;
    }
    if (event.conversationId !== this.#options.activeConversation()) {
      this.#fail(event, "not-current", NOT_CURRENT_REASON);
      return;
    }
    this.#running = true;
    this.#entry = undefined;
    const before = this.#options.session.usage();
    this.#options.started?.(event);
    // Oh My Pi takes the call now; the dispatcher goes on while the compaction runs, and Oh My Pi
    // holds the messages it is given until the compaction ends.
    const running = this.#options.session.compact(event.instructions);
    void this.#finish(event, running, before);
  }

  async #finish(
    event: CompactEvent,
    running: Promise<void>,
    before: ContextReading | undefined,
  ): Promise<void> {
    let outcome: OutboundCompacted;
    try {
      await running;
      const entry = this.#entry;
      const after = this.#options.session.usage();
      const summary =
        typeof entry?.summary === "string"
          ? cleanSummary(entry.summary, COMPACT_SUMMARY_MAX_LENGTH)
          : undefined;
      outcome = this.#outcome(event, {
        outcome: "done",
        beforeTokens: before?.usedTokens ?? count(entry?.tokensBefore),
        afterTokens: after?.usedTokens ?? count(entry?.tokensAfter),
        summary,
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : undefined;
      outcome = this.#outcome(event, {
        outcome: "failed",
        code: "error",
        reason: this.#options.includeReason && text !== undefined ? cleanReason(text) : undefined,
      });
    } finally {
      this.#running = false;
      this.#entry = undefined;
    }
    await this.#deliver(outcome);
  }

  #fail(event: CompactEvent, code: CompactFailureCode, reason: string): void {
    void this.#deliver(this.#outcome(event, { outcome: "failed", code, reason }));
  }

  #outcome(event: CompactEvent, result: Parameters<typeof buildCompacted>[2]): OutboundCompacted {
    return buildCompacted(event.conversationId, event.requestId, result, this.#options.now());
  }

  async #deliver(
    outcome: OutboundCompacted,
    delays: readonly number[] = ATTEMPT_DELAYS_MS,
  ): Promise<void> {
    const send = this.#options.send;
    if (send === undefined) {
      if (!this.#noAdapterLogged) {
        this.#noAdapterLogged = true;
        this.#options.log("a compaction outcome was not sent: the transport does not take it");
      }
      return;
    }
    let failure = "unknown";
    for (const delay of delays) {
      if (delay > 0) {
        await this.#options.wait(delay);
      }
      try {
        await send(outcome);
        return;
      } catch (error) {
        failure = error instanceof Error ? error.name : "unknown";
      }
    }
    this.#options.log(`a compaction outcome was not reported (${failure})`);
  }

  #expired(event: CompactEvent): boolean {
    return this.#options.now().getTime() >= Date.parse(event.expiresAt);
  }

  #remember(requestId: string): void {
    this.#seen.add(requestId);
    if (this.#seen.size > MAX_REMEMBERED) {
      const oldest = this.#seen.values().next();
      if (oldest.value !== undefined) {
        this.#seen.delete(oldest.value);
      }
    }
  }
}

/** A token count Oh My Pi wrote, or undefined when it is not one. */
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface CompactionReportsOptions {
  /** Undefined: the transport does not take these reports. */
  readonly send: ((report: OutboundCompaction) => Promise<void>) | undefined;
  readonly usage: () => ContextReading | undefined;
  readonly activeConversation: () => string | undefined;
  readonly includeReason: boolean;
  readonly now: () => Date;
  readonly log: (line: string) => void;
}

/** The reasons of an automatic compaction that did not compact. */
export const COMPACT_INTERRUPTED_REASON = "The compaction was interrupted";
export const COMPACT_NOTHING_REASON = "There was nothing to compact";

/**
 * The compactions Oh My Pi does on its own (`auto_compaction_start` and `_end`), and the start of
 * the requested ones (docs/protocol.md, section 14.1). Reports go one after the other, so the end
 * never passes its start; a refused one is only logged, and Oh My Pi never waits for them.
 */
export class CompactionReports {
  readonly #options: CompactionReportsOptions;
  #running: { conversationId: string; before: number | undefined } | undefined;
  #sent: Promise<void> = Promise.resolve();

  constructor(options: CompactionReportsOptions) {
    this.#options = options;
  }

  /** A requested compaction starts. */
  requested(event: CompactEvent): void {
    this.#send({
      conversationId: event.conversationId,
      state: "started",
      requestId: event.requestId,
    });
  }

  /** Oh My Pi starts a compaction of its own. */
  started(): void {
    const conversationId = this.#options.activeConversation();
    if (conversationId === undefined) {
      return;
    }
    this.#running = { conversationId, before: this.#options.usage()?.usedTokens };
    this.#send({ conversationId, state: "started" });
  }

  /** Oh My Pi ended a compaction of its own, with its event. */
  ended(event: unknown): void {
    const running = this.#running;
    if (running === undefined) {
      return;
    }
    this.#running = undefined;
    const data = isRecord(event) ? event : {};
    const { conversationId } = running;
    const error = typeof data.errorMessage === "string" ? data.errorMessage : undefined;
    if (data.aborted === true || data.skipped === true || error !== undefined) {
      const reason =
        data.aborted === true
          ? COMPACT_INTERRUPTED_REASON
          : data.skipped === true
            ? COMPACT_NOTHING_REASON
            : this.#options.includeReason && error !== undefined
              ? cleanReason(error)
              : undefined;
      this.#send({ conversationId, state: "failed", reason });
      return;
    }
    const result = isRecord(data.result) ? data.result : {};
    const before = running.before ?? count(result.tokensBefore);
    const after = this.#options.usage()?.usedTokens;
    this.#send({
      conversationId,
      state: "done",
      beforeTokens: before,
      // A reading not taken again since the compaction says nothing of its result.
      afterTokens: before === undefined || (after ?? before) < before ? after : undefined,
      summary:
        typeof result.summary === "string"
          ? cleanSummary(result.summary, COMPACT_SUMMARY_MAX_LENGTH)
          : undefined,
    });
  }

  #send(report: CompactionFields): void {
    const send = this.#options.send;
    if (send === undefined) {
      return;
    }
    const built = buildCompaction(report, this.#options.now());
    this.#sent = this.#sent
      .then(() => send(built))
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error.name : "unknown";
        this.#options.log(`a compaction report was not sent (${failure})`);
      });
  }
}
