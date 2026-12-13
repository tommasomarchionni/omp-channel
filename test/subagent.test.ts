import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension, REPLY_TOOL_NAME } from "../src/extension.js";
import type { AgentStart, OutboundStatus } from "../src/protocol.js";
import { fakeClock, fakeContext, fakePi, flush } from "./helpers.js";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

/** The context of a subagent session: Oh My Pi loads this extension in it too (`agent.kind`). */
const subagentContext = (): ExtensionContext =>
  ({
    ...fakeContext({
      usage: () => ({ tokens: 5_000, contextWindow: 32_000, percent: 15.6 }),
      model: { provider: "example-service", id: "model-a", contextWindow: 32_000 },
    }),
    agent: { kind: "sub", id: "0-Explore", name: "explore", depth: 0, parentId: "Main" },
  }) as unknown as ExtensionContext;

const messageEvent = {
  type: "mcp_notification" as const,
  server: "omp-channel",
  method: "notifications/omp/channel",
  params: {
    type: "message",
    conversationId: "c1",
    messageId: "m1",
    sender: "ann",
    attribution: "agent",
    text: "a message of the person",
  },
};

/** An adapter that records every call the extension makes to it. */
function recordingAdapter() {
  const calls: string[] = [];
  const statuses: OutboundStatus[] = [];
  const starts: AgentStart[] = [];
  const adapter: ChannelAdapter = {
    async start(info: AgentStart) {
      calls.push("start");
      starts.push(info);
    },
    async *receive(signal: AbortSignal) {
      calls.push("receive");
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
    reply: async () => undefined,
    status: async (status: OutboundStatus) => {
      calls.push("status");
      statuses.push(status);
    },
    context: async () => {
      calls.push("context");
    },
  };
  return { adapter, calls, statuses, starts };
}

function startExtension(adapter: ChannelAdapter) {
  const pi = fakePi();
  const clock = fakeClock();
  const logs: string[] = [];
  createChannelExtension({
    config,
    adapter,
    log: (line) => logs.push(line),
    wait: async () => undefined,
    now: clock.now,
    timer: clock.timer,
  })(pi.api);
  return { pi, logs };
}

describe("a subagent session is not the channel", () => {
  it("a subagent session does not call start, does not open receive, does not register the channel tools and does not send free", async () => {
    const { adapter, calls, statuses } = recordingAdapter();
    const { pi } = startExtension(adapter);

    pi.lifecycle("session_start", subagentContext());
    pi.lifecycle("agent_start", subagentContext());
    pi.lifecycle("agent_end", subagentContext(), { messages: [], willContinue: false });
    await flush();

    assert.deepEqual(calls, [], "start, receive and status are not called in a subagent session");
    assert.deepEqual(statuses, [], "a subagent session sends no working or free status");
    assert.equal(
      pi.tools.some((tool) => tool.name === REPLY_TOOL_NAME),
      false,
      "the reply tool is not registered in a subagent session",
    );
  });

  it("a subagent session does not take a message of the console from the MCP channel", async () => {
    const { adapter, calls } = recordingAdapter();
    const { pi } = startExtension(adapter);

    pi.lifecycle("session_start", subagentContext());
    pi.notify(messageEvent, subagentContext());
    await flush();

    assert.deepEqual(pi.sent, [], "no prompt reaches the subagent from the console");
    assert.deepEqual(calls, [], "a subagent session calls no adapter method");
  });

  it("the ask tool stays blocked in a subagent session without sending it to a reply tool it does not have", () => {
    const { adapter } = recordingAdapter();
    const { pi } = startExtension(adapter);
    const ask = { toolName: "ask", toolCallId: "t1", input: { question: "x" } };

    const inSubagent = pi.toolCall(ask, subagentContext()) as { block?: boolean; reason?: string };
    const inMain = pi.toolCall(ask) as { block?: boolean; reason?: string };

    assert.equal(inSubagent.block, true, "ask would wait for a person who cannot answer");
    assert.doesNotMatch(inSubagent.reason ?? "", /reply/i, "a subagent has no reply tool");
    assert.equal(inMain.block, true);
    assert.match(inMain.reason ?? "", /reply tool/, "the main session is still sent to reply");
  });

  it("the main session still calls start, opens receive and registers the reply tool", async () => {
    const { adapter, calls, starts } = recordingAdapter();
    const { pi } = startExtension(adapter);

    pi.lifecycle("session_start", fakeContext());
    await flush();

    assert.deepEqual(calls, ["start", "receive"]);
    assert.equal(starts.length, 1);
    assert.equal(
      pi.tools.some((tool) => tool.name === REPLY_TOOL_NAME),
      true,
    );
  });
});
