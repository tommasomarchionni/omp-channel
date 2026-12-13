import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { AdapterError, type ChannelAdapter, type UpdateReceipt } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension, UPDATE_TOOL_NAME } from "../src/extension.js";
import { createHttpAdapter } from "../src/http-adapter.js";
import { DEFAULT_LIMITS, type OutboundUpdate, UPDATE_MAX_LENGTH } from "../src/protocol.js";
import { fakeContext, fakePi, flush, resultText } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

const validateUpdate = new Ajv2020({ strict: true, allErrors: true }).compile(
  JSON.parse(
    readFileSync(new URL("../schema/update.schema.json", import.meta.url), "utf8"),
  ) as object,
);

/** An adapter with one message, m1. `update` is the hook under test. */
function adapterWith(update?: ChannelAdapter["update"]) {
  const updates: OutboundUpdate[] = [];
  const adapter: ChannelAdapter = {
    async *receive(signal) {
      yield {
        deliveryId: "d1",
        event: {
          type: "message",
          conversationId: "c1",
          messageId: "m1",
          sender: "ann",
          attribution: "user",
          text: "hello",
        },
      };
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
    reply: async () => undefined,
    ...(update === undefined
      ? {}
      : {
          update: async (report) => {
            updates.push(report);
            return update(report);
          },
        }),
  };
  return { adapter, updates };
}

async function setup(update?: ChannelAdapter["update"]) {
  const pi = fakePi();
  const made = adapterWith(update);
  createChannelExtension({ config, adapter: made.adapter })(pi.api);
  pi.lifecycle("session_start");
  await flush();
  const send = async (params: unknown) =>
    resultText(
      await pi.tool(UPDATE_TOOL_NAME).execute("u", params, undefined, undefined, fakeContext()),
    );
  return { pi, send, ...made };
}

describe("update tool", () => {
  it("is not offered when the adapter takes no updates", async () => {
    const { pi } = await setup();
    assert.throws(() => pi.tool(UPDATE_TOOL_NAME), /not registered/);
  });

  it("has a strict schema and a description that names the rules", async () => {
    const { pi } = await setup(async () => undefined);
    const tool = pi.tool(UPDATE_TOOL_NAME);
    const schema = tool.parameters as unknown as {
      required: string[];
      additionalProperties: boolean;
    };
    assert.deepEqual(schema.required, ["messageId", "text"]);
    assert.equal(schema.additionalProperties, false);
    for (const word of ["280", "Each one is shown", "bold", "inline code", "reply", "question"]) {
      assert.ok(tool.description.includes(word), `description names ${word}`);
    }
  });

  it("posts a cleaned update bound to the message and says it was shown", async () => {
    const { send, updates } = await setup(async () => undefined);
    const text = await send({
      messageId: "m1",
      text: "  The report is open,\nnow I prepare the mockup  ",
    });
    assert.equal(text, "Update shown.");
    const [update] = updates;
    assert.equal(update?.type, "update");
    assert.equal(update?.conversationId, "c1");
    assert.equal(update?.replyTo, "m1");
    assert.equal(update?.text, "The report is open, now I prepare the mockup");
    assert.ok(typeof update?.messageId === "string" && update.messageId.length > 0);
    assert.equal(validateUpdate(update), true, JSON.stringify(validateUpdate.errors));
  });

  it("cuts a long text and hides what looks like a secret", async () => {
    const { send, updates } = await setup(async () => undefined);
    await send({ messageId: "m1", text: `${"a".repeat(400)}` });
    assert.equal(Array.from(updates[0]?.text ?? "").length, UPDATE_MAX_LENGTH);
    await send({
      messageId: "m1",
      text: "I use the key sk-abcdefghijklmnopqrstuvwxyz0123456789 now",
    });
    assert.ok(!(updates[1]?.text ?? "").includes("abcdefghijklmnop"));
  });

  it("rejects bad arguments and unknown messages before calling the service", async () => {
    const { send, updates } = await setup(async () => undefined);
    assert.match(await send({ messageId: "m1", text: "   " }), /^Update rejected: /);
    assert.match(await send({ messageId: "m1" }), /^Update rejected: /);
    assert.equal(
      await send({ messageId: "nope", text: "x" }),
      "Update not sent: unknown messageId.",
    );
    assert.equal(updates.length, 0);
  });

  it("tells the model the reason in words when the service refuses it, and not to retry", async () => {
    const reasons: Record<string, RegExp> = {
      agent_update_too_soon:
        /^Update not shown: one came less than 30 seconds ago\. Do not send it again/,
      agent_update_too_many: /^Update not shown: this message already has 6 updates\./,
      agent_update_duplicate: /^Update not shown: it is the same text as the last update\./,
      agent_update_closed: /^Update not shown: the answer to this message is already final\./,
    };
    for (const [code, pattern] of Object.entries(reasons)) {
      const { send } = await setup(async (): Promise<UpdateReceipt> => ({ refused: code }));
      const text = await send({ messageId: "m1", text: "Working" });
      assert.match(text, pattern, code);
      assert.match(text, /put what matters in your reply/, code);
      assert.ok(!text.includes("agent_update"), "no code in the words");
    }
  });

  it("passes an unknown refusal reason on, cleaned", async () => {
    const { send } = await setup(async () => ({ refused: "the workspace is paused\nuntil noon" }));
    assert.match(
      await send({ messageId: "m1", text: "x" }),
      /^Update not shown: the workspace is paused until noon\./,
    );
  });

  it("says in words, without an error, that a service does not take updates", async () => {
    const { pi, send } = await setup(async () => ({ unsupported: true }));
    const text = await send({ messageId: "m1", text: "Working" });
    assert.equal(
      text,
      "This service does not take updates yet: nothing was shown. Put what matters in your reply.",
    );
    const result = await pi
      .tool(UPDATE_TOOL_NAME)
      .execute("u2", { messageId: "m1", text: "again" }, undefined, undefined, fakeContext());
    assert.equal((result as { isError?: boolean }).isError, undefined);
  });

  it("reports a failed request without the key or the text", async () => {
    const { send } = await setup(async () => {
      throw new AdapterError("the service answered with HTTP 500");
    });
    assert.equal(
      await send({ messageId: "m1", text: "Working" }),
      "Update not shown: the service answered with HTTP 500. Do not send it again; put what matters in your reply.",
    );
  });

  it("is closed once the message has its reply", async () => {
    const { pi, send, updates } = await setup(async () => undefined);
    await pi
      .tool("reply")
      .execute("r", { messageId: "m1", text: "Done" }, undefined, undefined, fakeContext());
    assert.equal(
      await send({ messageId: "m1", text: "Late" }),
      "Update not shown: the answer to this message is already final. Do not send it again; put what matters in your reply.",
    );
    assert.equal(updates.length, 0);
  });
});

describe("update over HTTP", () => {
  function http(paths: Record<string, string>, respond: (body: unknown) => Response) {
    const calls: { url: string; body: unknown }[] = [];
    const base = loadConfig({
      env: { OMP_CHANNEL_KEY: "k" },
      cwd: "/",
      readText: (path) =>
        path === "/.omp/omp-channel.json"
          ? JSON.stringify({ service: { url: "https://chat.example.com/api", paths } })
          : undefined,
    });
    if (base.service === undefined) {
      throw new Error("service expected");
    }
    const adapter = createHttpAdapter({
      service: base.service,
      poll: { intervalMs: 100, maxBackoffMs: 1000, batchSize: 5 },
      limits: DEFAULT_LIMITS,
      log: () => undefined,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        calls.push({ url: String(input), body });
        return respond(body);
      }) as typeof fetch,
    });
    return { adapter, calls };
  }
  const report: OutboundUpdate = {
    type: "update",
    conversationId: "c1",
    messageId: "u-1",
    replyTo: "m1",
    text: "Working",
    at: "2026-12-07T10:00:00.000Z",
  };

  it("has no update hook without service.paths.updates", () => {
    const { adapter } = http({}, () => new Response("{}"));
    assert.equal(adapter.update, undefined);
  });

  it("posts the update and reads the reason of a refusal from the body", async () => {
    const { adapter, calls } = http({ updates: "/updates" }, (body) =>
      (body as OutboundUpdate).text === "Working"
        ? new Response(JSON.stringify({ refused: "agent_update_too_soon" }), {
            headers: { "content-type": "application/json" },
          })
        : new Response("{}"),
    );
    assert.deepEqual(await adapter.update?.(report), { refused: "agent_update_too_soon" });
    assert.equal(calls[0]?.url, "https://chat.example.com/api/updates");
    assert.deepEqual(calls[0]?.body, report);
    assert.equal(await adapter.update?.({ ...report, text: "Other" }), undefined);
  });

  it("reads unsupported from a 501", async () => {
    const { adapter } = http({ updates: "/updates" }, () => new Response("", { status: 501 }));
    assert.deepEqual(await adapter.update?.(report), { unsupported: true });
  });
});
