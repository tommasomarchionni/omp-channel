import type {
  ExtensionAPI,
  ExtensionContext,
  McpNotificationEvent,
  ToolDefinition,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SendUserMessageOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";

/** Lifecycle events used by the fake API. Only the fields a test needs. */
export interface LifecycleEvent {
  type:
    | "session_start"
    | "session_switch"
    | "agent_start"
    | "agent_end"
    | "session_shutdown"
    | "message_start"
    | "message_update"
    | "message_end"
    | "tool_execution_start"
    | "tool_execution_end"
    | "tool_call"
    | "turn_end"
    | "session_compact"
    | "auto_compaction_start"
    | "auto_compaction_end";
  willContinue?: boolean;
  awaitingAsyncWork?: boolean;
  messages?: unknown[];
  message?: unknown;
  assistantMessageEvent?: unknown;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  intent?: string;
  result?: unknown;
  isError?: boolean;
  compactionEntry?: unknown;
}

export interface SentPrompt {
  content: string;
  options: SendUserMessageOptions | undefined;
}

/**
 * Fake Oh My Pi API. It records registrations and prompts, and lets a test fire events.
 * `sendMode` controls how sendUserMessage settles: "accept" resolves at once, "hold" never
 * settles until release() is called, "reject" refuses the prompt.
 */
export function fakePi(sendMode: "accept" | "hold" | "reject" = "accept") {
  const notificationHandlers: ((event: McpNotificationEvent, ctx: ExtensionContext) => void)[] = [];
  const lifecycleHandlers = new Map<
    string,
    ((event: LifecycleEvent, ctx: ExtensionContext) => void)[]
  >();
  const tools: ToolDefinition[] = [];
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const sent: SentPrompt[] = [];
  const held: (() => void)[] = [];

  const api = {
    on(event: string, handler: (...args: never[]) => unknown) {
      if (event === "mcp_notification") {
        notificationHandlers.push(
          handler as (event: McpNotificationEvent, ctx: ExtensionContext) => void,
        );
        return;
      }
      const list = lifecycleHandlers.get(event) ?? [];
      list.push(handler as (event: LifecycleEvent, ctx: ExtensionContext) => void);
      lifecycleHandlers.set(event, list);
    },
    registerTool(tool: ToolDefinition) {
      tools.push(tool);
    },
    registerCommand(
      name: string,
      options: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, options);
    },
    sendUserMessage(content: string, options?: SendUserMessageOptions) {
      sent.push({ content, options });
      if (sendMode === "reject") {
        return Promise.reject(Object.assign(new Error("dropped"), { name: "PromptDroppedError" }));
      }
      if (sendMode === "hold") {
        return new Promise<void>((resolve) => held.push(resolve));
      }
      return Promise.resolve();
    },
  } as unknown as ExtensionAPI;

  return {
    api,
    tools,
    sent,
    release: () => {
      for (const resolve of held.splice(0)) {
        resolve();
      }
    },
    notify(event: McpNotificationEvent, ctx: ExtensionContext = fakeContext()) {
      for (const handler of notificationHandlers) {
        handler(event, ctx);
      }
    },
    lifecycle(
      name: LifecycleEvent["type"],
      ctx: ExtensionContext = fakeContext(),
      data: Omit<LifecycleEvent, "type"> = { messages: [] },
    ) {
      for (const handler of lifecycleHandlers.get(name) ?? []) {
        handler({ type: name, ...data }, ctx);
      }
    },
    /** Result of the first handler of `tool_call` that answers (undefined when none does). */
    toolCall(
      event: { toolName: string; toolCallId: string; input: Record<string, unknown> },
      ctx: ExtensionContext = fakeContext(),
    ) {
      for (const handler of lifecycleHandlers.get("tool_call") ?? []) {
        const result = (handler as unknown as (e: unknown, c: unknown) => unknown)(
          { type: "tool_call", ...event },
          ctx,
        );
        if (result !== undefined) {
          return result as { block?: boolean; reason?: string };
        }
      }
      return undefined;
    },
    /** True when the extension registered a handler for this event. */
    listensTo: (name: LifecycleEvent["type"]) => lifecycleHandlers.has(name),
    command(name: string) {
      const command = commands.get(name);
      if (command === undefined) {
        throw new Error(`command ${name} not registered`);
      }
      return command;
    },
    tool(name: string): ToolDefinition {
      const tool = tools.find((candidate) => candidate.name === name);
      if (tool === undefined) {
        throw new Error(`tool ${name} not registered`);
      }
      return tool;
    },
  };
}

/** Text of a tool result (the first content item, when it is text). */
export function resultText(result: { content: { type: string }[] }): string {
  const first = result.content[0] as { type: string; text?: string } | undefined;
  return first?.text ?? "";
}

/** What a fake context answers for the context of the session and its compaction. */
export interface FakeContextOverrides {
  idle?: boolean | (() => boolean);
  aborts?: { count: number };
  cwd?: string;
  /** What `getContextUsage` returns. Absent: the context has no `getContextUsage`. */
  usage?: () => { tokens: number; contextWindow: number; percent: number } | undefined;
  /** `ctx.model`. */
  model?: { provider?: string; id?: string; contextWindow?: number };
  /** What `hasPendingMessages` returns. Absent: false. */
  pending?: () => boolean;
  /** `ctx.compact`. Absent: the context has no `compact`. */
  compact?: (instructionsOrOptions?: unknown) => Promise<void>;
}

export function fakeContext(overrides: FakeContextOverrides = {}): ExtensionContext {
  const aborts = overrides.aborts ?? { count: 0 };
  const idle = overrides.idle;
  const context = {
    hasUI: false,
    cwd: overrides.cwd ?? process.cwd(),
    isIdle: () => (typeof idle === "function" ? idle() : (idle ?? true)),
    abort: () => {
      aborts.count += 1;
    },
    hasPendingMessages: () => overrides.pending?.() ?? false,
    model: overrides.model,
    ...(overrides.usage === undefined ? {} : { getContextUsage: overrides.usage }),
    ...(overrides.compact === undefined ? {} : { compact: overrides.compact }),
  };
  return context as unknown as ExtensionContext;
}

/**
 * A clock that moves only when the test says so. `timer` is the one the extension takes: it calls
 * `fn` once `advance` has passed `ms`, unless it was cancelled.
 */
export function fakeClock(start = Date.parse("2026-12-01T10:00:00.000Z")) {
  let now = start;
  const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  return {
    now: () => new Date(now),
    timer: (ms: number, fn: () => void) => {
      const entry = { at: now + ms, fn, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    /** Moves the clock and runs the timers that are due, oldest first. */
    advance(ms: number) {
      now += ms;
      const due = timers
        .filter((entry) => !entry.cancelled && entry.at <= now)
        .sort((a, b) => a.at - b.at);
      for (const entry of due) {
        entry.cancelled = true;
        entry.fn();
      }
    },
    /** Timers that are set and not run or cancelled. */
    pending: () => timers.filter((entry) => !entry.cancelled).length,
    iso: (offsetMs = 0) => new Date(now + offsetMs).toISOString(),
  };
}

export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The smallest files that carry the signature of each image type. */
export const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
export const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
export const WEBP_BYTES = Buffer.from("RIFF\u0004\u0000\u0000\u0000WEBPVP8 ", "latin1");
