import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import {
  CONTEXT_INTERVAL_MS,
  ContextReports,
  type ContextReading,
  readContext,
  START_TIMEOUT_MS,
  START_WAIT_MS,
} from "../src/context.js";
import { createChannelExtension } from "../src/extension.js";
import type { AgentStart, OutboundContext } from "../src/protocol.js";
import { fakeClock, fakeContext, fakePi, flush } from "./helpers.js";
import { VERSION } from "../src/version.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../schema/${name}`, import.meta.url), "utf8")) as object;
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateContext = ajv.compile(load("context.schema.json"));

const WINDOW = 100_000;

/** Context reports with a fake clock; `reading` is what Oh My Pi gives now. */
function reportsWith(options: { conversation?: string; refuse?: number } = {}) {
  const clock = fakeClock();
  const sent: OutboundContext[] = [];
  const logs: string[] = [];
  let refusals = options.refuse ?? 0;
  let reading: ContextReading | undefined = {
    contextTokens: WINDOW,
    usedTokens: 10_000,
  };
  const reports = new ContextReports({
    send: async (report) => {
      if (refusals > 0) {
        refusals -= 1;
        throw new Error("refused");
      }
      sent.push(report);
    },
    conversation: () => options.conversation,
    now: clock.now,
    timer: clock.timer,
    log: (line) => logs.push(line),
  });
  const observe = async (force = false) => {
    reports.observe(() => reading, { force });
    await flush();
  };
  const set = (value: ContextReading | undefined) => {
    reading = value;
  };
  return { reports, clock, sent, logs, observe, set };
}

describe("context reports", () => {
  it("send the first reading at once, with the window, the use and the model", async () => {
    const { sent, observe, set } = reportsWith({ conversation: "c1" });
    set({ contextTokens: WINDOW, usedTokens: 12_345, model: "local/scripted" });
    await observe();
    assert.deepEqual(sent, [
      {
        type: "context",
        conversationId: "c1",
        contextTokens: WINDOW,
        usedTokens: 12_345,
        estimate: true,
        model: "local/scripted",
        at: "2026-12-01T10:00:00.000Z",
      },
    ]);
    assert.equal(validateContext(sent[0]), true, JSON.stringify(validateContext.errors));
  });

  it("leave out the conversation when none is open, and the model when Oh My Pi names none", async () => {
    const { sent, observe } = reportsWith();
    await observe();
    assert.deepEqual(Object.keys(sent[0] ?? {}).sort(), [
      "at",
      "contextTokens",
      "estimate",
      "type",
      "usedTokens",
    ]);
    assert.equal(validateContext(sent[0]), true, JSON.stringify(validateContext.errors));
  });

  it("send nothing when Oh My Pi gives no numbers", async () => {
    const { sent, observe, set } = reportsWith();
    set(undefined);
    await observe();
    await observe(true);
    assert.deepEqual(sent, []);
  });

  it("send no change of 2% of the window or less, however long after", async () => {
    const { sent, clock, observe, set } = reportsWith();
    await observe();
    clock.advance(60_000);
    set({ contextTokens: WINDOW, usedTokens: 12_000 });
    await observe();
    clock.advance(60_000);
    assert.equal(sent.length, 1);
  });

  it("send a larger change at once when the last report is 15 seconds old", async () => {
    const { sent, clock, observe, set } = reportsWith();
    await observe();
    clock.advance(CONTEXT_INTERVAL_MS);
    set({ contextTokens: WINDOW, usedTokens: 12_001 });
    await observe();
    assert.deepEqual(
      sent.map((report) => report.usedTokens),
      [10_000, 12_001],
    );
  });

  it("hold a larger change that comes sooner, and send the reading of that moment 15 seconds after the last report", async () => {
    const { sent, clock, observe, set } = reportsWith();
    await observe();
    clock.advance(1_000);
    set({ contextTokens: WINDOW, usedTokens: 20_000 });
    await observe();
    clock.advance(1_000);
    set({ contextTokens: WINDOW, usedTokens: 25_000 });
    await observe();
    assert.equal(sent.length, 1, "nothing before 15 seconds");
    clock.advance(CONTEXT_INTERVAL_MS - 2_000);
    await flush();
    assert.deepEqual(
      sent.map((report) => report.usedTokens),
      [10_000, 25_000],
    );
    assert.equal(sent[1]?.at, "2026-12-01T10:00:15.000Z");
  });

  it("drop a held change that is gone when its time comes", async () => {
    const { sent, clock, observe, set } = reportsWith();
    await observe();
    clock.advance(1_000);
    set({ contextTokens: WINDOW, usedTokens: 20_000 });
    await observe();
    set({ contextTokens: WINDOW, usedTokens: 10_500 });
    clock.advance(CONTEXT_INTERVAL_MS);
    await flush();
    assert.equal(sent.length, 1);
  });

  it("send a new window or a new model at once", async () => {
    const { sent, clock, observe, set } = reportsWith();
    await observe();
    clock.advance(1_000);
    set({ contextTokens: 32_000, usedTokens: 10_000 });
    await observe();
    clock.advance(1_000);
    set({ contextTokens: 32_000, usedTokens: 10_000, model: "local/other" });
    await observe();
    assert.deepEqual(
      sent.map((report) => [report.contextTokens, report.model]),
      [
        [WINDOW, undefined],
        [32_000, undefined],
        [32_000, "local/other"],
      ],
    );
  });

  it("send at once when asked to (after a compaction), even without a change", async () => {
    const { sent, clock, observe } = reportsWith();
    await observe();
    clock.advance(1_000);
    await observe(true);
    assert.equal(sent.length, 2);
  });

  it("start again after a reset: the next reading is a first one", async () => {
    const { reports, sent, clock, observe } = reportsWith();
    await observe();
    clock.advance(1_000);
    reports.reset();
    await observe();
    assert.equal(sent.length, 2);
  });

  it("log a refused report once and keep sending", async () => {
    const { sent, logs, clock, observe, set } = reportsWith({ refuse: 2 });
    await observe();
    clock.advance(CONTEXT_INTERVAL_MS);
    set({ contextTokens: 50_000, usedTokens: 10_000 });
    await observe();
    clock.advance(CONTEXT_INTERVAL_MS);
    set({ contextTokens: 60_000, usedTokens: 10_000 });
    await observe();
    assert.equal(sent.length, 1);
    assert.deepEqual(logs, ["a context report was not accepted (Error)"]);
  });
});

describe("reading the context from Oh My Pi", () => {
  const usage = (tokens: number, contextWindow: number) => () => ({
    tokens,
    contextWindow,
    percent: (tokens / contextWindow) * 100,
  });

  it("takes the numbers and the model of the session", () => {
    const ctx = fakeContext({
      usage: usage(1234.4, 32_000),
      model: { provider: "local", id: "scripted", contextWindow: 32_000 },
    });
    assert.deepEqual(readContext(ctx), {
      contextTokens: 32_000,
      usedTokens: 1234,
      model: "local/scripted",
    });
  });

  it("gives nothing without numbers: no method, no answer, no window or a value that is not a count", () => {
    assert.equal(readContext(fakeContext()), undefined);
    assert.equal(readContext(fakeContext({ usage: () => undefined })), undefined);
    assert.equal(readContext(fakeContext({ usage: usage(10, 0) })), undefined);
    assert.equal(readContext(fakeContext({ usage: usage(Number.NaN, 1000) })), undefined);
    assert.equal(readContext(fakeContext({ usage: usage(-1, 1000) })), undefined);
    const throwing = fakeContext({
      usage: () => {
        throw new Error("no session");
      },
    });
    assert.equal(readContext(throwing), undefined);
    assert.equal(readContext(undefined), undefined);
  });

  it("cleans the model name: one line, at most 200 characters", () => {
    const ctx = fakeContext({
      usage: usage(1, 10),
      model: { provider: "p", id: `a\nb${"x".repeat(300)}` },
    });
    const model = readContext(ctx)?.model ?? "";
    assert.equal(model.includes("\n"), false);
    assert.equal([...model].length, 200);
  });
});

/** An adapter that takes context reports (unless `context` is false) and yields nothing. */
function contextAdapter(options: { context?: boolean; start?: boolean } = {}) {
  const reports: OutboundContext[] = [];
  const starts: AgentStart[] = [];
  const order: string[] = [];
  const adapter: ChannelAdapter = {
    async *receive(signal) {
      order.push("receive");
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
    reply: async () => undefined,
    ...(options.context === false
      ? {}
      : {
          context: async (report: OutboundContext) => {
            reports.push(report);
          },
        }),
    ...(options.start === true
      ? {
          start: async (info: AgentStart) => {
            order.push("start");
            starts.push(info);
          },
        }
      : {}),
  };
  return { adapter, reports, starts, order };
}

function startExtension(adapter: ChannelAdapter, settings = config) {
  const pi = fakePi();
  const clock = fakeClock();
  const logs: string[] = [];
  createChannelExtension({
    config: settings,
    adapter,
    log: (line) => logs.push(line),
    wait: async () => undefined,
    now: clock.now,
    timer: clock.timer,
  })(pi.api);
  return { pi, clock, logs };
}

describe("context reports in the extension", () => {
  let calls = 0;
  const ctx = (tokens = 5_000) =>
    fakeContext({
      usage: () => {
        calls += 1;
        return {
          tokens,
          contextWindow: 32_000,
          percent: (tokens / 32_000) * 100,
        };
      },
      model: { provider: "local", id: "scripted", contextWindow: 32_000 },
    });

  it("report at the start of the session, then at the ends of turns and runs", async () => {
    const { adapter, reports } = contextAdapter();
    const { pi, clock } = startExtension(adapter);
    pi.lifecycle("session_start", ctx(5_000));
    await flush();
    clock.advance(CONTEXT_INTERVAL_MS);
    pi.lifecycle("agent_start", ctx(5_000));
    pi.lifecycle("turn_end", ctx(9_000));
    await flush();
    clock.advance(CONTEXT_INTERVAL_MS);
    pi.lifecycle("agent_end", ctx(15_000));
    await flush();
    assert.deepEqual(
      reports.map((report) => report.usedTokens),
      [5_000, 9_000, 15_000],
    );
    assert.equal(reports[0]?.model, "local/scripted");
  });

  it("report after a compaction at once", async () => {
    const { adapter, reports } = contextAdapter();
    const { pi } = startExtension(adapter);
    pi.lifecycle("session_start", ctx(20_000));
    pi.lifecycle("session_compact", ctx(19_000), {
      compactionEntry: { summary: "s" },
    });
    await flush();
    assert.deepEqual(
      reports.map((report) => report.usedTokens),
      [20_000, 19_000],
    );
  });

  it("start over after a session switch", async () => {
    const { adapter, reports } = contextAdapter();
    const { pi } = startExtension(adapter);
    pi.lifecycle("session_start", ctx(20_000));
    pi.lifecycle("session_switch", ctx(20_000));
    await flush();
    assert.equal(reports.length, 2);
  });

  it("read nothing and send nothing to an adapter without the context method", async () => {
    calls = 0;
    const { adapter, reports } = contextAdapter({ context: false });
    const { pi, logs } = startExtension(adapter);
    pi.lifecycle("session_start", ctx());
    pi.lifecycle("turn_end", ctx());
    pi.lifecycle("session_compact", ctx(), { compactionEntry: {} });
    await flush();
    assert.equal(calls, 0);
    assert.deepEqual(reports, []);
    assert.deepEqual(logs, []);
  });

  it("send nothing with reports.context false", async () => {
    calls = 0;
    const { adapter, reports } = contextAdapter();
    const off = { ...config, reports: { ...config.reports, context: false } };
    const { pi } = startExtension(adapter, off);
    pi.lifecycle("session_start", ctx());
    pi.lifecycle("turn_end", ctx());
    await flush();
    assert.equal(calls, 0);
    assert.deepEqual(reports, []);
  });

  it("send nothing when the context of Oh My Pi has no numbers", async () => {
    const { adapter, reports } = contextAdapter();
    const { pi } = startExtension(adapter);
    pi.lifecycle("session_start", fakeContext());
    pi.lifecycle("turn_end", fakeContext({ usage: () => undefined }));
    await flush();
    assert.deepEqual(reports, []);
  });
});

describe("the start hook of an adapter", () => {
  it("is called at the start of the session with the window and the model, before receive", async () => {
    const { adapter, starts, order } = contextAdapter({
      start: true,
      context: false,
    });
    const { pi } = startExtension(adapter);
    await flush();
    assert.deepEqual(order, [], "receive waits for the start of the session");
    pi.lifecycle(
      "session_start",
      fakeContext({
        model: { provider: "local", id: "scripted", contextWindow: 32_000 },
      }),
    );
    await flush();
    await flush();
    assert.deepEqual(order, ["start", "receive"]);
    assert.deepEqual(starts, [
      {
        version: VERSION,
        contextTokens: 32_000,
        model: "local/scripted",
        at: "2026-12-01T10:00:00.000Z",
      },
    ]);
  });

  it("is called once, without numbers when Oh My Pi gives none", async () => {
    const { adapter, starts } = contextAdapter({ start: true });
    const { pi } = startExtension(adapter);
    pi.lifecycle("session_start", fakeContext());
    pi.lifecycle("session_start", fakeContext({ model: { id: "x", contextWindow: 10 } }));
    await flush();
    assert.deepEqual(starts, [{ version: VERSION, at: "2026-12-01T10:00:00.000Z" }]);
  });

  it("is called without numbers when the session does not start in time, and receive follows", async () => {
    const { adapter, starts, order } = contextAdapter({ start: true });
    const { clock } = startExtension(adapter);
    clock.advance(START_WAIT_MS);
    await flush();
    await flush();
    assert.deepEqual(starts, [{ version: VERSION, at: "2026-12-01T10:00:10.000Z" }]);
    assert.deepEqual(order, ["start", "receive"]);
  });

  it("does not hold receive when it fails", async () => {
    const { adapter, order } = contextAdapter();
    const failing: ChannelAdapter = {
      ...adapter,
      start: async () => {
        throw new Error("down");
      },
    };
    const { pi, logs } = startExtension(failing);
    pi.lifecycle("session_start", fakeContext());
    await flush();
    await flush();
    assert.deepEqual(order, ["receive"]);
    assert.deepEqual(logs, ["the adapter did not accept the start of the agent (Error)"]);
  });

  it("holds receive at most 5 seconds when it does not settle", async () => {
    const { adapter, order } = contextAdapter();
    const slow: ChannelAdapter = {
      ...adapter,
      start: () => new Promise<void>(() => undefined),
    };
    const { pi, clock, logs } = startExtension(slow);
    pi.lifecycle("session_start", fakeContext());
    await flush();
    assert.deepEqual(order, []);
    clock.advance(START_TIMEOUT_MS);
    await flush();
    await flush();
    assert.deepEqual(order, ["receive"]);
    assert.deepEqual(logs, ["the adapter did not accept the start of the agent (TimeoutError)"]);
  });

  it("is not needed: an adapter without it receives once the session starts", async () => {
    const { adapter, order } = contextAdapter();
    const { pi } = startExtension(adapter);
    assert.deepEqual(order, [], "receive waits for the start of the session (the role is known)");
    pi.lifecycle("session_start", fakeContext());
    await flush();
    assert.deepEqual(order, ["receive"]);
  });
});
