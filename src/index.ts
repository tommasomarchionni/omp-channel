import { readFileSync } from "node:fs";
import { ConfigError, type ReadText, loadConfig } from "./config.js";
import { createChannelExtension } from "./extension.js";
import { createHttpAdapter } from "./http-adapter.js";
import { loadAdapterModule } from "./module-adapter.js";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

export {
  type AttachmentRequest,
  type ChannelAdapter,
  type Delivery,
  type PeerRequest,
  type ReplyReceipt,
  type UpdateReceipt,
  AdapterError,
  isChannelAdapter,
} from "./adapter.js";
export { type ChannelConfig, ConfigError, loadConfig, parseServiceUrl } from "./config.js";
export { createChannelExtension, REPLY_TOOL_NAME } from "./extension.js";
export { AttachmentStore, type AttachmentStoreOptions } from "./attachments.js";
export { createHttpAdapter } from "./http-adapter.js";
export {
  type AcceptedFeature,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_NAME_LENGTH,
  ATTACHMENT_MEDIA_TYPES,
  ATTACHMENT_TOOL_NAME,
  type AttachmentMediaType,
  type MessageAttachment,
  DEFAULT_LIMITS,
  MCP_NOTIFICATION_METHOD,
  PROTOCOL_VERSION,
  formatForSession,
  parseInboundEvent,
  parseMcpNotification,
  parseQuestion,
  parseReplyInput,
  parseSuggestion,
  SUGGESTION_MAX_LENGTH,
  QUESTION_MAX_OPTION_LENGTH,
  QUESTION_MAX_OPTIONS,
  QUESTION_MAX_TEXT_LENGTH,
  type InboundEvent,
  type MessageEvent,
  type PeerNoticeEvent,
  IMAGE_MAX_ALT_LENGTH,
  IMAGE_MAX_BYTES,
  REPLY_MAX_IMAGES,
  type ActivityState,
  type AgentStart,
  COMPACT_MAX_INSTRUCTIONS_LENGTH,
  COMPACT_SUMMARY_MAX_LENGTH,
  type CompactEvent,
  type CompactFailureCode,
  type CompactOutcome,
  type DraftReport,
  type ImageMediaType,
  type ImageRefusal,
  type ImagesReceipt,
  type ReplyImage,
  type OutboundActivity,
  type OutboundUpdate,
  type OutboundCompacted,
  type OutboundCompaction,
  type OutboundContext,
  type OutboundJobs,
  type JobKind,
  type JobReport,
  type JobState,
  JOB_TITLE_MAX_LENGTH,
  JOBS_MAX,
  type OutboundReasoning,
  type OutboundReply,
  type ReplyQuestion,
  type OutboundStatus,
} from "./protocol.js";

const readText: ReadText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
};

/**
 * Entry point loaded by Oh My Pi. A configuration problem disables the channel and is written to
 * stderr (stdout belongs to the terminal interface). The message never contains a key.
 */
export default async function ompChannel(pi: ExtensionAPI): Promise<void> {
  const log = (line: string): void => {
    process.stderr.write(`[omp-channel] ${line}\n`);
  };
  try {
    const cwd = process.cwd();
    const config = loadConfig({ env: process.env, cwd, readText });
    const adapter =
      config.adapterModule !== undefined
        ? await loadAdapterModule(config.adapterModule, cwd)
        : config.service !== undefined
          ? createHttpAdapter({
              service: config.service,
              poll: config.poll,
              limits: config.limits,
              log,
            })
          : undefined;
    createChannelExtension({ config, adapter, log })(pi);
  } catch (error) {
    const reason = error instanceof ConfigError ? error.message : "unexpected error";
    log(`disabled: ${reason}`);
  }
}
