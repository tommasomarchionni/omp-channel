import {
  type AcceptedFeature,
  type AgentStart,
  buildContext,
  MODEL_MAX_LENGTH,
  type OutboundContext,
} from "./protocol.js";
import { cleanName } from "./redact.js";
import { VERSION } from "./version.js";

/** A report is sent at most this often, unless the window or the model changes. */
export const CONTEXT_INTERVAL_MS = 15_000;
/** A change of the use smaller than or equal to this share of the window is not reported. */
export const CONTEXT_MIN_CHANGE = 0.02;
/** A report that takes longer counts as refused. */
export const CONTEXT_TIMEOUT_MS = 5_000;
/** How long `receive` waits for the start of the session before the `start` hook is called anyway. */
export const START_WAIT_MS = 10_000;
/** How long `receive` waits for the `start` hook of the adapter. */
export const START_TIMEOUT_MS = 5_000;

/** Sets a timer and returns the function that cancels it. */
export type SetTimer = (ms: number, fn: () => void) => () => void;

export const defaultTimer: SetTimer = (ms, fn) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** What Oh My Pi says about the context of the session. */
export interface ContextReading {
  readonly contextTokens: number;
  readonly usedTokens: number;
  readonly model?: string | undefined;
}

/**
 * Reads the context use of the session from an Oh My Pi extension context. Undefined when Oh My
 * Pi gives no numbers: no `getContextUsage`, no answer, a window that is not a positive number, or
 * a use that is not a count. Nothing is made up.
 */
export function readContext(ctx: unknown): ContextReading | undefined {
  if (!isRecord(ctx) || typeof ctx.getContextUsage !== "function") {
    return undefined;
  }
  let usage: unknown;
  try {
    usage = (ctx.getContextUsage as () => unknown)();
  } catch {
    return undefined;
  }
  if (!isRecord(usage)) {
    return undefined;
  }
  const { contextWindow, tokens } = usage;
  if (
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0 ||
    typeof tokens !== "number" ||
    !Number.isFinite(tokens) ||
    tokens < 0
  ) {
    return undefined;
  }
  const model = modelName(ctx.model);
  return {
    contextTokens: Math.round(contextWindow),
    usedTokens: Math.round(tokens),
    ...(model === undefined ? {} : { model }),
  };
}

/** The window and the model of the session at its start, as far as Oh My Pi gives them. */
export function agentStart(
  ctx: unknown,
  at: Date,
  accepts: readonly AcceptedFeature[] = [],
): AgentStart {
  const model = isRecord(ctx) && isRecord(ctx.model) ? ctx.model : undefined;
  const window = model?.contextWindow;
  const name = modelName(model);
  return {
    version: VERSION,
    ...(typeof window === "number" && Number.isFinite(window) && window > 0
      ? { contextTokens: Math.round(window) }
      : {}),
    ...(name === undefined ? {} : { model: name }),
    ...(accepts.length === 0 ? {} : { accepts }),
    at: at.toISOString(),
  };
}

/** `provider/id` of a model of Oh My Pi, or its id alone, on one line. */
function modelName(model: unknown): string | undefined {
  if (!isRecord(model) || typeof model.id !== "string") {
    return undefined;
  }
  const full =
    typeof model.provider === "string" && model.provider !== ""
      ? `${model.provider}/${model.id}`
      : model.id;
  return cleanName(full, MODEL_MAX_LENGTH);
}

export interface ContextReportsOptions {
  readonly send: (report: OutboundContext) => Promise<void>;
  /** The open conversation, undefined when none is open. */
  readonly conversation: () => string | undefined;
  readonly now: () => Date;
  readonly timer: SetTimer;
  readonly log: (line: string) => void;
}

interface Sent {
  readonly reading: ContextReading;
  readonly conversation: string | undefined;
  readonly at: number;
}

/**
 * Reports how full the context is (docs/protocol.md, section 13). A reading is sent when it is the
 * first, when the window, the model or the open conversation changed, or when the caller forces it
 * (after a compaction). Otherwise only a change of the use above CONTEXT_MIN_CHANGE of the window,
 * at most once every CONTEXT_INTERVAL_MS: a change that comes sooner is held, and the reading of
 * that later moment is sent then, if it still differs enough. Reports leave one at a time.
 */
export class ContextReports {
  readonly #options: ContextReportsOptions;
  #last: Sent | undefined;
  #latest: (() => ContextReading | undefined) | undefined;
  #cancelHeld: (() => void) | undefined;
  #queue: Promise<void> = Promise.resolve();
  #refusedLogged = false;

  constructor(options: ContextReportsOptions) {
    this.#options = options;
  }

  /** `read` gives the reading of Oh My Pi now; it is called again when a held change is due. */
  observe(read: () => ContextReading | undefined, options: { force?: boolean } = {}): void {
    this.#latest = read;
    const reading = read();
    if (reading === undefined) {
      return;
    }
    const conversation = this.#options.conversation();
    const now = this.#options.now().getTime();
    const last = this.#last;
    const always =
      last === undefined ||
      options.force === true ||
      last.reading.contextTokens !== reading.contextTokens ||
      last.reading.model !== reading.model ||
      last.conversation !== conversation;
    if (!always) {
      const change = Math.abs(reading.usedTokens - last.reading.usedTokens) / reading.contextTokens;
      if (change <= CONTEXT_MIN_CHANGE) {
        return;
      }
      const due = last.at + CONTEXT_INTERVAL_MS;
      if (now < due) {
        this.#cancelHeld ??= this.#options.timer(due - now, () => {
          this.#cancelHeld = undefined;
          const latest = this.#latest;
          if (latest !== undefined) {
            this.observe(latest);
          }
        });
        return;
      }
    }
    this.#send(reading, conversation, now);
  }

  /** A new session: the next reading is a first one. */
  reset(): void {
    this.#cancelHeld?.();
    this.#cancelHeld = undefined;
    this.#last = undefined;
  }

  #send(reading: ContextReading, conversation: string | undefined, now: number): void {
    this.#cancelHeld?.();
    this.#cancelHeld = undefined;
    this.#last = { reading, conversation, at: now };
    const report = buildContext(conversation, reading, new Date(now));
    this.#queue = this.#queue.then(async () => {
      try {
        await this.#within(this.#options.send(report), CONTEXT_TIMEOUT_MS);
        this.#refusedLogged = false;
      } catch (error) {
        if (!this.#refusedLogged) {
          this.#refusedLogged = true;
          this.#options.log(
            `a context report was not accepted (${error instanceof Error ? error.name : "unknown"})`,
          );
        }
      }
    });
  }

  #within(promise: Promise<void>, ms: number): Promise<void> {
    return withTimeout(promise, ms, this.#options.timer);
  }
}

/** Settles with `promise`, or rejects with a TimeoutError after `ms`. */
export function withTimeout(promise: Promise<void>, ms: number, timer: SetTimer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cancel = timer(ms, () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      reject(error);
    });
    promise.then(
      () => {
        cancel();
        resolve();
      },
      (error: unknown) => {
        cancel();
        reject(error);
      },
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
