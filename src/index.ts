import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ConfigError, loadConfig, type ReadText } from "./config.js";
import { createChannelExtension } from "./extension.js";
import { createHttpAdapter } from "./http-adapter.js";
import { loadAdapterModule } from "./module-adapter.js";

export {
  AdapterError,
  type AttachmentRequest,
  type ChannelAdapter,
  type Delivery,
  isChannelAdapter,
  type PeerRequest,
  type ReplyReceipt,
  type UpdateReceipt,
} from "./adapter.js";
export { AttachmentStore, type AttachmentStoreOptions } from "./attachments.js";
export { type ChannelConfig, ConfigError, loadConfig, parseServiceUrl } from "./config.js";
export { createChannelExtension, REPLY_TOOL_NAME } from "./extension.js";
export { createHttpAdapter } from "./http-adapter.js";
export {
  type AcceptedFeature,
  type ActivityState,
  type AgentStart,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_NAME_LENGTH,
  ATTACHMENT_MEDIA_TYPES,
  ATTACHMENT_TOOL_NAME,
  type AttachmentMediaType,
  COMPACT_MAX_INSTRUCTIONS_LENGTH,
  COMPACT_SUMMARY_MAX_LENGTH,
  type CompactEvent,
  type CompactFailureCode,
  type CompactOutcome,
  DEFAULT_LIMITS,
  type DraftReport,
  formatForSession,
  IMAGE_MAX_ALT_LENGTH,
  IMAGE_MAX_BYTES,
  type ImageMediaType,
  type ImageRefusal,
  type ImagesReceipt,
  type InboundEvent,
  JOB_TITLE_MAX_LENGTH,
  JOBS_MAX,
  type JobKind,
  type JobReport,
  type JobState,
  MCP_NOTIFICATION_METHOD,
  type MessageAttachment,
  type MessageEvent,
  type OutboundActivity,
  type OutboundCompacted,
  type OutboundContext,
  type OutboundJobs,
  type OutboundReasoning,
  type OutboundReply,
  type OutboundStatus,
  type OutboundUpdate,
  type PeerNoticeEvent,
  PROTOCOL_VERSION,
  parseInboundEvent,
  parseMcpNotification,
  parseQuestion,
  parseReplyInput,
  QUESTION_MAX_OPTION_LENGTH,
  QUESTION_MAX_OPTIONS,
  QUESTION_MAX_TEXT_LENGTH,
  REPLY_MAX_IMAGES,
  type ReplyImage,
  type ReplyQuestion,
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
