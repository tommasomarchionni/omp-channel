import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import {
  Dispatcher,
  type SessionPort,
  SUGGESTION_TOO_LATE,
  SUGGESTION_UNSUPPORTED,
} from "../src/dispatcher.js";
import type { SendUserMessageOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { InboundEvent, OutboundReply, OutboundStatus } from "../src/protocol.js";
import { flush } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

function fakeSession(options: { idle?: boolean; reject?: boolean; delayMs?: number } = {}) {
  const sent: { content: string; options: SendUserMessageOptions }[] = [];
  let aborts = 0;
  const session: SessionPort = {
    async send(content, sendOptions) {
      if (options.delayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (options.reject) {
        throw Object.assign(new Error("dropped"), { name: "PromptDroppedError" });
      }
      sent.push({ content, options: sendOptions });
    },
    abort: () => {
      aborts += 1;
    },
    isIdle: () => options.idle ?? true,
  };
  return { session, sent, aborts: () => aborts };
}

function fakeAdapter() {
  const replies: OutboundReply[] = [];
  const statuses: OutboundStatus[] = [];
  const interrupts: string[] = [];
  const closes: string[] = [];
  const adapter: ChannelAdapter = {
    receive: async function* () {},
    reply: async (reply) => {
      replies.push(reply);
    },
    status: async (status) => {
      statuses.push(status);
    },
    interrupt: async (conversationId) => {
      interrupts.push(conversationId);
    },
    close: async (conversationId) => {
      closes.push(conversationId);
    },
  };
  return { adapter, replies, statuses, interrupts, closes };
}

const message = (
  conversationId: string,
  messageId: string,
  extra: Partial<InboundEvent> = {},
): InboundEvent =>
  ({
    type: "message",
    conversationId,
    messageId,
    sender: "ann",
    attribution: "agent",
    text: `text ${messageId}`,
    ...extra,
  }) as InboundEvent;

function setup(sessionOptions = {}, withAdapter = true) {
  const session = fakeSession(sessionOptions);
  const adapter = fakeAdapter();
  const logs: string[] = [];
  const dispatcher = new Dispatcher({
    config,
    session: session.session,
    adapter: withAdapter ? adapter.adapter : undefined,
    log: (line) => logs.push(line),
    now: () => new Date("2026-11-26T10:00:00Z"),
    newId: () => "reply-1",
  });
  return { dispatcher, ...session, ...adapter, logs };
}

describe("Dispatcher", () => {
  it("admits a message as a follow-up with the configured attribution", async () => {
    const env = setup();
    assert.equal(await env.dispatcher.submit(message("c1", "m1")), "admitted");
    assert.equal(env.sent.length, 1);
    assert.deepEqual(env.sent[0]?.options, { deliverAs: "followUp", attribution: "agent" });
    assert.equal(env.dispatcher.activeConversation, "c1");
  });

  it("shows only the message context keys listed in context.include to the model", async () => {
    const withInclude = loadConfig({
      env: {},
      cwd: "/",
      readText: (path) =>
        path === "/.omp/omp-channel.json"
          ? JSON.stringify({ context: { include: ["route"] } })
          : undefined,
    });
    const env = setup();
    const dispatcher = new Dispatcher({
      config: withInclude,
      session: env.session,
      adapter: env.adapter,
      log: () => {},
      now: () => new Date("2026-11-26T10:00:00Z"),
      newId: () => "reply-1",
    });
    await dispatcher.submit(message("c1", "m1", { context: { route: "/x", title: "hidden" } }));
    assert.equal(env.sent.length, 1);
    assert.match(env.sent[0]?.content ?? "", /<channel-context route="\/x"><\/channel-context>/);
    assert.equal((env.sent[0]?.content ?? "").includes("hidden"), false);
  });

  it("uses the attribution set by the service when present", async () => {
    const env = setup();
    await env.dispatcher.submit(message("c1", "m1", { attribution: "user" }));
    assert.equal(env.sent[0]?.options.attribution, "user");
  });

  it("delivers a message only once, by messageId", async () => {
    const env = setup();
    await env.dispatcher.submit(message("c1", "m1"));
    assert.equal(await env.dispatcher.submit(message("c1", "m1")), "duplicate");
    assert.equal(env.sent.length, 1);
  });

  it("keeps one open conversation: other conversations are refused until it closes", async () => {
    const env = setup();
    await env.dispatcher.submit(message("c1", "m1"));
    assert.equal(await env.dispatcher.submit(message("c2", "m2")), "refused");
    await env.dispatcher.submit({ type: "close", conversationId: "c1" });
    assert.equal(env.dispatcher.activeConversation, undefined);
    assert.equal(await env.dispatcher.submit(message("c2", "m3")), "admitted");
    assert.equal(env.closes[0], "c1");
  });

  it("keeps the order of events, even when admission is slow", async () => {
    const env = setup({ delayMs: 5 });
    const outcomes = await Promise.all([
      env.dispatcher.submit(message("c1", "a")),
      env.dispatcher.submit(message("c1", "b")),
      env.dispatcher.submit(message("c1", "c")),
    ]);
    assert.deepEqual(outcomes, ["admitted", "admitted", "admitted"]);
    assert.deepEqual(
      env.sent.map((item) => /messageId: (\S+?)\)/.exec(item.content)?.[1]),
      ["a", "b", "c"],
    );
  });

  it("drops events beyond maxPending instead of queueing without bound", async () => {
    const env = setup({ delayMs: 20 });
    const limited = new Dispatcher({
      config: loadConfig({
        env: { OMP_CHANNEL_CONFIG: "/c.json" },
        cwd: "/",
        readText: () => JSON.stringify({ limits: { maxPending: 1 } }),
      }),
      session: env.session,
      adapter: undefined,
      log: () => undefined,
    });
    const first = limited.submit(message("c1", "a"));
    assert.equal(await limited.submit(message("c1", "b")), "dropped");
    assert.equal(await first, "admitted");
  });

  it("does not remember a rejected message, so a redelivery can be admitted", async () => {
    const env = setup({ reject: true });
    assert.equal(await env.dispatcher.submit(message("c1", "m1")), "rejected");
    assert.equal(env.logs.length, 1);
    assert.equal(env.logs[0]?.includes("text m1"), false, "logs never contain message text");
  });

  it("interrupt aborts only a busy agent and only for the open conversation", async () => {
    const busy = setup({ idle: false });
    await busy.dispatcher.submit(message("c1", "m1"));
    assert.equal(
      await busy.dispatcher.submit({ type: "interrupt", conversationId: "c9" }),
      "ignored",
    );
    assert.equal(busy.aborts(), 0);
    assert.equal(
      await busy.dispatcher.submit({ type: "interrupt", conversationId: "c1" }),
      "admitted",
    );
    assert.equal(busy.aborts(), 1);
    assert.deepEqual(busy.interrupts, ["c1"]);

    const idle = setup({ idle: true });
    await idle.dispatcher.submit(message("c1", "m1"));
    await idle.dispatcher.submit({ type: "interrupt", conversationId: "c1" });
    assert.equal(idle.aborts(), 0, "an idle agent is not aborted");
  });

  it("applies a redelivered interrupt only once, by deliveryId", async () => {
    const env = setup({ idle: false });
    await env.dispatcher.submit(message("c1", "m1"));
    await env.dispatcher.submit({ type: "interrupt", conversationId: "c1" }, "d-1");
    assert.equal(
      await env.dispatcher.submit({ type: "interrupt", conversationId: "c1" }, "d-1"),
      "duplicate",
    );
    assert.equal(env.aborts(), 1);
  });

  it("reports status for the open conversation only", async () => {
    const env = setup();
    env.dispatcher.setStatus("working");
    assert.equal(env.statuses.length, 0, "no conversation is open yet");
    await env.dispatcher.submit(message("c1", "m1"));
    env.dispatcher.setStatus("working");
    env.dispatcher.setStatus("free");
    await flush();
    assert.deepEqual(
      env.statuses.map((item) => [item.conversationId, item.status]),
      [
        ["c1", "working"],
        ["c1", "free"],
      ],
    );
  });

  it("replies only to a messageId it delivered, bound to its conversation", async () => {
    const env = setup();
    await env.dispatcher.submit(message("c1", "m1"));
    assert.deepEqual(await env.dispatcher.reply("unknown", "x"), {
      ok: false,
      reason: "unknown messageId",
    });
    assert.deepEqual(await env.dispatcher.reply("m1", "answer"), { ok: true });
    assert.deepEqual(env.replies[0], {
      type: "reply",
      conversationId: "c1",
      messageId: "reply-1",
      replyTo: "m1",
      text: "answer",
      at: "2026-11-26T10:00:00.000Z",
    });
  });

  it("passes a question with the reply and reports a question the service did not show", async () => {
    const env = setup();
    const question = { text: "Which?", options: ["A", "B"] };
    const refusing: ChannelAdapter = {
      receive: async function* () {},
      reply: async (reply) => {
        env.replies.push(reply);
        return { questionRefused: "another question\nwaits for an answer" };
      },
    };
    const dispatcher = new Dispatcher({
      config,
      session: env.session,
      adapter: refusing,
      log: () => undefined,
      newId: () => "reply-1",
    });
    await dispatcher.submit(message("c1", "m1"));
    assert.deepEqual(await dispatcher.reply("m1", "answer", question), {
      ok: true,
      questionRefused: "another question waits for an answer",
    });
    assert.deepEqual(env.replies.at(-1)?.question, question);
    // Without a question the receipt says nothing to the model.
    await dispatcher.submit(message("c1", "m2"));
    assert.deepEqual(await dispatcher.reply("m2", "answer"), { ok: true });
  });

  const images = [
    { mediaType: "image/png" as const, data: "AA==", alt: "first" },
    { mediaType: "image/jpeg" as const, data: "AQ==" },
    { mediaType: "image/webp" as const, data: "Ag==" },
  ];

  async function replyWithImages(receipt: unknown, sent = images) {
    const env = setup();
    const answering: ChannelAdapter = {
      receive: async function* () {},
      reply: async (reply) => {
        env.replies.push(reply);
        return receipt as undefined;
      },
    };
    const dispatcher = new Dispatcher({
      config,
      session: env.session,
      adapter: answering,
      log: () => undefined,
    });
    await dispatcher.submit(message("c1", "m1"));
    const result = await dispatcher.reply("m1", "answer", undefined, sent);
    return { result, reply: env.replies[0] };
  }

  it("sends the images with the reply and says nothing when all were shown", async () => {
    const { result, reply } = await replyWithImages({ images: { shown: 3 } });
    assert.deepEqual(reply?.images, images);
    assert.deepEqual(result, { ok: true });
  });

  it("counts no image as shown when the receipt does not speak of images", async () => {
    for (const receipt of [undefined, {}, { stored: true }, { images: "ok" }, "ok"]) {
      const { result } = await replyWithImages(receipt);
      assert.ok(result.ok);
      assert.deepEqual(
        result.images?.refused.map((item) => item.index),
        [0, 1, 2],
        JSON.stringify(receipt),
      );
      assert.match(result.images?.refused[0]?.reason ?? "", /did not confirm/);
      assert.equal(result.images?.unnamed, 0);
    }
  });

  it("reports the images the service did not show, with cleaned reasons", async () => {
    const { result } = await replyWithImages({
      images: {
        shown: 1,
        refused: [
          { index: 2, reason: `bad\nfile token=abcdef123456 ${"x".repeat(600)}` },
          { index: 2, reason: "again" },
          { index: 3, reason: "no such image" },
          { index: -1, reason: "no such image" },
          { index: 1.5, reason: "no such image" },
        ],
      },
    });
    assert.ok(result.ok);
    assert.equal(result.images?.refused.length, 1);
    const reason = result.images?.refused[0]?.reason ?? "";
    assert.match(reason, /^bad file token=\[hidden\] x+…$/);
    assert.equal(reason.length, 500);
    // One more is missing from the count, and the service did not name it.
    assert.equal(result.images?.unnamed, 1);
  });

  it("names a refusal without a reason, and never counts more than it sent", async () => {
    const { result } = await replyWithImages({ images: { shown: 99, refused: [{ index: 0 }] } });
    assert.ok(result.ok);
    assert.deepEqual(result.images, {
      refused: [{ index: 0, reason: "no reason given" }],
      unnamed: 0,
    });
  });

  it("ignores what a receipt says about images when none were sent", async () => {
    const { result, reply } = await replyWithImages(
      { images: { shown: 0, refused: [{ index: 0, reason: "x" }] } },
      [],
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(Object.hasOwn(reply ?? {}, "images"), false);
  });

  it("knows whether a reply to a message can be sent at all", async () => {
    const env = setup();
    assert.equal(env.dispatcher.canReply("m1"), false);
    await env.dispatcher.submit(message("c1", "m1"));
    assert.equal(env.dispatcher.canReply("m1"), true);
    const unconfigured = setup({}, false);
    await unconfigured.dispatcher.submit(message("c1", "m1"));
    assert.equal(unconfigured.dispatcher.canReply("m1"), false);
  });

  it("reports when replies are not configured, without any call to a service", async () => {
    const env = setup({}, false);
    await env.dispatcher.submit(message("c1", "m1"));
    assert.deepEqual(await env.dispatcher.reply("m1", "x"), {
      ok: false,
      reason: "replies are not configured",
    });
  });

  it("does not expose adapter internals when a reply fails", async () => {
    const env = setup();
    const failing: ChannelAdapter = {
      receive: async function* () {},
      reply: async () => {
        throw new Error("Bearer secret-value leaked");
      },
    };
    const dispatcher = new Dispatcher({
      config,
      session: env.session,
      adapter: failing,
      log: () => undefined,
    });
    await dispatcher.submit(message("c1", "m1"));
    const result = await dispatcher.reply("m1", "x");
    assert.deepEqual(result, {
      ok: false,
      reason: "the service did not accept the reply: the request failed (Error)",
    });
    assert.equal(JSON.stringify(result).includes("secret-value"), false);
  });
});

describe("Dispatcher and suggestions", () => {
  it("keeps a suggestion for the answer the run ends with, once, and only while it is open", async () => {
    const { session } = fakeSession();
    const { adapter, replies } = fakeAdapter();
    const dispatcher = new Dispatcher({
      config,
      session,
      adapter: { ...adapter, suggestions: true },
      log: () => undefined,
    });
    await dispatcher.submit(message("c1", "m1"));
    assert.deepEqual(dispatcher.holdSuggestion("x", "Next"), {
      ok: false,
      reason: "unknown messageId",
    });
    assert.deepEqual(dispatcher.holdSuggestion("m1", "Next"), { ok: true });
    await dispatcher.settle([
      { messageIds: ["m1"], outcome: "completed", reason: undefined, text: "Done." },
    ]);
    assert.equal(replies[0]?.suggestion, "Next");
    assert.deepEqual(dispatcher.holdSuggestion("m1", "Again"), {
      ok: false,
      reason: SUGGESTION_TOO_LATE,
    });
  });

  it("never hands a suggestion to an adapter that does not declare them", async () => {
    const { session } = fakeSession();
    const { adapter, replies } = fakeAdapter();
    const dispatcher = new Dispatcher({ config, session, adapter, log: () => undefined });
    await dispatcher.submit(message("c1", "m1"));
    assert.deepEqual(dispatcher.holdSuggestion("m1", "Next"), {
      ok: false,
      reason: SUGGESTION_UNSUPPORTED,
    });
    const result = await dispatcher.reply("m1", "Done.", undefined, [], "Next");
    assert.deepEqual(result, { ok: true, suggestionNotShown: SUGGESTION_UNSUPPORTED });
    assert.equal("suggestion" in (replies[0] ?? {}), false);
  });
});
