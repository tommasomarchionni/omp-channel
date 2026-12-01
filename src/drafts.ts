import { randomUUID } from "node:crypto";
import { buildDraft, type DraftReport, MAX_DRAFT_PER_REPORT, messageIdsIn } from "./protocol.js";
import { cleanReasoning } from "./redact.js";
import { lastWholeSymbol, splitSymbols, takePiece, within } from "./reasoning.js";
import { ReplyArgumentsReader } from "./reply-arguments.js";
import { textsOf } from "./turn.js";

/** How often the text that has gathered leaves for the adapter. */
export const DRAFT_INTERVAL_MS = 500;
/** Reports waiting to be sent, the one in flight included. Past it new text waits and joins. */
export const MAX_WAITING_DRAFTS = 20;
/** How long one report may take before the next one is sent. */
export const DRAFT_TIMEOUT_MS = 5_000;

const MAX_REMEMBERED = 1000;

export interface DraftOptions {
  readonly send: (report: DraftReport) => Promise<void>;
  /** The conversation of a message that has no reply or report yet, undefined otherwise. */
  readonly conversationOfOpen: (messageId: string) => string | undefined;
  readonly log: (line: string) => void;
  /** Name of the reply tool, whose arguments are read. */
  readonly replyTool: string;
  /** The longest reply (`limits.maxReplyLength`): no draft says more. */
  readonly maxLength: number;
  /** Also report the plain text of the model, which becomes the reply (`replies.plainText`). */
  readonly fromText: boolean;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  /** Time between two sendings of the text that has gathered (tests shorten it). */
  readonly intervalMs?: number | undefined;
}

/** One draft: the text for one message from one source, under one draftId. */
interface Draft {
  readonly draftId: string;
  readonly replyTo: string;
  readonly conversationId: string;
  /** Raw text not reported yet. */
  buffer: string;
  /** A run with no break was hidden: what follows of it is dropped. */
  skipping: boolean;
  /** Characters reported so far, for the limit. */
  length: number;
  /** The limit is reached: nothing more is taken. */
  full: boolean;
  /** The raw text was cut at the limit: nothing more is taken. */
  cut: boolean;
  /** Something was reported, so the draft gets its final report. */
  reported: boolean;
  /** Closed or dropped: nothing more is taken or reported. */
  done: boolean;
}

/** The arguments of a reply call being written. */
interface ReplySource {
  readonly reader: ReplyArgumentsReader;
  /** Text read before the messageId was known. */
  held: string;
  draft: Draft | undefined;
  /** The messageId is not one that can be answered: nothing is reported. */
  ignored: boolean;
}

/** The plain text of the assistant message being written. */
interface TextSource {
  draft: Draft | undefined;
  ignored: boolean;
  /** Text was taken from an earlier block: the next one starts on a new line. */
  separatorDue: boolean;
}

/**
 * Tells the adapter what the model writes as its answer, before the reply leaves (docs/protocol.md,
 * "Drafts"). Two sources: the `text` argument of a reply call while the model writes it, and, when
 * `fromText` is set, the plain text of the model, which becomes the reply at the end of the run.
 *
 * Each source gets its own draftId. The text is cut where no secret can be split, cleaned like the
 * reasoning, kept to the reply limit, and sent in order, one report at a time. A draft ends with a
 * final report when its source is complete. Nothing here waits for the adapter or throws.
 */
export class DraftReports {
  readonly #options: DraftOptions;
  /** Messages of the last prompt that carried some, oldest first. */
  #messages: string[] = [];
  /** Reply calls of the assistant message being written, by content index. */
  readonly #replies = new Map<number, ReplySource>();
  #text: TextSource | undefined;
  /** Drafts that may still take text. */
  readonly #open = new Set<Draft>();
  #seq = 0;
  #queue: Promise<void> = Promise.resolve();
  #waiting = 0;
  #refused = false;
  #broken = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: DraftOptions) {
    this.#options = options;
  }

  /** A message entered the session (`message_start`). */
  heard(message: unknown): void {
    this.#guard(() => {
      if (typeof message !== "object" || message === null) {
        return;
      }
      const { role, content, synthetic } = message as Record<string, unknown>;
      if (role === "assistant") {
        // A new answer: what the previous one left open is complete.
        this.#closeSources();
        return;
      }
      if (role !== "user" && role !== "developer") {
        return;
      }
      const ids = textsOf(content).flatMap(messageIdsIn);
      if (ids.length > 0) {
        const kept = this.#messages.filter((id) => !ids.includes(id));
        this.#messages = [...kept, ...ids].slice(-MAX_REMEMBERED);
      } else if (role === "user" && synthetic !== true) {
        // A person typed at the terminal: the plain text that follows is not for the service.
        this.#messages = [];
      }
    });
  }

  /** One event of the stream of the model (`message_update`). */
  update(event: unknown): void {
    this.#guard(() => {
      if (typeof event !== "object" || event === null) {
        return;
      }
      const { type, contentIndex, delta, partial } = event as Record<string, unknown>;
      if (type === "start") {
        // Oh My Pi starts the answer again: what was written is abandoned.
        this.#closeSources();
        return;
      }
      if (typeof contentIndex !== "number") {
        return;
      }
      switch (type) {
        case "toolcall_start":
        case "toolcall_delta":
          this.#replyPiece(contentIndex, partial, typeof delta === "string" ? delta : "");
          return;
        case "toolcall_end": {
          const source = this.#replies.get(contentIndex);
          this.#replies.delete(contentIndex);
          if (source?.draft !== undefined) {
            this.#close(source.draft);
          }
          return;
        }
        case "text_start":
          // Oh My Pi joins the text blocks of an answer with a line break.
          if (this.#text?.draft !== undefined) {
            this.#text.separatorDue = true;
          }
          return;
        case "text_delta":
          if (this.#options.fromText && typeof delta === "string") {
            this.#textPiece(delta);
          }
          return;
        default:
          return;
      }
    });
  }

  /** A message is complete (`message_end`): the drafts of an answer are complete with it. */
  ended(message: unknown): void {
    this.#guard(() => {
      if (
        typeof message === "object" &&
        message !== null &&
        (message as Record<string, unknown>).role === "assistant"
      ) {
        this.#closeSources();
      }
    });
  }

  /**
   * The reply or the failure report of a message is leaving: its open drafts take no more text.
   * Reports already made still leave while the message is open; none waits for them.
   */
  stop(messageId: string): void {
    this.#guard(() => {
      for (const draft of this.#open) {
        if (draft.replyTo === messageId) {
          this.#drop(draft);
        }
      }
    });
  }

  /** The session goes to another conversation of its own. */
  reset(): void {
    this.#guard(() => {
      this.#messages = [];
      for (const draft of this.#open) {
        this.#drop(draft);
      }
      this.#replies.clear();
      this.#text = undefined;
      clearTimeout(this.#timer);
      this.#timer = undefined;
    });
  }

  #replyPiece(index: number, partial: unknown, delta: string): void {
    let source = this.#replies.get(index);
    if (source === undefined) {
      if (toolNameAt(partial, index) !== this.#options.replyTool) {
        return;
      }
      source = { reader: new ReplyArgumentsReader(), held: "", draft: undefined, ignored: false };
      this.#replies.set(index, source);
    }
    if (source.ignored || delta === "") {
      return;
    }
    const text = source.reader.feed(delta);
    if (source.reader.failed) {
      source.ignored = true;
      if (source.draft !== undefined) {
        this.#close(source.draft);
      }
      return;
    }
    if (source.draft === undefined) {
      source.held = keepRaw(source.held + text, this.#options.maxLength);
      const messageId = source.reader.messageId;
      if (messageId === undefined) {
        return;
      }
      const draft = this.#start(messageId);
      if (draft === undefined) {
        source.ignored = true;
        source.held = "";
        return;
      }
      source.draft = draft;
      this.#add(draft, source.held);
      source.held = "";
    } else {
      this.#add(source.draft, text);
    }
    if (source.reader.textEnded) {
      this.#close(source.draft);
    }
  }

  #textPiece(delta: string): void {
    const source: TextSource = this.#text ?? {
      draft: undefined,
      ignored: false,
      separatorDue: false,
    };
    this.#text = source;
    if (source.ignored || delta === "") {
      return;
    }
    if (source.draft === undefined) {
      // The answer starts at its first character that is not a space: the reply is trimmed.
      const start = delta.trimStart();
      if (start === "") {
        return;
      }
      const target = [...this.#messages]
        .reverse()
        .find((id) => this.#options.conversationOfOpen(id) !== undefined);
      const draft = target === undefined ? undefined : this.#start(target);
      if (draft === undefined) {
        source.ignored = true;
        return;
      }
      source.draft = draft;
      source.separatorDue = false;
      this.#add(draft, start);
      return;
    }
    const text = source.separatorDue ? `\n${delta}` : delta;
    source.separatorDue = false;
    this.#add(source.draft, text);
  }

  /** A new draft for an open message, or undefined when the message cannot be answered. */
  #start(replyTo: string): Draft | undefined {
    const conversationId = this.#options.conversationOfOpen(replyTo);
    if (conversationId === undefined) {
      return undefined;
    }
    const draftId = this.#options.newId?.() ?? randomUUID();
    const draft: Draft = {
      draftId,
      replyTo,
      conversationId,
      buffer: "",
      skipping: false,
      length: 0,
      full: false,
      cut: false,
      reported: false,
      done: false,
    };
    this.#open.add(draft);
    return draft;
  }

  #add(draft: Draft, text: string): void {
    if (draft.done || draft.full || draft.cut || text === "") {
      return;
    }
    const joined = draft.buffer + text;
    // Raw text past the limit can never be reported. The limit is checked again on the cleaned
    // text, which may be shorter: the margin keeps what it could still say.
    const max = this.#options.maxLength - draft.length + RAW_MARGIN;
    draft.buffer = keepRaw(joined, max);
    draft.cut = draft.buffer.length < joined.length;
    this.#schedule();
  }

  /** The source of the draft is complete: what is left goes now, the last report final. */
  #close(draft: Draft): void {
    if (draft.done) {
      return;
    }
    draft.done = true;
    this.#open.delete(draft);
    const rest = draft.skipping ? draft.buffer.replace(/^\S*/, "") : draft.buffer;
    draft.buffer = "";
    const cleaned = draft.full ? "" : cleanReasoning(rest);
    if (!draft.reported && cleaned === "") {
      // Nothing was said: there is nothing to close.
      return;
    }
    const pieces = splitSymbols(cleaned, MAX_DRAFT_PER_REPORT);
    pieces.forEach((piece, at) => {
      this.#report(draft, piece, at === pieces.length - 1);
    });
  }

  /** The draft ends without a final report: its message is answered or the session moved on. */
  #drop(draft: Draft): void {
    draft.done = true;
    draft.buffer = "";
    this.#open.delete(draft);
  }

  /** Every source of the answer being written is complete. */
  #closeSources(): void {
    for (const source of this.#replies.values()) {
      if (source.draft !== undefined) {
        this.#close(source.draft);
      }
    }
    this.#replies.clear();
    if (this.#text?.draft !== undefined) {
      this.#close(this.#text.draft);
    }
    this.#text = undefined;
  }

  #schedule(): void {
    if (this.#timer !== undefined) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#guard(() => this.#tick());
    }, this.#options.intervalMs ?? DRAFT_INTERVAL_MS);
    this.#timer.unref?.();
  }

  /** One report for each draft that has text that can leave. */
  #tick(): void {
    let more = false;
    for (const draft of this.#open) {
      if (this.#options.conversationOfOpen(draft.replyTo) === undefined) {
        this.#drop(draft);
        continue;
      }
      if (this.#waiting >= MAX_WAITING_DRAFTS) {
        // The adapter is slow: the text waits and leaves together later. Nothing is dropped,
        // so the pieces of a draft never have a hole.
        more = more || draft.buffer !== "";
        continue;
      }
      const piece = takePiece(draft);
      const cleaned = piece === undefined ? "" : cleanReasoning(piece);
      if (cleaned !== "") {
        this.#report(draft, cleaned, false);
      }
      more = more || draft.buffer !== "";
    }
    if (more) {
      this.#schedule();
    }
  }

  /** Queues one report, kept to the reply limit. */
  #report(draft: Draft, text: string, final: boolean): void {
    let piece = text;
    const room = this.#options.maxLength - draft.length;
    if (piece.length > room) {
      piece = piece.slice(0, lastWholeSymbol(piece, Math.max(0, room)));
      draft.full = true;
      draft.buffer = "";
    }
    if (piece === "" && !final) {
      return;
    }
    draft.length += piece.length;
    draft.reported = true;
    const report = buildDraft(
      draft.conversationId,
      draft.replyTo,
      { draftId: draft.draftId, text: piece, final, seq: this.#seq },
      this.#options.now?.() ?? new Date(),
    );
    this.#seq += 1;
    this.#waiting += 1;
    this.#queue = this.#queue.then(() => this.#deliver(report));
  }

  /** One attempt, while the message is still open. A refusal is logged once. */
  async #deliver(report: DraftReport): Promise<void> {
    try {
      if (this.#options.conversationOfOpen(report.replyTo) === undefined) {
        // The reply or the failure report went first: nothing more is said about the message.
        return;
      }
      await within(this.#options.send(report), DRAFT_TIMEOUT_MS);
      this.#refused = false;
    } catch (error) {
      if (!this.#refused) {
        const name = error instanceof Error ? error.name : "unknown";
        this.#options.log(`a draft was not reported (${name})`);
      }
      this.#refused = true;
    } finally {
      this.#waiting -= 1;
    }
  }

  /** An unexpected error never reaches Oh My Pi: it is logged once and drafts go on. */
  #guard(work: () => void): void {
    try {
      work();
    } catch (error) {
      if (!this.#broken) {
        const name = error instanceof Error ? error.name : "unknown";
        this.#options.log(`drafts met an error (${name})`);
      }
      this.#broken = true;
    }
  }
}

/** The name of the tool call at `index` of the message being written, when it has one. */
function toolNameAt(partial: unknown, index: number): string | undefined {
  if (typeof partial !== "object" || partial === null) {
    return undefined;
  }
  const content = (partial as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const block = content[index] as { type?: unknown; name?: unknown } | undefined;
  return block?.type === "toolCall" && typeof block.name === "string" ? block.name : undefined;
}

/** Raw text past the limit, kept beyond it for what cleaning may shorten. */
const RAW_MARGIN = 2 * MAX_DRAFT_PER_REPORT;

/**
 * The start of raw text, at most `max` characters. A longer text is cut at its last space or line
 * break, so the cut never leaves half a secret that cleaning would no longer recognize.
 */
function keepRaw(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const start = text.slice(0, lastWholeSymbol(text, Math.max(0, max)));
  const space = Math.max(start.lastIndexOf(" "), start.lastIndexOf("\n"), start.lastIndexOf("\t"));
  return space === -1 ? "" : start.slice(0, space + 1);
}
