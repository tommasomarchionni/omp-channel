import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelAdapter, Delivery } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { ALREADY_ANSWERED, createChannelExtension, REPLY_TOOL_NAME } from "../src/extension.js";
import type { OutboundReply, OutboundStatus } from "../src/protocol.js";
import { fakeContext, fakePi, flush, resultText } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });
const plainTextConfig = () =>
  loadConfig({
    env: {},
    cwd: "/",
    readText: (path) =>
      path.endsWith(".json") ? JSON.stringify({ replies: { plainText: true } }) : undefined,
  });

const messageEvent = (messageId: string, conversationId = "c1") => ({
  type: "mcp_notification" as const,
  server: "omp-channel",
  method: "notifications/omp/channel",
  params: {
    type: "message",
    conversationId,
    messageId,
    sender: "ann",
    attribution: "agent",
    text: `text ${messageId}`,
  },
});

interface TestAdapter extends ChannelAdapter {
  acks: string[];
  replies: OutboundReply[];
  statuses: OutboundStatus[];
}

/** Adapter that yields the given deliveries and then waits until its signal aborts. */
function scriptedAdapter(deliveries: Delivery[]): TestAdapter {
  const acks: string[] = [];
  const replies: OutboundReply[] = [];
  const statuses: OutboundStatus[] = [];
  return {
    acks,
    replies,
    statuses,
    async *receive(signal) {
      for (const delivery of deliveries) {
        yield delivery;
      }
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
    reply: async (reply) => {
      replies.push(reply);
    },
    ack: async (deliveryId) => {
      acks.push(deliveryId);
    },
    status: async (status) => {
      statuses.push(status);
    },
  };
}

const delivery = (deliveryId: string, messageId: string): Delivery => ({
  deliveryId,
  event: {
    type: "message",
    conversationId: "c1",
    messageId,
    sender: "ann",
    attribution: "agent",
    text: `text ${messageId}`,
  },
});

describe("MCP push path", () => {
  it("admits a notification as a follow-up and only once", async () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    pi.notify(messageEvent("m1"));
    pi.notify(messageEvent("m1"));
    await flush();
    assert.equal(pi.sent.length, 1);
    assert.deepEqual(pi.sent[0]?.options, { deliverAs: "followUp", attribution: "agent" });
  });

  it("ignores notifications from other servers and logs invalid ones without their text", async () => {
    const logs: string[] = [];
    const pi = fakePi();
    createChannelExtension({ config, log: (line) => logs.push(line) })(pi.api);
    pi.lifecycle("session_start");
    pi.notify({ ...messageEvent("m1"), server: "other" });
    pi.notify({
      ...messageEvent("m2"),
      params: {
        type: "message",
        conversationId: "c1",
        messageId: "m2",
        sender: "a",
        attribution: "agent",
        text: "",
      },
    });
    await flush();
    assert.equal(pi.sent.length, 0);
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.includes("text"), true);
  });

  it("logs a prompt the session refused", async () => {
    const logs: string[] = [];
    const pi = fakePi("reject");
    createChannelExtension({ config, log: (line) => logs.push(line) })(pi.api);
    pi.lifecycle("session_start");
    pi.notify(messageEvent("m1"));
    await flush();
    await flush();
    assert.equal(logs.includes("MCP channel event not admitted: rejected"), true);
    assert.equal(
      logs.some((line) => line.includes("text m1")),
      false,
      "logs never contain message text",
    );
  });
});

describe("reply tool", () => {
  it("is registered with a strict schema", () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    const tool = pi.tool(REPLY_TOOL_NAME);
    const schema = tool.parameters as unknown as {
      required: string[];
      additionalProperties: boolean;
    };
    assert.deepEqual(schema.required, ["messageId", "text"]);
    assert.equal(schema.additionalProperties, false);
  });

  it("refuses a messageId that was not delivered in this session", async () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    const result = await pi
      .tool(REPLY_TOOL_NAME)
      .execute("t1", { messageId: "x", text: "y" }, undefined, undefined, fakeContext());
    assert.equal(resultText(result), "Reply not sent: unknown messageId.");
  });

  it("rejects invalid arguments before doing anything", async () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    const result = await pi
      .tool(REPLY_TOOL_NAME)
      .execute("t2", { messageId: "x", text: "" }, undefined, undefined, fakeContext());
    assert.match(resultText(result), /^Reply rejected: text must be/);
  });

  it("posts the reply through the adapter, bound to the messageId", async () => {
    const pi = fakePi();
    const adapter = scriptedAdapter([delivery("d1", "m1")]);
    const stop = new AbortController();
    createChannelExtension({ config, adapter })(pi.api);
    pi.lifecycle("session_start");
    await flush();
    pi.notify(messageEvent("m1"));
    const result = await pi
      .tool(REPLY_TOOL_NAME)
      .execute("t3", { messageId: "m1", text: "answer" }, undefined, undefined, fakeContext());
    stop.abort();
    assert.equal(resultText(result), "Reply sent.");
    assert.equal(adapter.replies[0]?.replyTo, "m1");
    assert.equal(adapter.replies[0]?.text, "answer");
  });

  it("does not send a second plain reply to a message in the same run, and says to stop", async () => {
    const pi = fakePi();
    const adapter = scriptedAdapter([delivery("d1", "m1")]);
    createChannelExtension({ config: plainTextConfig(), adapter })(pi.api);
    pi.lifecycle("session_start");
    await flush();
    pi.notify(messageEvent("m1"));
    const reply = (text: string, extra: object = {}) =>
      pi
        .tool(REPLY_TOOL_NAME)
        .execute("t", { messageId: "m1", text, ...extra }, undefined, undefined, fakeContext());
    assert.equal(resultText(await reply("Ciao")), "Reply sent.");
    assert.equal(resultText(await reply("Ciao again")), ALREADY_ANSWERED);
    assert.equal(adapter.replies.length, 1);
    // A question is still allowed: it is what the reply tool is for here.
    const asked = await reply("Which one?", {
      question: { text: "Which one?", options: ["A", "B"] },
    });
    assert.match(resultText(asked), /^Reply sent/);
    assert.equal(adapter.replies.length, 2);
    // A new run starts clean: the outcome of the same message may be sent.
    pi.lifecycle("agent_start");
    assert.match(resultText(await reply("Done: the work ended")), /^Reply sent/);
    assert.equal(adapter.replies.length, 3);
  });

  it("passes a question to the adapter and tells the model when it was not shown", async () => {
    const pi = fakePi();
    const adapter = scriptedAdapter([delivery("d1", "m1")]);
    const replied = adapter.reply;
    adapter.reply = async (reply) => {
      await replied(reply);
      return { questionRefused: "another question waits for an answer" };
    };
    createChannelExtension({ config, adapter })(pi.api);
    pi.lifecycle("session_start");
    await flush();
    pi.notify(messageEvent("m1"));
    const question = { text: "Which environment?", options: ["Test", "Staging"] };
    const result = await pi
      .tool(REPLY_TOOL_NAME)
      .execute(
        "t5",
        { messageId: "m1", text: "Before I go on:", question },
        undefined,
        undefined,
        fakeContext(),
      );
    assert.equal(
      resultText(result),
      "Reply sent, but its question was not shown: another question waits for an answer.",
    );
    assert.deepEqual(adapter.replies[0]?.question, question);
  });

  it("rejects a question without a way to answer before doing anything", async () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    const result = await pi
      .tool(REPLY_TOOL_NAME)
      .execute(
        "t6",
        { messageId: "x", text: "y", question: { text: "Which?" } },
        undefined,
        undefined,
        fakeContext(),
      );
    assert.equal(
      resultText(result),
      "Reply rejected: a question needs options, allowText true, or both.",
    );
  });

  it("reports that replies are not configured when there is no adapter", async () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    pi.notify(messageEvent("m1"));
    await flush();
    const result = await pi
      .tool(REPLY_TOOL_NAME)
      .execute("t4", { messageId: "m1", text: "x" }, undefined, undefined, fakeContext());
    assert.equal(resultText(result), "Reply not sent: replies are not configured.");
  });
});

describe("adapter receive loop", () => {
  it("acknowledges a delivery only after the agent admitted it", async () => {
    const pi = fakePi();
    const adapter = scriptedAdapter([delivery("d1", "m1"), delivery("d2", "m2")]);
    createChannelExtension({ config, adapter })(pi.api);
    pi.lifecycle("session_start");
    await flush();
    await flush();
    assert.equal(pi.sent.length, 2);
    assert.deepEqual(adapter.acks, ["d1", "d2"]);
    pi.lifecycle("session_shutdown");
  });

  it("does not acknowledge a refused delivery, so the service delivers it again", async () => {
    const pi = fakePi();
    const other: Delivery = {
      deliveryId: "d2",
      event: {
        type: "message",
        conversationId: "c2",
        messageId: "m2",
        sender: "a",
        attribution: "agent",
        text: "t",
      },
    };
    const adapter = scriptedAdapter([delivery("d1", "m1"), other]);
    createChannelExtension({ config, adapter })(pi.api);
    pi.lifecycle("session_start");
    await flush();
    await flush();
    // c2 is refused while c1 is open: it is neither admitted nor acknowledged.
    assert.deepEqual(adapter.acks, ["d1"]);
    assert.equal(pi.sent.length, 1);
    pi.lifecycle("session_shutdown");
  });

  it("reports agent state for the open conversation", async () => {
    const pi = fakePi();
    const adapter = scriptedAdapter([delivery("d1", "m1")]);
    createChannelExtension({ config, adapter })(pi.api);
    pi.lifecycle("session_start");
    await flush();
    pi.lifecycle("agent_start");
    pi.lifecycle("agent_end");
    await flush();
    assert.deepEqual(
      adapter.statuses.map((item) => [item.conversationId, item.status]),
      [
        ["c1", "working"],
        ["c1", "free"],
      ],
    );
    pi.lifecycle("session_shutdown");
  });

  it("stops the loop on session shutdown", async () => {
    const pi = fakePi();
    let finished = false;
    const adapter: ChannelAdapter = {
      async *receive(signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        finished = true;
      },
      reply: async () => undefined,
    };
    createChannelExtension({ config, adapter })(pi.api);
    pi.lifecycle("session_start");
    pi.lifecycle("session_shutdown");
    await flush();
    assert.equal(finished, true);
  });
});

describe("the built-in ask tool", () => {
  it("is blocked, and the model is told to ask through the reply tool", () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    const result = pi.toolCall({ toolName: "ask", toolCallId: "t1", input: { question: "x" } });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /reply tool/);
  });

  it("leaves the other tools alone", () => {
    const pi = fakePi();
    createChannelExtension({ config })(pi.api);
    pi.lifecycle("session_start");
    assert.equal(pi.toolCall({ toolName: "bash", toolCallId: "t2", input: {} }), undefined);
  });
});
