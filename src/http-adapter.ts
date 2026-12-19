import {
  AdapterError,
  type AttachmentRequest,
  type ChannelAdapter,
  type Delivery,
  type ReplyReceipt,
  type UpdateReceipt,
} from "./adapter.js";
import type { PollConfig, ServiceConfig } from "./config.js";
import {
  type InboundEvent,
  type Limits,
  type OutboundActivity,
  type OutboundUpdate,
  type OutboundCompacted,
  type OutboundCompaction,
  type OutboundContext,
  type OutboundJobs,
  type OutboundReasoning,
  type OutboundFailure,
  type OutboundReply,
  type OutboundStatus,
  parseImagesReceipt,
  parseInboundEvent,
} from "./protocol.js";

export interface HttpAdapterOptions {
  readonly service: ServiceConfig;
  readonly poll: PollConfig;
  readonly limits: Limits;
  readonly log: (line: string) => void;
  /** Injected for tests. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

const DELIVERY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Sent with every poll when attachments can be read: the features this agent accepts. */
export const ACCEPTS_HEADER = "x-omp-channel-accepts";
/** An attachment may take longer than a message: at least this long, or the request timeout. */
export const ATTACHMENT_TIMEOUT_MS = 60_000;

/**
 * Transport over plain HTTP with leases (see docs/protocol.md, "HTTP transport"):
 * - GET paths.messages returns { deliveries: [{ deliveryId, leaseExpiresAt, event }] } in order;
 * - POST paths.ack with { deliveryIds: [...] } after the agent admitted a delivery;
 * - POST paths.replies with a reply; POST paths.status with an agent status;
 * - POST paths.failures when a turn ended in an error and a message got no answer;
 * - POST paths.activity, only when that path is configured, with the tools being used.
 * - POST paths.updates, only when that path is configured, with a short update while the agent works.
 * - POST paths.reasoning, only when that path is configured, with pieces of the reasoning.
 * - POST paths.context and paths.compacted, only when configured, with how full the context is and
 *   the outcomes of compact requests.
 * - POST paths.jobs, only when configured, with the subagents and background commands that run.
 * - GET paths.attachment, only when configured, for the bytes of an attachment; the polls then say
 *   that attachments are accepted (ACCEPTS_HEADER).
 * - `suggestion` in a reply only when `service.suggestions` says that the service takes it.
 * A delivery that is not acknowledged before its lease ends is delivered again by the service.
 */
export function createHttpAdapter(options: HttpAdapterOptions): ChannelAdapter {
  const { service, poll, limits, log } = options;
  const fetchFn = options.fetch ?? fetch;

  const request = async (
    method: "GET" | "POST",
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    extra: { accept?: string; headers?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<Response> => {
    const url = new URL(`${service.url.pathname.replace(/\/+$/, "")}${path}`, service.url.origin);
    const timeout = AbortSignal.timeout(extra.timeoutMs ?? service.requestTimeoutMs);
    const headers: Record<string, string> = {
      ...extra.headers,
      authorization: `Bearer ${service.key}`,
      accept: extra.accept ?? "application/json",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const requestSignal = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    let response: Response;
    try {
      response = await fetchFn(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: requestSignal,
      });
    } catch (error) {
      if (timeout.aborted) {
        throw new AdapterError("the request timed out");
      }
      if (signal?.aborted) {
        throw error;
      }
      throw new AdapterError(
        `the request failed (${error instanceof Error ? error.name : "unknown"})`,
      );
    }
    if (!response.ok) {
      throw new AdapterError(`the service answered with HTTP ${response.status}`, response.status);
    }
    return response;
  };

  const ack = async (deliveryId: string): Promise<void> => {
    await request("POST", service.paths.ack, { deliveryIds: [deliveryId] }, undefined);
  };

  const attachmentPath = service.paths.attachment;
  const accepted = [
    ...(attachmentPath === undefined ? [] : ["attachments"]),
    ...(service.paths.jobs === undefined ? [] : ["jobs"]),
  ];

  const poll_ = async (signal: AbortSignal): Promise<Delivery[]> => {
    const response = await request(
      "GET",
      `${service.paths.messages}?limit=${poll.batchSize}`,
      undefined,
      signal,
      accepted.length === 0 ? {} : { headers: { [ACCEPTS_HEADER]: accepted.join(",") } },
    );
    const body: unknown = await response.json().catch(() => undefined);
    if (
      typeof body !== "object" ||
      body === null ||
      !Array.isArray((body as { deliveries?: unknown }).deliveries)
    ) {
      throw new AdapterError("the service returned an unexpected response");
    }
    const deliveries: Delivery[] = [];
    for (const item of (body as { deliveries: unknown[] }).deliveries) {
      const deliveryId =
        typeof item === "object" && item !== null
          ? (item as { deliveryId?: unknown }).deliveryId
          : undefined;
      if (typeof deliveryId !== "string" || !DELIVERY_ID_PATTERN.test(deliveryId)) {
        log("discarded a delivery without a valid deliveryId");
        continue;
      }
      const parsed = parseInboundEvent((item as { event?: unknown }).event, limits);
      if (!parsed.ok) {
        // An invalid delivery is acknowledged and dropped, so it cannot block the queue forever.
        log(`discarded invalid delivery ${deliveryId}: ${parsed.reason}`);
        await ack(deliveryId).catch(() => log(`could not acknowledge delivery ${deliveryId}`));
        continue;
      }
      deliveries.push({ deliveryId, event: parsed.value as InboundEvent });
    }
    return deliveries;
  };

  const activityPath = service.paths.activity;
  const reasoningPath = service.paths.reasoning;
  const contextPath = service.paths.context;
  const compactedPath = service.paths.compacted;
  const compactionPath = service.paths.compaction;
  const jobsPath = service.paths.jobs;
  const updatesPath = service.paths.updates;

  return {
    ...(service.suggestions === true ? { suggestions: true } : {}),

    ...(activityPath === undefined
      ? {}
      : {
          async activity(activity: OutboundActivity): Promise<void> {
            await request("POST", activityPath, activity, undefined);
          },
        }),

    ...(updatesPath === undefined
      ? {}
      : {
          async update(update: OutboundUpdate): Promise<UpdateReceipt | undefined> {
            let response: Response;
            try {
              response = await request("POST", updatesPath, update, undefined);
            } catch (error) {
              // A service without updates answers 404 or 501: that is not a failure.
              if (error instanceof AdapterError && (error.status === 404 || error.status === 501)) {
                return { unsupported: true };
              }
              throw error;
            }
            const body: unknown = await response.json().catch(() => undefined);
            const refused =
              typeof body === "object" && body !== null
                ? (body as { refused?: unknown }).refused
                : undefined;
            return typeof refused === "string" ? { refused } : undefined;
          },
        }),

    ...(reasoningPath === undefined
      ? {}
      : {
          async reasoning(reasoning: OutboundReasoning): Promise<void> {
            await request("POST", reasoningPath, reasoning, undefined);
          },
        }),

    ...(contextPath === undefined
      ? {}
      : {
          async context(report: OutboundContext): Promise<void> {
            await request("POST", contextPath, report, undefined);
          },
        }),

    ...(jobsPath === undefined
      ? {}
      : {
          async jobs(report: OutboundJobs): Promise<void> {
            await request("POST", jobsPath, report, undefined);
          },
        }),

    ...(compactionPath === undefined
      ? {}
      : {
          async compaction(report: OutboundCompaction): Promise<void> {
            await request("POST", compactionPath, report, undefined);
          },
        }),

    ...(compactedPath === undefined
      ? {}
      : {
          async compacted(outcome: OutboundCompacted): Promise<void> {
            await request("POST", compactedPath, outcome, undefined);
          },
        }),

    ...(attachmentPath === undefined
      ? {}
      : {
          async attachment(attachment: AttachmentRequest): Promise<Uint8Array> {
            const query = new URLSearchParams({
              conversationId: attachment.conversationId,
              messageId: attachment.messageId,
            });
            const path = attachmentPath.replace(
              "{attachmentId}",
              encodeURIComponent(attachment.attachmentId),
            );
            const response = await request(
              "GET",
              `${path}?${query}`,
              undefined,
              attachment.signal,
              {
                accept: "application/octet-stream",
                timeoutMs: Math.max(service.requestTimeoutMs, ATTACHMENT_TIMEOUT_MS),
              },
            );
            return readBounded(response, attachment.maxBytes);
          },
        }),

    async *receive(signal: AbortSignal): AsyncGenerator<Delivery> {
      let failures = 0;
      while (!signal.aborted) {
        let batch: Delivery[];
        try {
          batch = await poll_(signal);
          failures = 0;
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          failures += 1;
          const wait = Math.min(poll.intervalMs * 2 ** Math.min(failures, 16), poll.maxBackoffMs);
          log(
            `polling failed (${error instanceof Error ? error.name : "unknown"}), retrying in ${wait} ms`,
          );
          await sleep(wait, signal);
          continue;
        }
        if (batch.length === 0) {
          await sleep(poll.intervalMs, signal);
          continue;
        }
        for (const delivery of batch) {
          if (signal.aborted) {
            return;
          }
          yield delivery;
        }
      }
    },

    async reply(reply: OutboundReply): Promise<ReplyReceipt | undefined> {
      const response = await request("POST", service.paths.replies, reply, undefined);
      // A service may say that the question, images or suggestion of the reply were not shown;
      // any other body is ignored.
      const body: unknown = await response.json().catch(() => undefined);
      if (typeof body !== "object" || body === null) {
        return undefined;
      }
      const { questionRefused, suggestionRefused, images } = body as Record<string, unknown>;
      const shownImages = parseImagesReceipt(images);
      const receipt: ReplyReceipt = {
        ...(typeof questionRefused === "string" ? { questionRefused } : {}),
        ...(typeof suggestionRefused === "string" ? { suggestionRefused } : {}),
        ...(shownImages === undefined ? {} : { images: shownImages }),
      };
      return Object.keys(receipt).length === 0 ? undefined : receipt;
    },

    async ack(deliveryId: string): Promise<void> {
      await ack(deliveryId);
    },

    async status(status: OutboundStatus): Promise<void> {
      await request("POST", service.paths.status, status, undefined);
    },

    async failure(failure: OutboundFailure): Promise<void> {
      await request("POST", service.paths.failures, failure, undefined);
    },
  };
}

/**
 * Reads a body of at most `limit` bytes. A declared length over it is refused before reading, and
 * the reading stops at the first byte past it: a service cannot make the agent hold more.
 */
async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new AdapterError("the attachment is larger than its message declared");
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel().catch(() => undefined);
      throw new AdapterError("the attachment is larger than its message declared");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, length);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
