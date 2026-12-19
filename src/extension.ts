import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ActivityReports } from "./activity.js";
import type { ChannelAdapter, Delivery } from "./adapter.js";
import { ATTACHMENT_DESCRIPTION, AttachmentReader } from "./attachment-tool.js";
import { AttachmentStore } from "./attachments.js";
import {
  COMPACT_CLOSED_REASON,
  COMPACT_SWITCHED_REASON,
  CompactionReports,
  CompactRequests,
  type CompactSession,
  NO_COMPACT_REASON,
} from "./compact.js";
import type { ChannelConfig } from "./config.js";
import {
  agentStart,
  ContextReports,
  defaultTimer,
  readContext,
  type SetTimer,
  START_TIMEOUT_MS,
  START_WAIT_MS,
  withTimeout,
} from "./context.js";
import {
  ACKNOWLEDGED_OUTCOMES,
  CLOSED_REASON,
  Dispatcher,
  type ReplyResult,
  type SessionPort,
  SWITCHED_REASON,
  type UpdateResult,
} from "./dispatcher.js";
import { DraftReports } from "./drafts.js";
import { HISTORY_TOOLS, runHistoryTool, SUMMARY_WANTED_NOTE } from "./history-tool.js";
import { type LoadedImages, loadReplyImages, NO_IMAGES } from "./images.js";
import { JobReports, readJobs } from "./jobs.js";
import { PEER_TOOLS, runPeerTool } from "./peer-tool.js";
import {
  ATTACHMENT_TOOL_NAME,
  IMAGE_MAX_ALT_LENGTH,
  IMAGE_MAX_BYTES,
  parseMcpNotification,
  parseReplyInput,
  parseSuggestion,
  parseUpdateInput,
  QUESTION_MAX_OPTION_LENGTH,
  QUESTION_MAX_OPTIONS,
  QUESTION_MAX_TEXT_LENGTH,
  REPLY_MAX_IMAGES,
  SUGGESTION_MAX_LENGTH,
  UPDATE_MAX_LENGTH,
} from "./protocol.js";
import { ReasoningReports } from "./reasoning.js";
import { Timeline } from "./timeline.js";
import { jsonSchemaParameters } from "./tool-schema.js";
import { segmentsOf } from "./turn.js";

/**
 * Oh My Pi loads this extension in every subagent session too. Only the top-level session is the
 * channel: a subagent never starts, receives, registers the channel tools or reports a status.
 */
const isSubagent = (ctx: ExtensionContext | undefined): boolean => ctx?.agent?.kind === "sub";

export const REPLY_TOOL_NAME = "reply";
export const UPDATE_TOOL_NAME = "update";
export const UPDATE_DESCRIPTION = `While you work on a message, tell the person in one or two sentences what you have reached, for example "The report is open, now I prepare the mockup". Pass the messageId of the message. It is shown in the chat as a message of its own, in the order of time: it is not the start of your answer, so do not repeat it in the reply. At most ${UPDATE_MAX_LENGTH} characters (cut beyond). Each one is shown: the same text twice in a row or one after your reply comes back refused with the reason, so do not send it again, put what matters in your reply. Plain sentence with **bold** and \`inline code\` at most: no links, lists, headings, images or questions (ask with the reply tool). Never put secrets in it.`;
const REPLY_DESCRIPTION =
  "Send a reply to an external message. Pass the messageId shown with that message. Only messageIds received in this session are accepted. To ask the person something, add question: its text, options for a single choice, allowText for a free answer (options, allowText, or both). Their answer arrives later as a new message; do not wait for it in this call.";
/**
 * What a reply to a message that already has the final answer becomes: the outcome of work that
 * continued after it. The service decides the limits and refuses a question or images in it.
 */
const OUTCOME_DESCRIPTION =
  " Replying to a message that already has your final answer sends an outcome, not a reply: a short report of how work that continued after your answer ended. Text only: a question or images in it are refused, and the service keeps its own limits on it. Not for progress (use update while the answer is open), thanks or greetings.";
/** What the reply tool says about suggestions, when the adapter takes them. */
const SUGGESTION_DESCRIPTION = ` With the answer you may add suggestion: the next message the person would most likely send, in their words and language, one short line of at most ${SUGGESTION_MAX_LENGTH} characters. It is offered in their message field and nothing is sent for them. Only when the next step is obvious, and one per message.`;
const IMAGES_DESCRIPTION = ` To show pictures, add images: up to ${REPLY_MAX_IMAGES} PNG, JPEG or WebP files of at most ${IMAGE_MAX_BYTES / (1024 * 1024)} MiB each, from the working folder or a temporary folder. A path in the text shows the person nothing. The result names the images that were not shown; the text is sent anyway.`;
/** The built-in tool of Oh My Pi that asks the person in the terminal. */
export const ASK_TOOL_NAME = "ask";
export const ASK_BLOCKED_REASON =
  "The ask tool cannot reach the person here: their chat is the only place they answer. Ask with the reply tool instead: to the messageId of the message it answers, with the question in its question field (options for a choice, allowText for free text), and continue when their answer arrives as a new message.";
/** The same block in a subagent session, which has no reply tool: only the main session asks. */
export const ASK_BLOCKED_SUBAGENT_REASON =
  "The ask tool cannot reach the person from a subagent session. Decide with what you have, or end your answer with the question for the session that started you.";

export interface ChannelExtensionOptions {
  readonly config: ChannelConfig;
  /** Transport adapter (HTTP service or a custom module). Undefined: MCP push only, no replies. */
  readonly adapter?: ChannelAdapter | undefined;
  /** Receives short diagnostic lines. They never contain message text or keys. */
  readonly log?: (line: string) => void;
  /** Waits between two attempts to deliver (tests replace it). */
  readonly wait?: (ms: number) => Promise<void>;
  /** The clock of the reports and requests (tests replace it). */
  readonly now?: () => Date;
  /** Sets a timer and returns its cancel function (tests replace it). */
  readonly timer?: SetTimer;
  /** Where attachments are written (tests give their own folder). */
  readonly attachments?: AttachmentStore;
}

/**
 * Creates the extension factory. It registers:
 * - `mcp_notification`: messages pushed by the configured MCP server enter the agent;
 * - the `reply` tool: the model answers a message by its messageId;
 * - lifecycle hooks: the agent state is reported, no message is left without an answer or a
 *   report when a run ends or the session goes away, and the adapter stops on shutdown;
 * - tool hooks, when the adapter takes activity reports: which tools are used for a message;
 * - thinking events, when the adapter takes reasoning reports: what the agent thinks for a message;
 * - text and tool call events, when the adapter takes drafts: the answer while it is written;
 * - turn, run and compaction events, when the adapter takes context reports: how full it is;
 * - turn, run and tool events, when the adapter takes job reports: the subagents and background
 *   commands that run;
 * - `compact` requests of the service, run between two runs, and their outcomes;
 * - the `attachment` tool, when the adapter can fetch attachments: the model reads a file a message
 *   carries, written to a private folder that is removed with the conversation and the session;
 * - the `peer_list`, `peer_send`, `peer_read` and `peer_status` tools, when the adapter has the peer calls: the
 *   model exchanges messages with other agents, and `peer_notice` events tell it one has arrived;
 * - the `conversation_context` and `conversation_summary` tools, when the adapter has `history`: a
 *   new session reads what was said before it and writes what a later one should know;
 * - the adapter receive loop, when an adapter is given, after its `start` hook when it has one.
 *
 * The channel tools and the receive loop belong to the top-level session only: at the start of the
 * session (see openChannel) a subagent session of Oh My Pi opens nothing, and it is never offered a
 * console message or reports a status.
 */
export function createChannelExtension(options: ChannelExtensionOptions): ExtensionFactory {
  return (pi: ExtensionAPI): void => {
    const { config } = options;
    const adapter = options.adapter;
    const log = options.log ?? (() => undefined);
    const now = options.now ?? (() => new Date());
    const timer = options.timer ?? defaultTimer;
    const wait =
      options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let context: ExtensionContext | undefined;
    // Attachments are offered only when the transport can fetch them.
    const readable = config.attachments.enabled && adapter?.attachment !== undefined;
    const store = readable ? (options.attachments ?? new AttachmentStore()) : undefined;
    // What earlier processes left behind is removed at the start.
    void store?.sweep();
    // The peer tools are offered only when the transport has the peer calls.
    const peers = config.peers.enabled && adapter?.peer !== undefined;
    // The past of a conversation is offered only when the transport can give it.
    const history = adapter?.history !== undefined;
    /** The adapter takes a suggestion with an answer (docs/protocol.md, section 7.4). */
    const suggestions = adapter?.suggestions === true;

    const session: SessionPort = {
      send: (content, sendOptions) => pi.sendUserMessage(content, sendOptions),
      abort: () => context?.abort(),
      isIdle: () => context?.isIdle() ?? true,
    };
    // Assigned below: the two need each other.
    let activity: ActivityReports | undefined;
    let reasoning: ReasoningReports | undefined;
    let drafts: DraftReports | undefined;
    const compactSession: CompactSession = {
      isIdle: () => context?.isIdle() ?? true,
      hasPendingMessages: () => context?.hasPendingMessages?.() ?? false,
      compact: async (instructions) => {
        const ctx = context;
        if (ctx === undefined || typeof ctx.compact !== "function") {
          throw new Error(NO_COMPACT_REASON);
        }
        await (instructions === undefined ? ctx.compact() : ctx.compact(instructions));
      },
      usage: () => readContext(context),
    };
    const compactions = new CompactionReports({
      send:
        adapter?.compaction === undefined
          ? undefined
          : async (report) => adapter.compaction?.(report),
      usage: () => readContext(context),
      activeConversation: () => dispatcher.activeConversation,
      includeReason: config.failures.includeReason,
      now,
      log,
    });
    const compacts: CompactRequests = new CompactRequests({
      session: compactSession,
      send:
        adapter?.compacted === undefined
          ? undefined
          : async (outcome) => adapter.compacted?.(outcome),
      activeConversation: () => dispatcher.activeConversation,
      exclusive: (fn) => dispatcher.exclusive(fn),
      includeReason: config.failures.includeReason,
      now,
      started: (event) => compactions.requested(event),
      timer,
      wait,
      log,
    });
    const dispatcher = new Dispatcher({
      config,
      session,
      adapter,
      log,
      beforeOutcome: (messageId) => {
        // Drafts are never waited for: they only stop taking text.
        drafts?.stop(messageId);
        const waits = [activity?.flush(), reasoning?.finish(messageId)].filter(
          (wait): wait is Promise<void> => wait !== undefined,
        );
        return waits.length === 0 ? undefined : Promise.all(waits).then(() => undefined);
      },
      compact: (event) => compacts.submit(event),
      attachments: readable,
      peers,
      closed: () => void store?.clear(),
      ...(options.wait === undefined ? {} : { wait: options.wait }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    // One count of the work on each message, for the tool uses and the blocks of thinking alike.
    const timeline = new Timeline();
    if (config.reports.activity && adapter?.activity !== undefined) {
      const reports = new ActivityReports({
        send: async (report) => adapter.activity?.(report),
        conversationOfOpen: (messageId) => dispatcher.conversationOfOpen(messageId),
        ignored: new Set([REPLY_TOOL_NAME]),
        log,
        timeline,
      });
      // The handlers only note the event: Oh My Pi waits for them.
      pi.on("message_start", (event) => reports.heard(event.message));
      pi.on("tool_execution_start", (event) => reports.started(event));
      pi.on("tool_execution_end", (event) => reports.ended(event));
      activity = reports;
    }
    if (config.reports.reasoning && adapter?.reasoning !== undefined) {
      const reports = new ReasoningReports({
        send: async (report) => adapter.reasoning?.(report),
        conversationOfOpen: (messageId) => dispatcher.conversationOfOpen(messageId),
        log,
        timeline,
      });
      pi.on("message_start", (event) => reports.heard(event.message));
      pi.on("message_update", (event) => reports.update(event.assistantMessageEvent));
      reasoning = reports;
    }
    if (config.reports.drafts && adapter?.draft !== undefined) {
      const reports = new DraftReports({
        send: async (report) => adapter.draft?.(report),
        conversationOfOpen: (messageId) => dispatcher.conversationOfOpen(messageId),
        log,
        replyTool: REPLY_TOOL_NAME,
        maxLength: config.limits.maxReplyLength,
        fromText: config.replies.plainText,
      });
      pi.on("message_start", (event) => reports.heard(event.message));
      pi.on("message_update", (event) => reports.update(event.assistantMessageEvent));
      pi.on("message_end", (event) => reports.ended(event.message));
      drafts = reports;
    }
    if (config.reports.context && adapter?.context !== undefined) {
      const reports = new ContextReports({
        send: async (report) => adapter.context?.(report),
        conversation: () => dispatcher.activeConversation,
        now,
        timer,
        log,
      });
      // Read when a held change is due, so it is the reading of that moment.
      const read = () => readContext(context);
      const observe = (ctx: ExtensionContext, force = false): void => {
        // A subagent reports no context: it is not the channel (see isSubagent).
        if (isSubagent(ctx)) {
          return;
        }
        context = ctx;
        reports.observe(read, { force });
      };
      pi.on("session_start", (_event, ctx) => observe(ctx));
      pi.on("agent_start", (_event, ctx) => observe(ctx));
      pi.on("turn_end", (_event, ctx) => observe(ctx));
      pi.on("agent_end", (_event, ctx) => observe(ctx));
      pi.on("session_compact", (_event, ctx) => observe(ctx, true));
      pi.on("session_switch", (_event, ctx) => {
        reports.reset();
        observe(ctx);
      });
    }
    // Subagents and background commands. A subagent session loads this extension too: only the
    // top-level session reports, once, for itself and for everything below it.
    const reportsJobs = config.reports.jobs && adapter?.jobs !== undefined;
    if (reportsJobs) {
      const reports = new JobReports({
        send: async (report) => adapter?.jobs?.(report),
        conversation: () => dispatcher.activeConversation,
        now,
        timer,
        log,
      });
      let jobsContext: ExtensionContext | undefined;
      // Read when a held change is due, so it is the list of that moment.
      const read = () => readJobs(jobsContext);
      const observe = (ctx: ExtensionContext): void => {
        if (ctx?.agent?.kind === "sub") {
          return;
        }
        jobsContext = ctx;
        reports.observe(read);
      };
      pi.on("session_start", (_event, ctx) => observe(ctx));
      pi.on("agent_start", (_event, ctx) => observe(ctx));
      pi.on("turn_end", (_event, ctx) => observe(ctx));
      pi.on("agent_end", (_event, ctx) => observe(ctx));
      pi.on("tool_execution_end", (_event, ctx) => observe(ctx));
      pi.on("session_switch", (_event, ctx) => {
        reports.reset();
        observe(ctx);
      });
    }
    pi.on("session_compact", (event) => compacts.compacted(event.compactionEntry));
    pi.on("auto_compaction_start", (_event, ctx) => {
      compacts.automatic(true);
      // A subagent compacts its own context, not the one of the chat.
      if (!isSubagent(ctx)) {
        context = ctx;
        compactions.started();
      }
    });
    pi.on("auto_compaction_end", (event, ctx) => {
      if (!isSubagent(ctx)) {
        context = ctx;
        compactions.ended(event);
      }
      compacts.automatic(false);
    });

    // A compaction can drop a message from the session before the run ends: note each one here.
    pi.on("message_start", (event) => dispatcher.heard(event.message));

    // Counts the runs, so the end of an old one never marks free a newer one.
    let runs = 0;

    pi.on("session_start", (_event, ctx) => {
      context = ctx;
    });

    pi.on("mcp_notification", (event, ctx) => {
      // A subagent takes no message of the console: only the top-level session answers it.
      if (isSubagent(ctx)) {
        return;
      }
      context = ctx;
      const parsed = parseMcpNotification(event, config.mcpServer, config.limits);
      if (parsed === null) {
        return;
      }
      if (!parsed.ok) {
        log(`dropped invalid MCP channel notification: ${parsed.reason}`);
        return;
      }
      void dispatcher.submit(parsed.value).then((outcome) => {
        if (!ACKNOWLEDGED_OUTCOMES.has(outcome)) {
          log(`MCP channel event not admitted: ${outcome}`);
        }
      });
    });

    pi.on("agent_start", (_event, ctx) => {
      context = ctx;
      // A subagent reports no status: it is not the channel (see isSubagent).
      if (isSubagent(ctx)) {
        return;
      }
      runs += 1;
      dispatcher.setStatus("working");
    });

    pi.on("agent_end", (event, ctx) => {
      context = ctx;
      // A run that Oh My Pi continues (a retry, for example) has not ended: still working.
      if (isSubagent(ctx) || event.willContinue === true) {
        return;
      }
      const run = runs;
      // The answers go first: a service that hears "free" has already received them.
      void dispatcher.settle(segmentsOf(event, dispatcher.enteredOpenMessages)).finally(() => {
        if (run === runs) {
          dispatcher.setStatus("free");
        }
        // A compaction that waited for the run starts now, after the answers.
        compacts.poke();
      });
    });

    // A new, resumed or forked session no longer holds the messages that were waiting.
    pi.on("session_switch", async (_event, ctx) => {
      context = ctx;
      activity?.reset();
      reasoning?.reset();
      drafts?.reset();
      await Promise.all([
        dispatcher.abandon(SWITCHED_REASON),
        compacts.abandon(COMPACT_SWITCHED_REASON),
        store?.clear(),
      ]);
    });

    const controller = new AbortController();
    if (adapter !== undefined) {
      pi.on("session_shutdown", async () => {
        // Oh My Pi waits a short time for this handler: report first, then stop the transport.
        await Promise.all([
          dispatcher.hasOpenMessages ? dispatcher.abandon(CLOSED_REASON) : undefined,
          compacts.abandon(COMPACT_CLOSED_REASON, [0]),
          store?.clear(),
        ]);
        controller.abort();
      });
    }

    // The channel opens once, at the start of its session: the channel tools are registered and,
    // with an adapter, `start` is called and `receive` follows it. A subagent session (`ctx.agent`
    // of kind `sub`) opens nothing. Without a session start in time (START_WAIT_MS) the top-level
    // session is assumed: a host that gives no start is not a subagent.
    let opened = false;
    let cancelWait: () => void = () => undefined;
    const openChannel = (ctx: ExtensionContext | undefined): void => {
      if (opened) {
        return;
      }
      opened = true;
      cancelWait();
      if (isSubagent(ctx)) {
        return;
      }
      registerChannelTools();
      if (adapter === undefined) {
        return;
      }
      const receive = () => {
        if (!controller.signal.aborted) {
          void runReceiveLoop(adapter, dispatcher, controller.signal, log);
        }
      };
      const start = adapter.start;
      if (start === undefined) {
        receive();
        return;
      }
      // The adapter declares the window and the model when it registers: `receive` follows its
      // `start`, which waits for the session (or START_WAIT_MS without it).
      withTimeout(
        Promise.resolve().then(() =>
          start.call(
            adapter,
            agentStart(ctx, now(), [
              ...(readable ? (["attachments"] as const) : []),
              ...(reportsJobs ? (["jobs"] as const) : []),
              ...(peers ? (["peers"] as const) : []),
              ...(history ? (["history"] as const) : []),
            ]),
          ),
        ),
        START_TIMEOUT_MS,
        timer,
      )
        .catch((error: unknown) => {
          log(
            `the adapter did not accept the start of the agent (${error instanceof Error ? error.name : "unknown"})`,
          );
        })
        .then(receive);
    };
    pi.on("session_start", (_event, ctx) => openChannel(ctx));
    cancelWait = timer(START_WAIT_MS, () => openChannel(undefined));

    // The built-in `ask` tool opens a dialog in the terminal: no person in the chat can answer it,
    // and the run would wait for ever. It is blocked; the model asks through `reply` instead. A
    // subagent has no `reply` tool: it stays blocked, with a reason that does not send it there.
    pi.on("tool_call", (event, ctx) => {
      if (event.toolName !== ASK_TOOL_NAME) {
        return undefined;
      }
      return {
        block: true,
        reason: isSubagent(ctx) ? ASK_BLOCKED_SUBAGENT_REASON : ASK_BLOCKED_REASON,
      };
    });

    // The messages that already got a plain text reply from the reply tool (see ALREADY_ANSWERED).
    // A new run starts clean: a later outcome of the same message is not a repeat.
    const plainReplied = new Set<string>();
    pi.on("agent_start", () => plainReplied.clear());

    // The channel tools exist in the top-level session only (see openChannel).
    const registerChannelTools = (): void => {
      pi.registerTool({
        name: REPLY_TOOL_NAME,
        label: "Reply to service",
        // Without this Oh My Pi leaves an extension tool out of the tools it sends to the model.
        loadMode: "essential",
        description: `${REPLY_DESCRIPTION}${OUTCOME_DESCRIPTION}${config.replies.plainText ? plainTextDescription(config.replies.images, suggestions) : ""}${config.replies.images ? IMAGES_DESCRIPTION : ""}${suggestions ? SUGGESTION_DESCRIPTION : ""}`,
        parameters: jsonSchemaParameters({
          type: "object",
          properties: {
            messageId: { type: "string", minLength: 1, maxLength: 128 },
            text: { type: "string", minLength: 1, maxLength: config.limits.maxReplyLength },
            question: {
              type: "object",
              properties: {
                text: { type: "string", minLength: 1, maxLength: QUESTION_MAX_TEXT_LENGTH },
                options: {
                  type: "array",
                  minItems: 1,
                  maxItems: QUESTION_MAX_OPTIONS,
                  items: { type: "string", minLength: 1, maxLength: QUESTION_MAX_OPTION_LENGTH },
                },
                allowText: { type: "boolean" },
              },
              required: ["text"],
              additionalProperties: false,
            },
            // No limit here: Oh My Pi would reject the whole call, and a refused image must not
            // keep the text from being sent. Declared also when images are turned off, because
            // Oh My Pi drops an unknown field without telling the model.
            images: {
              type: "array",
              description: config.replies.images
                ? `Pictures shown with the reply: the path of each file and, as alt, one line of at most ${IMAGE_MAX_ALT_LENGTH} characters that says what it shows.`
                : "Images are turned off here: leave this out.",
              items: {
                type: "object",
                properties: { path: { type: "string" }, alt: { type: "string" } },
              },
            },
            // No limit here either: a bad suggestion is left out, it never keeps the answer back.
            // Declared also when the service takes none, so the model is told to leave it out.
            suggestion: {
              type: "string",
              description: suggestions
                ? `The next message the person would most likely send: one line of at most ${SUGGESTION_MAX_LENGTH} characters.`
                : "Suggestions are not shown here: leave this out.",
            },
          },
          // With plain-text answers a call may carry only messageId and suggestion.
          required: config.replies.plainText ? ["messageId"] : ["messageId", "text"],
          additionalProperties: false,
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult> {
          context = ctx;
          const parsed = parseReplyInput(params, config.limits, {
            suggestionOnly: config.replies.plainText,
          });
          if (!parsed.ok) {
            return textResult(`Reply rejected: ${parsed.reason}.`);
          }
          const { messageId, text, question } = parsed.value;
          const rawSuggestion = (params as { suggestion?: unknown }).suggestion;
          const suggestion =
            rawSuggestion === undefined ? undefined : parseSuggestion(rawSuggestion);
          // Plain-text answers: a call with only a suggestion sends nothing. The suggestion is kept
          // for the answer the run ends with; it is not a second plain reply.
          if (text === undefined) {
            if (suggestion === undefined || !suggestion.ok) {
              return textResult(
                `Suggestion not kept: ${suggestion?.reason ?? "it is missing"}. Your answer is not affected.`,
              );
            }
            const kept = dispatcher.holdSuggestion(messageId, suggestion.value);
            return textResult(
              kept.ok
                ? SUGGESTION_KEPT
                : `Suggestion not kept: ${kept.reason}. Your answer is not affected.`,
            );
          }
          const images = (params as { images?: unknown }).images;
          const plain = question === undefined && !(Array.isArray(images) && images.length > 0);
          // Where the model answers with its own text, the reply tool is only for a question or
          // images. A model that keeps calling it with plain text answers the same message again
          // and again: after the first plain reply the next ones do not leave (the tool says so).
          if (config.replies.plainText && plain && plainReplied.has(messageId)) {
            return textResult(ALREADY_ANSWERED);
          }
          // No file is read for a reply that cannot leave.
          const loaded = dispatcher.canReply(messageId)
            ? await loadReplyImages((params as { images?: unknown }).images, {
                enabled: config.replies.images,
                workingFolder: ctx.cwd,
              })
            : NO_IMAGES;
          const result = await dispatcher.reply(
            messageId,
            text,
            question,
            loaded.images,
            suggestion?.ok === true ? suggestion.value : undefined,
          );
          const left = suggestion !== undefined && !suggestion.ok ? suggestion.reason : undefined;
          const sent = replyResultText(result, loaded, left);
          if (result.ok && plain) plainReplied.add(messageId);
          return textResult(
            history && result.ok && result.summaryWanted === true
              ? `${sent} ${SUMMARY_WANTED_NOTE}`
              : sent,
          );
        },
      });

      if (adapter?.update !== undefined) {
        pi.registerTool({
          name: UPDATE_TOOL_NAME,
          label: "Send an update",
          loadMode: "essential",
          description: UPDATE_DESCRIPTION,
          parameters: jsonSchemaParameters({
            type: "object",
            properties: {
              messageId: { type: "string", minLength: 1, maxLength: 128 },
              text: { type: "string", minLength: 1 },
            },
            required: ["messageId", "text"],
            additionalProperties: false,
          }),
          async execute(_toolCallId, params): Promise<AgentToolResult> {
            const parsed = parseUpdateInput(params);
            if (!parsed.ok) {
              return textResult(`Update rejected: ${parsed.reason}.`);
            }
            const result = await dispatcher.update(parsed.value.messageId, parsed.value.text);
            return textResult(updateResultText(result));
          },
        });
      }

      if (store !== undefined && adapter !== undefined) {
        const reader = new AttachmentReader({
          adapter,
          store,
          find: (messageId, attachmentId) => dispatcher.findAttachment(messageId, attachmentId),
        });
        pi.registerTool({
          name: ATTACHMENT_TOOL_NAME,
          label: "Read an attachment",
          loadMode: "essential",
          description: ATTACHMENT_DESCRIPTION,
          parameters: jsonSchemaParameters({
            type: "object",
            properties: {
              messageId: { type: "string", minLength: 1, maxLength: 128 },
              attachmentId: { type: "string", minLength: 1, maxLength: 128 },
            },
            required: ["messageId", "attachmentId"],
            additionalProperties: false,
          }),
          async execute(_toolCallId, params, signal): Promise<AgentToolResult> {
            const read = await reader.read(params, signal);
            return {
              content: [
                { type: "text", text: read.text },
                ...(read.image === undefined ? [] : [{ type: "image" as const, ...read.image }]),
              ],
            };
          },
        });
      }

      if (history && adapter !== undefined) {
        for (const tool of HISTORY_TOOLS) {
          pi.registerTool({
            name: tool.name,
            label: tool.label,
            loadMode: "essential",
            description: tool.description,
            parameters: jsonSchemaParameters(tool.parameters),
            async execute(_toolCallId, params, signal): Promise<AgentToolResult> {
              const find = (id: string) => dispatcher.openConversationOf(id);
              return textResult(await runHistoryTool(adapter, find, tool.name, params, signal));
            },
          });
        }
      }

      if (peers && adapter !== undefined) {
        for (const tool of PEER_TOOLS) {
          pi.registerTool({
            name: tool.name,
            label: tool.label,
            loadMode: "essential",
            description: tool.description,
            parameters: jsonSchemaParameters(tool.parameters),
            async execute(_toolCallId, params, signal): Promise<AgentToolResult> {
              return textResult(await runPeerTool(adapter, tool.name, params, signal));
            },
          });
        }
      }
    };

    pi.registerCommand(STATUS_COMMAND_NAME, {
      description: "Show how the channel is connected and what its adapter reports",
      handler: async (_args, ctx) => {
        ctx.ui.notify(await channelStatusText(config, adapter, log), "info");
      },
    });
  };
}

/** Name of the command that shows the channel state (`/channel-status`). */
export const STATUS_COMMAND_NAME = "channel-status";

/**
 * The text of `/channel-status`: the transport in use, then the adapter's own description when it
 * has one. A failing description is reported in one line and never shown raw.
 */
export async function channelStatusText(
  config: ChannelConfig,
  adapter: ChannelAdapter | undefined,
  log: (line: string) => void,
): Promise<string> {
  const transport =
    config.service !== undefined
      ? "HTTP service"
      : adapter !== undefined
        ? "adapter module"
        : "MCP push only (replies are not configured)";
  const lines = [`Channel: ${transport}, MCP server ${config.mcpServer}.`];
  if (adapter?.describe !== undefined) {
    try {
      lines.push(await adapter.describe());
    } catch {
      log("the adapter could not describe its state");
      lines.push("The adapter could not report its state.");
    }
  }
  return lines.join("\n");
}

/**
 * Takes deliveries from the adapter one at a time. A delivery is acknowledged only after the agent
 * admitted it, so a crash before that point leads to redelivery rather than loss.
 */
async function runReceiveLoop(
  adapter: ChannelAdapter,
  dispatcher: Dispatcher,
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<void> {
  try {
    for await (const delivery of adapter.receive(signal) as AsyncIterable<Delivery>) {
      const outcome = await dispatcher.submit(delivery.event, delivery.deliveryId);
      if (!ACKNOWLEDGED_OUTCOMES.has(outcome)) {
        log(`delivery not admitted (${outcome}); the service will deliver it again`);
        continue;
      }
      if (delivery.deliveryId !== undefined && adapter.ack !== undefined) {
        await adapter.ack(delivery.deliveryId).catch(() => {
          log("could not acknowledge a delivery; the service may deliver it again");
        });
      }
    }
  } catch (error) {
    if (!signal.aborted) {
      log(`receive loop stopped (${error instanceof Error ? error.name : "unknown"})`);
    }
  }
}

/**
 * What the model is told about its reply. Images are numbered from 1, as it passed them.
 * `suggestionLeftOut` is why the suggestion of the call was not valid, when it was not.
 */
function replyResultText(
  result: ReplyResult,
  loaded: LoadedImages,
  suggestionLeftOut?: string,
): string {
  if (!result.ok) {
    const hint =
      loaded.images.length === 0
        ? ""
        : " The reply carried images: it can be sent again without them.";
    return `Reply not sent: ${result.reason}.${hint}`;
  }
  const refused = [
    ...loaded.refused,
    ...(result.images?.refused ?? []).map(({ index, reason }) => ({
      position: loaded.positions[index],
      reason,
    })),
  ]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(({ position, reason }) =>
      position === undefined ? reason : `image ${position + 1}: ${reason}`,
    );
  const unnamed = result.images?.unnamed ?? 0;
  if (unnamed > 0) {
    refused.push(`${unnamed} not named by the service, which gave no reason`);
  }
  const notes = [
    ...(result.questionRefused === undefined
      ? []
      : [`its question was not shown: ${result.questionRefused}`]),
    ...(refused.length === 0 ? [] : [`not every image was shown: ${refused.join("; ")}`]),
    ...(suggestionLeftOut === undefined
      ? []
      : [`its suggestion was left out: ${suggestionLeftOut}`]),
    ...(result.suggestionNotShown === undefined
      ? []
      : [`its suggestion was not shown: ${result.suggestionNotShown}`]),
  ].map((note) => `${note}.`);
  const [first, ...others] = notes;
  if (first === undefined) {
    return "Reply sent.";
  }
  const rest = others.map((note) => ` ${note.charAt(0).toUpperCase()}${note.slice(1)}`);
  return `Reply sent, but ${first}${rest.join("")}`;
}

/** The refusals a service names with a code, in words for the model. */
const UPDATE_REFUSALS: Readonly<Record<string, string>> = {
  agent_update_too_soon: "one came less than 30 seconds ago",
  agent_update_too_many: "this message already has 6 updates",
  agent_update_duplicate: "it is the same text as the last update",
  agent_update_closed: "the answer to this message is already final",
};

/** What the update tool answers. A service without updates is told in words, not as an error. */
function updateResultText(result: UpdateResult): string {
  if (!result.ok) {
    return result.reason === "unknown messageId"
      ? "Update not sent: unknown messageId."
      : `Update not shown: ${result.reason}. Do not send it again; put what matters in your reply.`;
  }
  if (result.unsupported === true) {
    return "This service does not take updates yet: nothing was shown. Put what matters in your reply.";
  }
  if (result.refused !== undefined) {
    const words = UPDATE_REFUSALS[result.refused] ?? result.refused;
    return `Update not shown: ${words}. Do not send it again; put what matters in your reply.`;
  }
  return "Update shown.";
}

/** What the reply tool says to a second plain reply to a message that already has its answer. */
export const ALREADY_ANSWERED =
  "Reply not sent: this message already has its answer, and nobody wrote to you since. Do nothing more for it: end your turn without any more text or tool calls.";

/** What the reply tool says to a call with only a suggestion, kept for the answer. */
export const SUGGESTION_KEPT =
  "Suggestion kept: it goes with your answer, the plain text you end your turn with. Only the text you write after your last tool call becomes the answer, so write the whole answer now.";

/** What the reply tool says when the model answers with plain text (`replies.plainText`). */
function plainTextDescription(images: boolean, suggestions: boolean): string {
  const uses = images
    ? "to ask the person a question or to show images"
    : "to ask the person a question";
  const suggestion = suggestions
    ? " To propose the next message of the person, call it before you write the answer with only messageId and suggestion: nothing is sent then, the suggestion goes with your answer, and it does not count as a reply."
    : "";
  return ` Here answer with plain text instead: it becomes the reply. Use this tool only ${uses}, and then put the whole answer in its text.${suggestion}`;
}

function textResult(text: string): AgentToolResult {
  return { content: [{ type: "text", text }] };
}
