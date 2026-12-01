import { randomUUID } from "node:crypto";
import { buildReasoning, messageIdsIn, type OutboundReasoning } from "./protocol.js";
import { cleanReasoning, HIDDEN_MARK, openKeyBlockAt, SECRET_LEAD } from "./redact.js";
import { textsOf } from "./turn.js";

/** The most text one report carries, in characters. */
export const MAX_REASONING_PER_REPORT = 4_000;
/** The most reasoning kept for one message, in bytes. The start is kept, the rest is dropped. */
export const MAX_REASONING_BYTES = 64 * 1024;
/** How often the text that has gathered leaves for the service. */
export const REASONING_INTERVAL_MS = 500;
/** Reports waiting to be sent, the one in flight included. More are dropped. */
export const MAX_WAITING_REASONING = 100;
/** How long one report may take before the next one is sent. */
export const REASONING_TIMEOUT_MS = 5_000;
/** How long a reply or a failure report waits for the reasoning that comes before it. */
export const REASONING_FLUSH_TIMEOUT_MS = 1_000;

const MAX_REMEMBERED = 1000;
/** Between two blocks of thinking of one message. */
const BLOCK_SEPARATOR = "\n\n";

/** The events of Oh My Pi's `message_update` that carry thinking. Other events are not read. */
export type ThinkingEvent =
  | { readonly type: "thinking_start"; readonly contentIndex: number }
  | { readonly type: "thinking_delta"; readonly contentIndex: number; readonly delta: string }
  | { readonly type: "thinking_end"; readonly contentIndex: number };

export interface ReasoningOptions {
  readonly send: (report: OutboundReasoning) => Promise<void>;
  /** The conversation of a message that has no reply or report yet, undefined otherwise. */
  readonly conversationOfOpen: (messageId: string) => string | undefined;
  readonly log: (line: string) => void;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  /** Time between two sendings of the text that has gathered (tests shorten it). */
  readonly intervalMs?: number | undefined;
}

interface Message {
  readonly conversationId: string;
  /** Cleaned text waiting to leave is cut from here; this is the raw text since the last report. */
  buffer: string;
  /** Bytes taken in so far, for the limit. */
  taken: number;
  seq: number;
  truncated: boolean;
  /** Something was taken in, so the next block starts after a blank line. */
  hasText: boolean;
  separatorDue: boolean;
  /** A run with no break was hidden: what follows of it is dropped. */
  skipping: boolean;
}

/**
 * Tells the service what the agent thinks while it works on a message (docs/protocol.md,
 * "Reasoning"). The text of a message is cut into pieces at places where no secret can be split,
 * cleaned, and sent in order, one report at a time, about twice a second. The work belongs to the
 * newest open message of the last prompt that carried one. Nothing is said about a prompt typed at
 * the terminal. The reports never hold the agent back.
 */
export class ReasoningReports {
  readonly #options: ReasoningOptions;
  #messages: string[] = [];
  readonly #states = new Map<string, Message>();
  /** The block of thinking being written, by its index in the message, and the message it is for. */
  readonly #blocks = new Map<number, string>();
  /** Messages that have their last report: nothing more is said about them. */
  readonly #closed = new Set<string>();
  #queue: Promise<void> = Promise.resolve();
  #waiting = 0;
  #refused = false;
  #dropped = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: ReasoningOptions) {
    this.#options = options;
  }

  /** A message entered the session. */
  heard(message: unknown): void {
    if (typeof message !== "object" || message === null) {
      return;
    }
    const { role, content, synthetic } = message as Record<string, unknown>;
    if (role !== "user" && role !== "developer") {
      return;
    }
    const ids = textsOf(content).flatMap(messageIdsIn);
    if (ids.length > 0) {
      const kept = this.#messages.filter((id) => !ids.includes(id));
      this.#messages = [...kept, ...ids].slice(-MAX_REMEMBERED);
    } else if (role === "user" && synthetic !== true) {
      // A person typed at the terminal: what follows is not for the service.
      this.#messages = [];
      this.#blocks.clear();
    }
  }

  /** One event of the stream of the model. Only the thinking ones count. */
  update(event: unknown): void {
    if (typeof event !== "object" || event === null) {
      return;
    }
    const thinking = event as Partial<ThinkingEvent> & { type?: unknown };
    const index = thinking.contentIndex;
    if (typeof index !== "number") {
      return;
    }
    if (thinking.type === "thinking_start") {
      this.#begin(index);
    } else if (thinking.type === "thinking_delta" && typeof thinking.delta === "string") {
      this.#add(index, thinking.delta);
    } else if (thinking.type === "thinking_end") {
      this.#blocks.delete(index);
    }
  }

  /**
   * The message has its reply or its failure report: what is left goes now, as the last piece.
   * Resolves when the reports made so far have left, or after a short wait.
   */
  finish(messageId: string): Promise<void> | undefined {
    for (const [index, owner] of this.#blocks) {
      if (owner === messageId) {
        this.#blocks.delete(index);
      }
    }
    const state = this.#states.get(messageId);
    this.#states.delete(messageId);
    this.#remember(messageId);
    if (state !== undefined && (state.seq > 0 || state.buffer !== "")) {
      this.#drain(messageId, state, true);
    }
    return this.#waiting === 0
      ? undefined
      : within(this.#queue, REASONING_FLUSH_TIMEOUT_MS).catch(() => {});
  }

  /** The session goes to another conversation of its own. */
  reset(): void {
    this.#messages = [];
    this.#states.clear();
    this.#blocks.clear();
    this.#stop();
  }

  #begin(index: number): void {
    const target = [...this.#messages]
      .reverse()
      .find((id) => this.#options.conversationOfOpen(id) !== undefined && !this.#closed.has(id));
    if (target === undefined) {
      this.#blocks.delete(index);
      return;
    }
    this.#blocks.set(index, target);
    const state = this.#states.get(target);
    if (state?.hasText === true) {
      state.separatorDue = true;
    }
  }

  #add(index: number, delta: string): void {
    const replyTo = this.#blocks.get(index);
    if (replyTo === undefined || delta === "") {
      return;
    }
    const conversationId = this.#options.conversationOfOpen(replyTo);
    if (conversationId === undefined || this.#closed.has(replyTo)) {
      // The message is answered: a delta after that is not said.
      this.#blocks.delete(index);
      return;
    }
    let state = this.#states.get(replyTo);
    if (state === undefined) {
      state = {
        conversationId,
        buffer: "",
        taken: 0,
        seq: 0,
        truncated: false,
        hasText: false,
        separatorDue: false,
        skipping: false,
      };
      remember(this.#states, replyTo, state);
    }
    if (state.truncated) {
      return;
    }
    let text = state.separatorDue ? `${BLOCK_SEPARATOR}${delta}` : delta;
    state.separatorDue = false;
    const room = MAX_REASONING_BYTES - state.taken;
    if (Buffer.byteLength(text) > room) {
      text = fitBytes(text, room);
      state.truncated = true;
    }
    state.taken += Buffer.byteLength(text);
    state.hasText = state.hasText || text !== "";
    state.buffer += text;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#timer !== undefined) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#tick();
    }, this.#options.intervalMs ?? REASONING_INTERVAL_MS);
    this.#timer.unref?.();
  }

  #stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** One report for each message that has text waiting. */
  #tick(): void {
    let more = false;
    for (const [replyTo, state] of this.#states) {
      if (this.#options.conversationOfOpen(replyTo) === undefined) {
        this.#states.delete(replyTo);
        continue;
      }
      this.#drain(replyTo, state, false);
      more = more || state.buffer !== "";
    }
    if (more) {
      this.#schedule();
    }
  }

  /** Sends the next piece of a message, or, when it is the last, all that is left. */
  #drain(replyTo: string, state: Message, final: boolean): void {
    if (!final) {
      const piece = takePiece(state);
      const cleaned = piece === undefined ? "" : cleanReasoning(piece);
      if (cleaned !== "") {
        this.#report(replyTo, state, cleaned, false);
      }
      return;
    }
    // The whole rest is cleaned in one go, so a secret that was waiting for its end is seen whole;
    // then no cut can split one, and the pieces keep to the limit of a report.
    const rest = state.skipping ? state.buffer.replace(/^\S*/, "") : state.buffer;
    state.buffer = "";
    const pieces = splitSymbols(cleanReasoning(rest), MAX_REASONING_PER_REPORT);
    pieces.forEach((piece, at) => {
      this.#report(replyTo, state, piece, at === pieces.length - 1);
    });
  }

  #report(replyTo: string, state: Message, text: string, final: boolean): void {
    if (this.#waiting >= MAX_WAITING_REASONING) {
      if (!this.#dropped) {
        this.#options.log("reasoning reports are dropped: the service is too slow");
      }
      this.#dropped = true;
      return;
    }
    const report = buildReasoning(
      state.conversationId,
      replyTo,
      { seq: state.seq, text, final, truncated: state.truncated },
      { messageId: this.#newId(), at: this.#options.now?.() ?? new Date() },
    );
    state.seq += 1;
    this.#waiting += 1;
    this.#queue = this.#queue.then(() => this.#deliver(report));
  }

  /** One attempt. A refusal is logged once until a report is accepted again. */
  async #deliver(report: OutboundReasoning): Promise<void> {
    try {
      await within(this.#options.send(report), REASONING_TIMEOUT_MS);
      this.#refused = false;
      this.#dropped = false;
    } catch (error) {
      if (!this.#refused) {
        const name = error instanceof Error ? error.name : "unknown";
        this.#options.log(`reasoning was not reported (${name})`);
      }
      this.#refused = true;
    } finally {
      this.#waiting -= 1;
    }
  }

  #remember(messageId: string): void {
    this.#closed.add(messageId);
    if (this.#closed.size > MAX_REMEMBERED) {
      const oldest = this.#closed.values().next();
      if (oldest.value !== undefined) {
        this.#closed.delete(oldest.value);
      }
    }
  }

  #newId(): string {
    return this.#options.newId?.() ?? randomUUID();
  }
}

/**
 * Cuts the next piece off the text of a message: at most `MAX_REASONING_PER_REPORT` characters, and
 * only where no secret can be split. A cut falls on a space or a line break, never after the name
 * of a secret (`password:`), never inside a private key that is not closed. A run of that many
 * characters with no break is hidden whole, and what follows of it is dropped. Undefined while
 * there is nothing that can leave yet.
 */
export function takePiece(state: { buffer: string; skipping: boolean }): string | undefined {
  if (state.skipping) {
    const rest = state.buffer.search(/\s/);
    if (rest === -1) {
      state.buffer = "";
      return undefined;
    }
    state.buffer = state.buffer.slice(rest);
    state.skipping = false;
  }
  const text = state.buffer;
  if (text === "") {
    return undefined;
  }
  const open = openKeyBlockAt(text);
  const limit = open === -1 ? text.length : open;
  const window = Math.min(limit, lastWholeSymbol(text, MAX_REASONING_PER_REPORT));
  let cut = -1;
  for (let at = window; at > 0; at -= 1) {
    if (/\s/.test(text.charAt(at - 1)) && !SECRET_LEAD.test(text.slice(0, at))) {
      cut = at;
      break;
    }
  }
  if (cut <= 0) {
    // Nothing to cut at yet. A run that fills a whole report without a break is a token.
    if (
      open === -1 &&
      window >= MAX_REASONING_PER_REPORT - 1 &&
      !/\s/.test(text.slice(0, window))
    ) {
      state.buffer = text.slice(window);
      state.skipping = true;
      return HIDDEN_MARK;
    }
    return undefined;
  }
  state.buffer = text.slice(cut);
  return text.slice(0, cut);
}

/** The largest index up to `max` characters that does not split a surrogate pair. */
export function lastWholeSymbol(text: string, max: number): number {
  if (text.length <= max) {
    return text.length;
  }
  const code = text.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
}

/** The text in pieces of at most `size` characters, none of them splitting a surrogate pair. */
export function splitSymbols(text: string, size: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const at = lastWholeSymbol(rest, size);
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  pieces.push(rest);
  return pieces;
}

/** The start of the text that fits in `bytes`, without half a character. */
function fitBytes(text: string, bytes: number): string {
  let result = "";
  let used = 0;
  for (const symbol of text) {
    const size = Buffer.byteLength(symbol);
    if (used + size > bytes) {
      break;
    }
    result += symbol;
    used += size;
  }
  return result;
}

/** The promise, or a rejection after `ms`. */
export async function within(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error("no answer in time");
      error.name = "TimeoutError";
      reject(error);
    }, ms);
  });
  try {
    await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Adds to a map that keeps only the newest entries. */
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) {
    const oldest = map.keys().next();
    if (oldest.value !== undefined) {
      map.delete(oldest.value);
    }
  }
}
