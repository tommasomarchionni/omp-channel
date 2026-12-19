import type {
  AgentStart,
  DraftReport,
  ImagesReceipt,
  InboundEvent,
  OutboundActivity,
  OutboundCompacted,
  OutboundCompaction,
  OutboundContext,
  OutboundFailure,
  OutboundJobs,
  OutboundReasoning,
  OutboundReply,
  OutboundStatus,
  OutboundUpdate,
} from "./protocol.js";

/** One event from a service, with the lease id that the service uses for acknowledgement. */
export interface Delivery {
  /** Present when the transport leases deliveries (the HTTP transport does). */
  readonly deliveryId?: string;
  readonly event: InboundEvent;
}

/**
 * What a service may answer to a reply. `questionRefused` says that the reply was accepted but its
 * question was not shown, and why (for example, another question is still waiting for an answer).
 * `images` says how many images of the reply were shown and why others were not; a reply with
 * images answered without it counts as none shown. `suggestionRefused` says that the reply was
 * accepted but its suggestion was not shown, and why; without it a suggestion counts as shown. The
 * texts are shown to the model: they must not contain keys or message text.
 */
export interface ReplyReceipt {
  readonly questionRefused?: string;
  readonly suggestionRefused?: string;
  readonly images?: ImagesReceipt;
  /**
   * The service asks the model to write a fresh summary of the conversation (docs/protocol.md,
   * section 20). Told to the model only when the adapter has `history`.
   */
  readonly summaryWanted?: boolean;
}

/** A call about the past of a conversation (docs/protocol.md, section 20). */
export type HistoryRequest =
  | { readonly action: "context"; readonly conversationId: string; readonly before?: number }
  | { readonly action: "summary"; readonly conversationId: string; readonly text: string };

/**
 * What a service may answer to an update (docs/protocol.md, section 7.3). `refused` says that the
 * update was not shown and why: the reason the service gave, a known code (`agent_update_too_soon`,
 * `agent_update_too_many`, `agent_update_duplicate`, `agent_update_closed`) or a plain sentence.
 * `unsupported` says that the service has no updates at all. Nothing means that it was shown.
 */
export interface UpdateReceipt {
  readonly refused?: string;
  readonly unsupported?: boolean;
}

/** What the model asks about the other agents (docs/protocol.md, section 19). */
export type PeerRequest =
  | { readonly action: "list" }
  | {
      readonly action: "send";
      readonly to: string;
      readonly text: string;
      /** The model's id of this message: the service answers a repeat with the first one. */
      readonly clientId: string;
      readonly inReplyTo?: string;
    }
  | { readonly action: "read"; readonly messageId?: string }
  | { readonly action: "status"; readonly to: string };

/**
 * A request for the content of an attachment (docs/protocol.md, section 3.7). The ids are those of
 * a message admitted in this session, of the open conversation, and of one of its attachments.
 */
export interface AttachmentRequest {
  readonly conversationId: string;
  readonly messageId: string;
  readonly attachmentId: string;
  /** The size the message declared: more bytes than this are refused, so stop reading after it. */
  readonly maxBytes: number;
  /** Aborts when the tool call is cancelled or the request takes too long. */
  readonly signal: AbortSignal;
}

/**
 * Contract a service implements to connect to omp-channel from code (see docs/protocol.md).
 * Only `receive` and `reply` are required. The others are optional hooks.
 */
export interface ChannelAdapter {
  /**
   * Yields deliveries in the order the service sent them. The consumer awaits each one before
   * asking for the next, so the order is kept. Stops when `signal` aborts.
   */
  receive(signal: AbortSignal): AsyncIterable<Delivery>;
  /**
   * Posts a reply. Throws when the service does not accept it. May return a receipt about the
   * question and the images of the reply; nothing means that the reply and its question were
   * accepted and that no image was shown.
   */
  reply(reply: OutboundReply): Promise<void | ReplyReceipt>;
  /**
   * True: the service takes `suggestion` in a reply, the next message the person would most likely
   * send (docs/protocol.md, section 7.4). Without it no reply carries a suggestion and the model is
   * told that suggestions are not shown here.
   */
  readonly suggestions?: boolean;
  /** Acknowledges a delivery once the agent has admitted it. Without it, the service may redeliver. */
  ack?(deliveryId: string): Promise<void>;
  /** Reports agent state for a conversation. Best effort. */
  status?(status: OutboundStatus): Promise<void>;
  /**
   * Reports that a message got no answer because the turn ended in an error. Without it the
   * service learns nothing and the message stays unanswered. Throws when it is not accepted.
   */
  failure?(failure: OutboundFailure): Promise<void>;
  /**
   * Reports a tool the agent is using for a message, or how that use ended. Best effort: a report
   * that is refused is logged and not sent again. Without it no activity is collected. `order`
   * places the use among the blocks of thinking of the message (docs/protocol.md, section 11.1).
   */
  activity?(activity: OutboundActivity): Promise<void>;
  /**
   * Sends a short update for the person while the agent works on a message (docs/protocol.md,
   * section 7.3). It may return a receipt: the service refused it (too soon, too many, twice, after
   * the final answer) or does not take updates. Throws when the request fails. Without it the
   * `update` tool is not offered to the model.
   */
  update?(update: OutboundUpdate): Promise<void | UpdateReceipt>;
  /**
   * Reports a piece of the agent's reasoning for a message. Best effort: a piece that is refused is
   * logged and not sent again. Without it no reasoning is collected. `block` says which block of
   * thinking the piece belongs to, and `order` places that block among the tool uses of the message
   * (docs/protocol.md, section 11.1).
   */
  reasoning?(reasoning: OutboundReasoning): Promise<void>;
  /**
   * Reports a piece of the answer the model is writing to a message, before its reply. Best
   * effort: a piece that is refused is logged and not sent again, and the reply follows whatever
   * happens here. Without it no draft is collected.
   */
  draft?(report: DraftReport): Promise<void>;
  /**
   * Reports how full the context of the agent is: the window, the tokens in use and the model
   * (docs/protocol.md, section 13). Best effort: a report that is refused is logged once and not
   * sent again. Without it Oh My Pi is not asked for the numbers.
   */
  context?(report: OutboundContext): Promise<void>;
  /**
   * Reports the jobs the agent has running in the background (subagents and commands), by name,
   * state and times only (docs/protocol.md, section 18). Best effort: a report that is refused is
   * logged once and not sent again. Without it Oh My Pi is not asked for its jobs.
   */
  jobs?(report: OutboundJobs): Promise<void>;
  /**
   * Reports the outcome of a `compact` request: `done` with the numbers and the summary Oh My Pi
   * gave, or `failed` with a code and a reason (docs/protocol.md, section 14). Throws when it is not
   * accepted; it is tried again after 1 and 5 seconds. Without it the outcome is only logged.
   */
  compacted?(outcome: OutboundCompacted): Promise<void>;
  /**
   * Reports the compactions Oh My Pi does on its own, when they start and how they end, and the
   * start of the requested ones (docs/protocol.md, section 14.1). Best effort: a report that is
   * refused is logged and not sent again.
   */
  compaction?(report: OutboundCompaction): Promise<void>;
  /**
   * Called once when the agent session starts, with the context window and the model when Oh My Pi
   * gives them, before `receive` is called, so the adapter can declare them when it registers with
   * its service. `receive` waits for it at most 5 seconds, and for the start of the session at
   * most 10 seconds (then this is called without numbers). Optional.
   */
  start?(info: AgentStart): Promise<void>;
  /**
   * Returns the content of an attachment of a message, as bytes. Throws when the service does not
   * give it. omp-channel checks size, type and SHA-256 and writes the file itself: the adapter
   * never chooses a path. Without it attachments cannot be read, and `start` does not offer them.
   */
  attachment?(request: AttachmentRequest): Promise<Uint8Array>;
  /**
   * Lists, writes to or reads from the other agents, and returns what the service answered, as
   * plain JSON data. The adapter adds what proves who this agent is: no credential is in the
   * request or may be in the result. Throws when the service refuses; the message of an
   * AdapterError reaches the model. Without it the `peer_*` tools are not offered, `start` does not
   * offer `peers` and `peer_notice` events are ignored.
   */
  peer?(request: PeerRequest, signal: AbortSignal): Promise<unknown>;
  /**
   * Reads what was said in a conversation before this session (`context`: the bounded pack of the
   * service, as plain JSON data) or stores the model's summary of it (`summary`: answers
   * `{ stored: boolean }`). The adapter adds what proves who this agent is. Without it the
   * `conversation_context` and `conversation_summary` tools are not offered and `start` does not
   * offer `history`.
   */
  history?(request: HistoryRequest, signal: AbortSignal): Promise<unknown>;
  /** Tells the service that an interrupt was applied. Optional. */
  interrupt?(conversationId: string): Promise<void>;
  /** Tells the service that a conversation was closed on the agent side. Optional. */
  close?(conversationId: string): Promise<void>;
  /**
   * A short plain-text description of the adapter's state, shown by the `/channel-status` command.
   * It is for the person who runs the agent: it must not contain keys or message text. Optional.
   */
  describe?(): Promise<string> | string;
}

export function isChannelAdapter(value: unknown): value is ChannelAdapter {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.receive === "function" && typeof candidate.reply === "function";
}

/**
 * Error raised by adapters. Its message is safe to show to the model or to log: it must never
 * contain the service key, request bodies, or message text.
 */
export class AdapterError extends Error {
  /** The HTTP status when the service answered with one. */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
    this.name = "AdapterError";
  }
}

/**
 * The message of an adapter refusal, or undefined for any other error. A refusal is an
 * AdapterError, or an error named so or carrying a lower-case `code` (an adapter module may bundle
 * its own copy of the class, so `instanceof` is not enough). System errors, whose codes are upper
 * case (ECONNREFUSED) and whose messages can name hosts, are not refusals.
 */
export function refusalMessage(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  const refusal =
    error instanceof AdapterError ||
    error.name === "AdapterError" ||
    (typeof code === "string" && /^[a-z][a-z0-9_.-]*$/.test(code));
  return refusal ? error.message : undefined;
}
