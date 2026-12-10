import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension, REPLY_TOOL_NAME } from "../src/extension.js";
import { fakeContext, fakePi, flush, resultText } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

/** An error as an adapter module that bundles its own copy of the class would throw it. */
function refusal(message: string, extra: Record<string, unknown>): Error {
  return Object.assign(new Error(message), extra);
}

async function replyWith(error: unknown): Promise<string> {
  const adapter: ChannelAdapter = {
    receive: async function* () {},
    reply: async () => {
      throw error;
    },
  };
  const pi = fakePi();
  createChannelExtension({ config, adapter, log: () => {} })(pi.api);
  pi.lifecycle("session_start");
  pi.notify({
    type: "mcp_notification",
    server: "omp-channel",
    method: "notifications/omp/channel",
    params: {
      type: "message",
      conversationId: "c1",
      messageId: "m1",
      sender: "ann",
      attribution: "agent",
      text: "Hi",
    },
  });
  await flush();
  return resultText(
    await pi
      .tool(REPLY_TOOL_NAME)
      .execute(
        "t1",
        { messageId: "m1", text: "Here" },
        undefined,
        undefined,
        fakeContext({ cwd: "/" }),
      ),
  );
}

describe("adapter refusals", () => {
  it("shows the message of an error named AdapterError from another copy of the class", async () => {
    const text = await replyWith(refusal("the file is over 10 MB", { name: "AdapterError" }));
    assert.match(text, /the file is over 10 MB/);
  });

  it("shows the message of an error with a refusal code", async () => {
    const text = await replyWith(refusal("the file is over 10 MB", { code: "too_large" }));
    assert.match(text, /the file is over 10 MB/);
  });

  it("keeps the generic failure for an unexpected error, with no message or stack", async () => {
    const text = await replyWith(
      refusal("connect to http://svc.internal/?key=sk-secret failed", {}),
    );
    assert.match(text, /the request failed \(Error\)/);
    assert.doesNotMatch(text, /sk-secret|svc\.internal| at /);
  });

  it("does not trust the message of a system error with an errno code", async () => {
    const text = await replyWith(
      refusal("connect ECONNREFUSED http://svc.internal/?key=sk-secret", { code: "ECONNREFUSED" }),
    );
    assert.match(text, /the request failed \(Error\)/);
    assert.doesNotMatch(text, /sk-secret|svc\.internal/);
  });
});
