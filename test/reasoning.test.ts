import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension, REPLY_TOOL_NAME } from "../src/extension.js";
import { createHttpAdapter } from "../src/http-adapter.js";
import type { OutboundReasoning } from "../src/protocol.js";
import {
  MAX_REASONING_BYTES,
  MAX_REASONING_PER_REPORT,
  ReasoningReports,
} from "../src/reasoning.js";
import { cleanReasoning } from "../src/redact.js";
import { fakeContext, fakePi, flush } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

const validate = new Ajv2020({ strict: true, allErrors: true }).compile(
  JSON.parse(
    readFileSync(new URL("../schema/reasoning.schema.json", import.meta.url), "utf8"),
  ) as object,
);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A reasoning that reports into a list. `open` says which messages are still waiting for a reply. */
function reports(options: { open?: string[]; send?: () => Promise<void> } = {}) {
  const sent: OutboundReasoning[] = [];
  const logs: string[] = [];
  const open = new Set(options.open ?? ["m1"]);
  const reasoning = new ReasoningReports({
    send: async (report) => {
      await options.send?.();
      sent.push(report);
    },
    conversationOfOpen: (id) => (open.has(id) ? "c1" : undefined),
    log: (line) => logs.push(line),
    intervalMs: 5,
  });
  const taken = (id = "m1") =>
    reasoning.heard({
      role: "user",
      content: [{ type: "text", text: `<channel-message messageId="${id}">hi</channel-message>` }],
    });
  const block = (index: number, ...deltas: string[]) => {
    reasoning.update({ type: "thinking_start", contentIndex: index });
    for (const delta of deltas) {
      reasoning.update({ type: "thinking_delta", contentIndex: index, delta });
    }
  };
  /** More text of a block that has begun. */
  const more = (index: number, ...deltas: string[]) => {
    for (const delta of deltas) {
      reasoning.update({ type: "thinking_delta", contentIndex: index, delta });
    }
  };
  const end = (index: number) => reasoning.update({ type: "thinking_end", contentIndex: index });
  const said = (id = "m1") =>
    sent
      .filter((report) => report.replyTo === id)
      .map((report) => report.text)
      .join("");
  return { reasoning, sent, logs, open, taken, block, more, end, said };
}

describe("reasoning reports", () => {
  it("send the thinking of a message in order, and the last piece is final", async () => {
    const { reasoning, sent, taken, block, more, end, said } = reports();
    taken();
    block(0, "First I ", "read the log.\n", "Then ");
    await sleep(30);
    more(0, "I fix it.");
    end(0);
    await reasoning.finish("m1");
    assert.equal(said(), "First I read the log.\nThen I fix it.");
    assert.deepEqual(
      sent.map((report) => report.seq),
      sent.map((_report, at) => at),
    );
    assert.deepEqual(
      sent.map((report) => report.final),
      sent.map((_report, at) => at === sent.length - 1),
    );
    for (const report of sent) {
      assert.equal(validate(report), true, JSON.stringify(validate.errors));
      assert.equal(report.conversationId, "c1");
    }
    assert.equal(new Set(sent.map((report) => report.messageId)).size, sent.length);
  });

  it("cut only at a space or a line break, so a piece never ends inside a word", async () => {
    const { reasoning, sent, taken, block, more } = reports();
    taken();
    block(0, "hello wor");
    await sleep(30);
    assert.deepEqual(
      sent.map((report) => report.text),
      ["hello "],
    );
    more(0, "ld again ");
    await sleep(30);
    await reasoning.finish("m1");
    assert.equal(sent.map((report) => report.text).join(""), "hello world again ");
  });

  it("put a blank line between two blocks, and nothing before the first", async () => {
    const { reasoning, taken, block, end, said } = reports();
    taken();
    block(0, "one");
    end(0);
    block(1, "two");
    end(1);
    await reasoning.finish("m1");
    assert.equal(said(), "one\n\ntwo");
  });

  it("ignore a delta after the end of its block, and one for a block that never started", async () => {
    const { reasoning, taken, block, end, said } = reports();
    taken();
    block(0, "kept");
    end(0);
    reasoning.update({ type: "thinking_delta", contentIndex: 0, delta: " late" });
    reasoning.update({ type: "thinking_delta", contentIndex: 7, delta: " stray" });
    reasoning.update({ type: "text_delta", contentIndex: 0, delta: " answer" });
    reasoning.update(null);
    await reasoning.finish("m1");
    assert.equal(said(), "kept");
  });

  it("never let a secret out, even when its name and its value come in different pieces", async () => {
    const { reasoning, sent, taken, block, more } = reports();
    taken();
    block(0, "The config has password: ");
    await sleep(30);
    more(0, "hunter2-very-secret and the rest ");
    await sleep(30);
    more(0, "Authorization: Bearer ");
    await sleep(30);
    more(0, "abcdef.ghijkl.mnopqr done ");
    await reasoning.finish("m1");
    const all = sent.map((report) => report.text).join("");
    assert.doesNotMatch(all, /hunter2|abcdef/);
    assert.match(all, /password: \[hidden\] and the rest /);
  });

  it("hide a private key that is not closed yet, in whatever pieces it comes", async () => {
    const { reasoning, sent, taken, block, more } = reports();
    taken();
    block(0, "Found a key -----BEGIN RSA PRIVATE KEY----- MIIE");
    await sleep(30);
    more(0, "vgIBADANBgkqhkiG9w0B\nmore of the body ");
    await sleep(30);
    more(0, "-----END RSA PRIVATE KEY----- and moving on ");
    await reasoning.finish("m1");
    const all = sent.map((report) => report.text).join("");
    assert.doesNotMatch(all, /MIIE|vgIBAD|more of the body/);
    assert.match(all, /^Found a key \[hidden\] and moving on /);
  });

  it("hide the home folder and the control characters, and keep the line breaks", () => {
    assert.equal(
      cleanReasoning("In /Users/ann/work\u0007 the\nfile\tx"),
      "In ~/work  the\nfile\tx",
    );
  });

  it("keep a report to the limit, and hide a run with no break instead of cutting it", async () => {
    const { reasoning, sent, taken, block } = reports();
    taken();
    const words = "word ".repeat(2000);
    block(0, words, "x".repeat(MAX_REASONING_PER_REPORT + 10), " tail ");
    await sleep(60);
    await reasoning.finish("m1");
    for (const report of sent) {
      assert.ok([...report.text].length <= MAX_REASONING_PER_REPORT, `${report.seq}`);
    }
    const all = sent.map((report) => report.text).join("");
    assert.doesNotMatch(all, /xxxxx/);
    assert.match(all, /\[hidden\]/);
    assert.ok(all.endsWith(" tail "));
  });

  it("keep the start of a reasoning over 64 KiB, say so, and take nothing more", async () => {
    const { reasoning, sent, taken, block, more, said } = reports();
    taken();
    const line = `${"abcdefgh ".repeat(11)}\n`;
    block(0);
    for (let size = 0; size < MAX_REASONING_BYTES + 5000; size += line.length) {
      more(0, line);
    }
    await sleep(20);
    more(0, "after the limit");
    await reasoning.finish("m1");
    const total = Buffer.byteLength(said());
    assert.ok(total <= MAX_REASONING_BYTES, `${total}`);
    assert.ok(total > MAX_REASONING_BYTES - line.length - 8);
    assert.doesNotMatch(said(), /after the limit/);
    assert.equal(sent.at(-1)?.truncated, true);
    assert.equal(validate(sent.at(-1)), true);
  });

  it("go to the newest open message, and never say anything for a prompt typed at the terminal", async () => {
    const { reasoning, sent, open, taken, block, end } = reports({ open: ["m1", "m2"] });
    taken("m1");
    taken("m2");
    block(0, "for two ");
    end(0);
    open.delete("m2");
    block(1, "for one ");
    end(1);
    reasoning.heard({ role: "user", content: [{ type: "text", text: "typed by hand" }] });
    block(2, "private ");
    await reasoning.finish("m1");
    await reasoning.finish("m2");
    assert.deepEqual(
      sent.map((report) => [report.replyTo, report.text, report.final]),
      [
        ["m1", "for one ", true],
        ["m2", "for two ", true],
      ],
    );
  });

  it("say nothing about a message that never thought, and nothing after its last piece", async () => {
    const { reasoning, sent, taken, block, end } = reports();
    taken();
    await reasoning.finish("m1");
    assert.equal(sent.length, 0);
    taken();
    block(0, "late");
    end(0);
    await sleep(20);
    assert.equal(sent.length, 0);
  });

  it("log a refusal once and go on, and never wait longer than a short time for the service", async () => {
    let calls = 0;
    const { reasoning, logs, taken, block } = reports({
      send: async () => {
        calls += 1;
        throw Object.assign(new Error("secret body"), { name: "AdapterError" });
      },
    });
    taken();
    block(0, "a ");
    await sleep(20);
    block(0, "b ");
    await reasoning.finish("m1");
    assert.ok(calls >= 2);
    assert.deepEqual(logs, ["reasoning was not reported (AdapterError)"]);
  });
});

/** An adapter that yields one message and records the reports and replies, in order. */
function adapterWith(options: { hook?: boolean } = {}) {
  const reasonings: OutboundReasoning[] = [];
  const calls: string[] = [];
  const adapter: ChannelAdapter = {
    async *receive(signal) {
      yield {
        deliveryId: "d-m1",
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
    reply: async (reply) => {
      calls.push(`reply ${reply.replyTo}`);
    },
    failure: async (failure) => {
      calls.push(`failure ${failure.replyTo}`);
    },
    ...(options.hook === false
      ? {}
      : {
          reasoning: async (report: OutboundReasoning) => {
            reasonings.push(report);
            calls.push(`reasoning ${report.replyTo} ${report.seq}${report.final ? " final" : ""}`);
          },
        }),
  };
  return { adapter, reasonings, calls };
}

async function start(adapter: ChannelAdapter, settings = config) {
  const pi = fakePi();
  createChannelExtension({
    config: settings,
    adapter,
    log: () => undefined,
    wait: async () => undefined,
  })(pi.api);
  pi.lifecycle("session_start");
  await flush();
  await flush();
  const take = () =>
    pi.lifecycle("message_start", fakeContext(), {
      message: { role: "user", content: [{ type: "text", text: pi.sent[0]?.content }] },
    });
  const think = (event: object) =>
    pi.lifecycle("message_update", fakeContext(), { assistantMessageEvent: event });
  const answer = () =>
    pi
      .tool(REPLY_TOOL_NAME)
      .execute(
        "reply-call",
        { messageId: "m1", text: "done" },
        undefined,
        undefined,
        fakeContext(),
      );
  return { pi, take, think, answer };
}

describe("reasoning in the extension", () => {
  it("reaches the service before the reply that follows it, with its last piece final", async () => {
    const { adapter, calls } = adapterWith();
    const { take, think, answer } = await start(adapter);
    take();
    think({ type: "thinking_start", contentIndex: 0 });
    think({ type: "thinking_delta", contentIndex: 0, delta: "Reading the file. " });
    await answer();
    assert.deepEqual(calls, ["reasoning m1 0 final", "reply m1"]);
  });

  it("reaches the service before the failure report of a turn that ended in an error", async () => {
    const { adapter, calls } = adapterWith();
    const { pi, take, think } = await start(adapter);
    take();
    think({ type: "thinking_start", contentIndex: 0 });
    think({ type: "thinking_delta", contentIndex: 0, delta: "Trying. " });
    pi.lifecycle("agent_end", fakeContext(), {
      messages: [
        { role: "user", content: [{ type: "text", text: pi.sent[0]?.content }] },
        { role: "assistant", stopReason: "error", content: [], errorMessage: "boom" },
      ],
    });
    for (let i = 0; i < 5; i += 1) await flush();
    assert.deepEqual(calls.slice(0, 2), ["reasoning m1 0 final", "failure m1"]);
  });

  it("are off when the configuration says so, and without the hook", async () => {
    const off = { ...config, reports: { ...config.reports, reasoning: false } };
    const configured = await start(adapterWith().adapter, off);
    assert.equal(configured.pi.listensTo("message_update"), false);
    const without = await start(adapterWith({ hook: false }).adapter);
    assert.equal(without.pi.listensTo("message_update"), false);
    const on = await start(adapterWith().adapter);
    assert.equal(on.pi.listensTo("message_update"), true);
  });

  it("are on by default, and the setting is read from the file", () => {
    assert.equal(config.reports.reasoning, true);
    const file = loadConfig({
      env: {},
      cwd: "/",
      readText: () => '{"reports":{"reasoning":false}}',
    });
    assert.deepEqual(file.reports, {
      activity: true,
      reasoning: false,
      drafts: true,
      context: true,
      jobs: true,
    });
  });
});

describe("reasoning over HTTP", () => {
  const poll = { intervalMs: 100, maxBackoffMs: 1000, batchSize: 1 };
  const paths = {
    messages: "/messages",
    ack: "/messages/ack",
    replies: "/replies",
    status: "/status",
    failures: "/failures",
  };
  const adapterFor = (extra: { reasoning?: string }, calls: string[]) =>
    createHttpAdapter({
      service: {
        url: new URL("https://chat.example.com/api"),
        key: "k",
        requestTimeoutMs: 1000,
        paths: { ...paths, ...extra },
      },
      poll,
      limits: config.limits,
      log: () => undefined,
      fetch: (async (url: URL, init: RequestInit) => {
        calls.push(`${init.method} ${url.pathname} ${String(init.body)}`);
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
  const report: OutboundReasoning = {
    type: "reasoning",
    conversationId: "c1",
    messageId: "r1",
    replyTo: "m1",
    seq: 0,
    text: "hmm",
    final: false,
    at: "2026-01-01T00:00:00.000Z",
  };

  it("posts to its own path, only when that path is configured", async () => {
    const calls: string[] = [];
    const adapter = adapterFor({ reasoning: "/reasoning" }, calls);
    await adapter.reasoning?.(report);
    assert.deepEqual(calls, [`POST /api/reasoning ${JSON.stringify(report)}`]);
    assert.equal(adapterFor({}, []).reasoning, undefined);
  });

  it("is a path with no default in the configuration", () => {
    const configured = loadConfig({
      env: { KEY: "k" },
      cwd: "/",
      readText: () =>
        '{"service":{"url":"https://chat.example.com","keyEnv":"KEY","paths":{"reasoning":"/r"}}}',
    });
    assert.equal(configured.service?.paths.reasoning, "/r");
    const plain = loadConfig({
      env: { KEY: "k" },
      cwd: "/",
      readText: () => '{"service":{"url":"https://chat.example.com","keyEnv":"KEY"}}',
    });
    assert.equal(plain.service?.paths.reasoning, undefined);
  });
});
