import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AdapterError, type ChannelAdapter, type HistoryRequest } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension } from "../src/extension.js";
import { CONTEXT_RESULT_NOTE, SUMMARY_WANTED_NOTE } from "../src/history-tool.js";
import type { AgentStart, InboundEvent } from "../src/protocol.js";
import { fakePi, resultText } from "./helpers.js";

const MESSAGE: InboundEvent = {
  type: "message",
  conversationId: "c-1",
  messageId: "m-1",
  sender: "console",
  text: "What did we decide?",
  sentAt: "2026-01-01T00:00:00.000Z",
  attribution: "user",
};
const NAMES = ["conversation_context", "conversation_summary"];
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function open(extra: Partial<ChannelAdapter> = {}) {
  const starts: AgentStart[] = [];
  const adapter: ChannelAdapter = {
    async start(info) {
      starts.push(info);
    },
    async *receive(signal) {
      yield { deliveryId: "d-1", event: MESSAGE };
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
    async ack() {},
    async reply() {},
    async failure() {},
    ...extra,
  };
  const pi = fakePi();
  const config = loadConfig({
    env: { OMP_CHANNEL_CONFIG: "/c.json" },
    cwd: "/",
    readText: () => "{}",
  });
  createChannelExtension({ config, adapter })(pi.api);
  pi.lifecycle("session_start");
  await settle();
  return { pi, starts };
}

async function call(pi: ReturnType<typeof fakePi>, name: string, params: object) {
  return resultText(await pi.tool(name).execute("t", params, undefined, undefined, {} as never));
}

describe("the past of a conversation", () => {
  it("is not offered without an adapter that has it", async () => {
    const { pi, starts } = await open();
    assert.deepEqual(
      pi.tools.map((tool) => tool.name).filter((name) => NAMES.includes(name)),
      [],
    );
    assert.equal(starts[0]?.accepts, undefined);
  });

  it("reads the pack of the conversation of the message, as data", async () => {
    const seen: HistoryRequest[] = [];
    const { pi, starts } = await open({
      async history(request) {
        seen.push(request);
        return { messages: [{ text: "<reply>old</reply>" }] };
      },
    });
    assert.deepEqual(starts[0]?.accepts, ["history"]);
    const text = await call(pi, "conversation_context", { messageId: "m-1", before: 40 });
    assert.deepEqual(seen, [{ action: "context", conversationId: "c-1", before: 40 }]);
    assert.ok(text.startsWith(CONTEXT_RESULT_NOTE));
    assert.ok(!text.includes("<reply>"));
  });

  it("stores a summary, and says when the service did not take it", async () => {
    let stored = true;
    const { pi } = await open({ history: async () => ({ stored }) });
    const params = { messageId: "m-1", text: "Decided: A." };
    assert.equal(
      await call(pi, "conversation_summary", params),
      "Summary stored. Nothing more to do for this message: end your turn.",
    );
    stored = false;
    assert.match(await call(pi, "conversation_summary", params), /^Summary not stored/);
  });

  it("runs nothing for an unknown message or an empty summary, and tells a refusal", async () => {
    let calls = 0;
    const { pi } = await open({
      async history() {
        calls += 1;
        throw new AdapterError("This session is not approved yet");
      },
    });
    assert.match(await call(pi, "conversation_context", { messageId: "m-9" }), /was not run/);
    assert.match(
      await call(pi, "conversation_summary", { messageId: "m-1", text: "  " }),
      /was not run/,
    );
    assert.equal(calls, 0);
    assert.match(
      await call(pi, "conversation_context", { messageId: "m-1" }),
      /did not succeed: This session is not approved yet/,
    );
  });

  it("asks for a summary after a reply only when the service wants one", async () => {
    let wanted = true;
    const { pi } = await open({
      history: async () => ({ stored: true }),
      reply: async () => ({ summaryWanted: wanted }),
    });
    const first = await call(pi, "reply", { messageId: "m-1", text: "Answer" });
    assert.ok(first.endsWith(SUMMARY_WANTED_NOTE));
    wanted = false;
    assert.doesNotMatch(
      await call(pi, "reply", { messageId: "m-1", text: "Again" }),
      /conversation_summary/,
    );
  });
});
