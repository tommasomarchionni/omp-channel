import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { MAX_WAITING_REPORTS } from "../src/activity.js";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension, REPLY_TOOL_NAME } from "../src/extension.js";
import { createHttpAdapter } from "../src/http-adapter.js";
import type { OutboundActivity, OutboundReasoning } from "../src/protocol.js";
import {
  MAX_REASONING_BYTES,
  MAX_REASONING_PER_REPORT,
  REASONING_INTERVAL_MS,
  ReasoningReports,
} from "../src/reasoning.js";
import { Timeline } from "../src/timeline.js";
import { fakeContext, fakePi, flush } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../schema/${name}`, import.meta.url), "utf8")) as object;
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateActivity = ajv.compile(load("activity.schema.json"));
const validateReasoning = ajv.compile(load("reasoning.schema.json"));

type Report =
  | { readonly kind: "activity"; readonly report: OutboundActivity }
  | { readonly kind: "reasoning"; readonly report: OutboundReasoning };

/**
 * An adapter that yields the given messages and records every activity and reasoning report in
 * the order it reaches the adapter. `gate` holds the reports of one kind until it settles.
 */
function adapterWith(
  options: {
    messages?: string[];
    activity?: boolean;
    reasoning?: boolean;
    gate?: { kind: Report["kind"]; until: Promise<void> };
  } = {},
) {
  const reports: Report[] = [];
  const calls: string[] = [];
  const hold = async (kind: Report["kind"]) => {
    if (options.gate?.kind === kind) {
      await options.gate.until;
    }
  };
  const adapter: ChannelAdapter = {
    async *receive(signal) {
      for (const messageId of options.messages ?? ["m1"]) {
        yield {
          deliveryId: `d-${messageId}`,
          event: {
            type: "message",
            conversationId: "c1",
            messageId,
            sender: "ann",
            attribution: "user",
            text: "hello",
          },
        };
      }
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
    ...(options.activity === false
      ? {}
      : {
          activity: async (report: OutboundActivity) => {
            await hold("activity");
            reports.push({ kind: "activity", report });
            calls.push(`activity ${report.replyTo} ${report.order}`);
          },
        }),
    ...(options.reasoning === false
      ? {}
      : {
          reasoning: async (report: OutboundReasoning) => {
            await hold("reasoning");
            reports.push({ kind: "reasoning", report });
            calls.push(`reasoning ${report.replyTo} ${report.order}`);
          },
        }),
  };
  return { adapter, reports, calls };
}

/**
 * Starts the extension on a fake Oh My Pi. The timers are mocked: pacing moves only with `tick`,
 * never with real time.
 */
async function start(t: TestContext, adapter: ChannelAdapter, settings = config) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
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
  const settle = async () => {
    for (let i = 0; i < 10; i += 1) await flush();
  };
  /** The agent takes the prompt the extension sent for a message, as Oh My Pi announces it. */
  const take = (index = 0) =>
    pi.lifecycle("message_start", fakeContext(), {
      message: { role: "user", content: [{ type: "text", text: pi.sent[index]?.content }] },
    });
  const begin = (toolCallId: string, toolName = "read") =>
    pi.lifecycle("tool_execution_start", fakeContext(), { toolCallId, toolName, args: {} });
  const end = (toolCallId: string, isError = false, toolName = "read") =>
    pi.lifecycle("tool_execution_end", fakeContext(), {
      toolCallId,
      toolName,
      result: { content: [] },
      isError,
    });
  const update = (event: object) =>
    pi.lifecycle("message_update", fakeContext(), { assistantMessageEvent: event });
  /** A block of thinking at `index` starts and takes these deltas; it stays open. */
  const think = (index: number, ...deltas: string[]) => {
    update({ type: "thinking_start", contentIndex: index });
    more(index, ...deltas);
  };
  const more = (index: number, ...deltas: string[]) => {
    for (const delta of deltas) {
      update({ type: "thinking_delta", contentIndex: index, delta });
    }
  };
  const stop = (index: number) => update({ type: "thinking_end", contentIndex: index });
  const answer = (messageId = "m1") =>
    pi
      .tool(REPLY_TOOL_NAME)
      .execute("reply-call", { messageId, text: "done" }, undefined, undefined, fakeContext());
  /** Moves the mocked clock and lets the reports that became due leave. */
  const tick = async (ms = REASONING_INTERVAL_MS) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  return { pi, settle, take, begin, end, update, think, more, stop, answer, tick };
}

/**
 * The timeline of a message as a service would draw it: one item per tool use (by activityId) and
 * one per block of thinking (by block), sorted by `order`.
 */
function timelineOf(reports: readonly Report[], replyTo = "m1") {
  const items = new Map<string, { order: number; line: string }>();
  for (const entry of reports) {
    if (entry.report.replyTo !== replyTo) {
      continue;
    }
    if (entry.kind === "activity") {
      const { activityId, order, state, text } = entry.report;
      assert.equal(typeof order, "number");
      const key = `step ${activityId}`;
      const item = items.get(key);
      if (item === undefined) {
        items.set(key, { order: order as number, line: `${text} ${state}` });
      } else {
        assert.equal(item.order, order, "an update keeps the order of its step");
        item.line = `${text} ${state}`;
      }
    } else {
      const { block, order, text } = entry.report;
      assert.equal(typeof block, "number");
      assert.equal(typeof order, "number");
      const key = `thinking ${block}`;
      const item = items.get(key);
      if (item === undefined) {
        items.set(key, { order: order as number, line: `thinking: ${text.trim()}` });
      } else {
        assert.equal(item.order, order, "every piece of a block has the order of its start");
        item.line = `${item.line}${text}`.trimEnd();
      }
    }
  }
  const sorted = [...items.values()].sort((a, b) => a.order - b.order);
  const orders = sorted.map((item) => item.order);
  assert.equal(new Set(orders).size, orders.length, "no two items share an order");
  return sorted.map((item) => item.line);
}

/**
 * The reports of a message in the order they reached the adapter: the activity reports first,
 * then the reasoning reports. The two kinds leave on queues of their own, so only the order within
 * a kind is fixed.
 */
function ordersOf(reports: readonly Report[], replyTo = "m1") {
  const mine = reports.filter((entry) => entry.report.replyTo === replyTo);
  return [
    ...mine.filter((entry) => entry.kind === "activity"),
    ...mine.filter((entry) => entry.kind === "reasoning"),
  ].map((entry) =>
    entry.kind === "activity"
      ? `step ${entry.report.order} ${entry.report.state}`
      : `thinking ${entry.report.block}/${entry.report.order}${entry.report.final ? " final" : ""}`,
  );
}

function assertValid(reports: readonly Report[]) {
  for (const entry of reports) {
    const validate = entry.kind === "activity" ? validateActivity : validateReasoning;
    assert.equal(validate(entry.report), true, JSON.stringify(validate.errors));
  }
}

describe("the order of the work on a message", () => {
  it("two steps, thinking, two steps, thinking: one counter for the whole message", async (t) => {
    const { adapter, reports } = adapterWith();
    const { take, begin, end, think, stop, answer, settle } = await start(t, adapter);
    take();
    begin("a");
    end("a");
    begin("b");
    end("b");
    think(0, "First idea. ");
    stop(0);
    begin("c");
    end("c");
    begin("d");
    end("d", true);
    think(1, "Second idea.");
    stop(1);
    await answer();
    await settle();
    assert.deepEqual(timelineOf(reports), [
      "read done",
      "read done",
      "thinking: First idea.",
      "read done",
      "read failed",
      "thinking: Second idea.",
    ]);
    assert.deepEqual(
      reports
        .filter((entry) => entry.kind === "activity")
        .map((entry) => (entry.report as OutboundActivity).order),
      [0, 0, 1, 1, 3, 3, 4, 4],
    );
    const reasoning = reports.flatMap((entry) =>
      entry.kind === "reasoning" ? [entry.report] : [],
    );
    assert.deepEqual(
      reasoning.map((report) => [report.block, report.order]),
      [
        [0, 2],
        [1, 5],
      ],
    );
    // A service that ignores the new fields still gets the same text as before.
    assert.equal(reasoning.map((report) => report.text).join(""), "First idea. \n\nSecond idea.");
    assert.deepEqual(
      reasoning.map((report) => [report.seq, report.final]),
      [
        [0, false],
        [1, true],
      ],
    );
    assertValid(reports);
  });

  it("thinking first, then a step, then thinking and a step", async (t) => {
    const { adapter, reports } = adapterWith();
    const { take, begin, end, think, stop, answer, settle } = await start(t, adapter);
    take();
    think(0, "Plan. ");
    stop(0);
    begin("a");
    end("a");
    think(1, "Check. ");
    stop(1);
    begin("b");
    end("b");
    await answer();
    await settle();
    assert.deepEqual(timelineOf(reports), [
      "thinking: Plan.",
      "read done",
      "thinking: Check.",
      "read done",
    ]);
    assert.deepEqual(ordersOf(reports), [
      "step 1 running",
      "step 1 done",
      "step 3 running",
      "step 3 done",
      "thinking 0/0",
      "thinking 1/2 final",
    ]);
    assertValid(reports);
  });

  it("steps only: 0, 1, 2", async (t) => {
    const { adapter, reports } = adapterWith();
    const { take, begin, end, answer, settle } = await start(t, adapter);
    take();
    for (const id of ["a", "b", "c"]) {
      begin(id);
      end(id);
    }
    await answer();
    await settle();
    assert.deepEqual(ordersOf(reports), [
      "step 0 running",
      "step 0 done",
      "step 1 running",
      "step 1 done",
      "step 2 running",
      "step 2 done",
    ]);
  });

  it("thinking only: each block has its index and its order", async (t) => {
    const { adapter, reports } = adapterWith();
    const { take, think, stop, answer, settle } = await start(t, adapter);
    take();
    think(0, "one ");
    stop(0);
    think(1, "two ");
    stop(1);
    think(2, "three");
    stop(2);
    await answer();
    await settle();
    assert.deepEqual(ordersOf(reports), ["thinking 0/0", "thinking 1/1", "thinking 2/2 final"]);
    assert.deepEqual(timelineOf(reports), ["thinking: one", "thinking: two", "thinking: three"]);
  });

  it("with reasoning reports off, the steps still carry an order and the thinking takes none", async (t) => {
    const off = { ...config, reports: { ...config.reports, reasoning: false } };
    for (const setup of [
      { adapter: adapterWith(), settings: off },
      { adapter: adapterWith({ reasoning: false }), settings: config },
    ]) {
      const { adapter, reports } = setup.adapter;
      const { take, begin, end, think, stop, answer, settle } = await start(
        t,
        adapter,
        setup.settings,
      );
      take();
      begin("a");
      end("a");
      think(0, "hidden ");
      stop(0);
      begin("b");
      end("b");
      await answer();
      await settle();
      assert.deepEqual(ordersOf(reports), [
        "step 0 running",
        "step 0 done",
        "step 1 running",
        "step 1 done",
      ]);
      t.mock.timers.reset();
    }
  });

  it("with activity reports off, the blocks are numbered alone", async (t) => {
    const off = { ...config, reports: { ...config.reports, activity: false } };
    const { adapter, reports } = adapterWith();
    const { take, begin, end, think, stop, answer, settle } = await start(t, adapter, off);
    take();
    think(0, "one ");
    stop(0);
    begin("a");
    end("a");
    think(1, "two");
    stop(1);
    await answer();
    await settle();
    assert.deepEqual(ordersOf(reports), ["thinking 0/0", "thinking 1/1 final"]);
  });

  it("an update of a step keeps the order of its start, even when it arrives after later items", async (t) => {
    const { adapter, reports } = adapterWith();
    const { take, begin, end, think, stop, answer, settle } = await start(t, adapter);
    take();
    begin("a");
    begin("b");
    think(0, "While they run. ");
    end("b", true);
    stop(0);
    end("a");
    begin("c");
    end("c");
    await answer();
    await settle();
    assert.deepEqual(ordersOf(reports), [
      "step 0 running",
      "step 1 running",
      "step 1 failed",
      "step 0 done",
      "step 3 running",
      "step 3 done",
      "thinking 0/2 final",
    ]);
    assert.deepEqual(timelineOf(reports), [
      "read done",
      "read failed",
      "thinking: While they run.",
      "read done",
    ]);
  });

  it("a redacted block is not reported and takes no order", async (t) => {
    const { adapter, reports } = adapterWith();
    const { take, begin, end, update, stop, answer, settle } = await start(t, adapter);
    take();
    begin("a");
    end("a");
    update({
      type: "thinking_start",
      contentIndex: 0,
      partial: { role: "assistant", content: [{ type: "redactedThinking", data: "opaque" }] },
    });
    update({ type: "thinking_delta", contentIndex: 0, delta: "never shown " });
    stop(0);
    update({
      type: "thinking_start",
      contentIndex: 1,
      partial: {
        role: "assistant",
        content: [
          { type: "redactedThinking", data: "opaque" },
          { type: "thinking", thinking: "" },
        ],
      },
    });
    more(1, "shown");
    stop(1);
    begin("b");
    end("b");
    await answer();
    await settle();
    assert.deepEqual(ordersOf(reports), [
      "step 0 running",
      "step 0 done",
      "step 2 running",
      "step 2 done",
      "thinking 0/1 final",
    ]);
    assert.doesNotMatch(JSON.stringify(reports), /never shown/);

    function more(index: number, delta: string) {
      update({ type: "thinking_delta", contentIndex: index, delta });
    }
  });

  it("more than one message open: each has its own counter, and the work goes to the newest", async (t) => {
    const { adapter, reports } = adapterWith({ messages: ["m1", "m2"] });
    const { take, begin, end, think, stop, answer, settle } = await start(t, adapter);
    take(0);
    begin("a");
    end("a");
    take(1);
    begin("b");
    end("b");
    think(0, "for two ");
    stop(0);
    await answer("m2");
    begin("c");
    end("c");
    think(1, "for one");
    stop(1);
    await answer("m1");
    await settle();
    assert.deepEqual(ordersOf(reports, "m2"), [
      "step 0 running",
      "step 0 done",
      "thinking 0/1 final",
    ]);
    assert.deepEqual(ordersOf(reports, "m1"), [
      "step 0 running",
      "step 0 done",
      "step 1 running",
      "step 1 done",
      "thinking 0/2 final",
    ]);
  });

  it("a prompt typed at the terminal ends the message: nothing more is numbered for it", async (t) => {
    const { adapter, reports } = adapterWith();
    const { pi, take, begin, end, think, stop, settle, tick } = await start(t, adapter);
    take();
    begin("a");
    end("a");
    pi.lifecycle("message_start", fakeContext(), {
      message: { role: "user", content: "a private question" },
    });
    begin("b");
    end("b");
    think(0, "private ");
    stop(0);
    await tick();
    await settle();
    assert.deepEqual(ordersOf(reports), ["step 0 running", "step 0 done"]);
  });

  it("a session switch ends the message: nothing more is numbered for it", async (t) => {
    const { adapter, reports } = adapterWith();
    const { pi, take, begin, end, think, stop, settle, tick } = await start(t, adapter);
    take();
    begin("a");
    pi.lifecycle("session_switch");
    await settle();
    end("a");
    begin("b");
    think(0, "after the switch ");
    stop(0);
    await tick();
    await settle();
    assert.deepEqual(ordersOf(reports), ["step 0 running"]);
  });

  it("the order is set when Oh My Pi announces the item, not when the report leaves", async (t) => {
    const { adapter, reports } = adapterWith();
    const { take, begin, end, think, more, stop, answer, settle, tick } = await start(t, adapter);
    take();
    // The thinking waits up to 500 ms; the step that follows it is reported at once.
    think(0, "aaaa aaaa ");
    begin("a");
    end("a");
    // Block 1 starts while the last word of block 0 still waits for a break.
    more(0, "aaaa");
    stop(0);
    think(1, "bbbb ");
    begin("b");
    await settle();
    assert.deepEqual(ordersOf(reports), ["step 1 running", "step 1 done", "step 3 running"]);
    await tick();
    assert.deepEqual(ordersOf(reports).slice(3), ["thinking 0/0", "thinking 1/2"]);
    // Long text of one block leaves in pieces of at most 4000 characters, all of that block.
    more(1, "bbbb ".repeat(2000));
    stop(1);
    think(2, "cccc ".repeat(10));
    await tick();
    end("b");
    await answer();
    await settle();
    const reasoning = reports.flatMap((entry) =>
      entry.kind === "reasoning" ? [entry.report] : [],
    );
    for (const report of reasoning) {
      assert.ok([...report.text].length <= MAX_REASONING_PER_REPORT);
      const letter = ["a", "b", "c"][report.block as number] as string;
      assert.match(report.text, new RegExp(`^[${letter}\\s]*$`), `piece ${report.seq}`);
    }
    assert.deepEqual(
      reasoning.map((report) => report.seq),
      reasoning.map((_report, at) => at),
    );
    assert.equal(reasoning.at(-1)?.final, true);
    assert.equal(reasoning.filter((report) => report.final).length, 1);
    assert.equal(
      reasoning.map((report) => report.text).join(""),
      `aaaa aaaa aaaa\n\nbbbb ${"bbbb ".repeat(2000)}\n\n${"cccc ".repeat(10)}`,
    );
    assert.deepEqual(
      [...new Set(reasoning.map((report) => `${report.block}/${report.order}`))],
      ["0/0", "1/2", "2/4"],
    );
    assert.deepEqual(
      ordersOf(reports).filter((line) => line.startsWith("step")),
      ["step 1 running", "step 1 done", "step 3 running", "step 3 done"],
    );
    assertValid(reports);
  });

  it("reports dropped behind a slow service do not shift the numbers of the others", async (t) => {
    let release: () => void = () => undefined;
    const until = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { adapter, reports } = adapterWith({ gate: { kind: "activity", until } });
    const { take, begin, think, stop, settle, tick } = await start(t, adapter);
    take();
    const tools = MAX_WAITING_REPORTS + 20;
    for (let i = 0; i < tools; i += 1) begin(`call-${i}`);
    think(0, "after many tools ");
    stop(0);
    begin("last");
    await tick();
    release();
    await settle();
    await tick();
    const steps = reports.flatMap((entry) => (entry.kind === "activity" ? [entry.report] : []));
    assert.equal(steps.length, MAX_WAITING_REPORTS);
    assert.deepEqual(
      steps.map((report) => report.order),
      Array.from({ length: MAX_WAITING_REPORTS }, (_value, at) => at),
    );
    // The block and the step after the dropped reports keep the numbers of their real place.
    assert.deepEqual(
      reports.flatMap((entry) => (entry.kind === "reasoning" ? [entry.report.order] : [])),
      [tools],
    );
    begin("after");
    await settle();
    assert.deepEqual(
      reports
        .filter((entry) => entry.kind === "activity")
        .slice(MAX_WAITING_REPORTS)
        .map((entry) => entry.report.order),
      [tools + 2],
    );
  });

  it("a refused report is not sent again and the next one keeps its own number", async (t) => {
    const { adapter, reports } = adapterWith();
    let refuse = true;
    const activity = adapter.activity;
    adapter.activity = async (report) => {
      if (refuse) {
        refuse = false;
        throw new Error("refused");
      }
      await activity?.(report);
    };
    const { take, begin, end, settle } = await start(t, adapter);
    take();
    begin("a");
    end("a");
    await settle();
    assert.deepEqual(ordersOf(reports), ["step 0 done"]);
  });
});

describe("the order over HTTP", () => {
  const paths = {
    messages: "/messages",
    ack: "/messages/ack",
    replies: "/replies",
    status: "/status",
    failures: "/failures",
    activity: "/activity",
    reasoning: "/reasoning",
  };
  const http = (bodies: unknown[]) =>
    createHttpAdapter({
      service: {
        url: new URL("https://chat.example.com/api"),
        key: "k",
        requestTimeoutMs: 1000,
        paths,
      },
      poll: { intervalMs: 100, maxBackoffMs: 1000, batchSize: 1 },
      limits: config.limits,
      log: () => undefined,
      fetch: (async (_url: URL, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });

  it("sends order and block in the body, the same in a retried POST of the same report", async () => {
    const bodies: unknown[] = [];
    const adapter = http(bodies);
    const step: OutboundActivity = {
      type: "activity",
      conversationId: "c1",
      messageId: "a-1",
      replyTo: "m1",
      activityId: "t-1",
      state: "running",
      text: "read",
      order: 3,
      at: "2026-12-01T10:00:00.000Z",
    };
    const piece: OutboundReasoning = {
      type: "reasoning",
      conversationId: "c1",
      messageId: "r-1",
      replyTo: "m1",
      seq: 0,
      text: "hmm",
      final: false,
      block: 0,
      order: 2,
      at: "2026-12-01T10:00:00.000Z",
    };
    await adapter.activity?.(step);
    await adapter.activity?.(step);
    await adapter.reasoning?.(piece);
    await adapter.reasoning?.(piece);
    assert.deepEqual(bodies, [step, step, piece, piece]);
    assert.equal(validateActivity(step), true);
    assert.equal(validateReasoning(piece), true);
  });
});

describe("the published schemas and the order", () => {
  const step = {
    type: "activity",
    conversationId: "c1",
    messageId: "a-1",
    replyTo: "m1",
    activityId: "t-1",
    state: "done",
    text: "read",
    at: "2026-12-01T10:00:00.000Z",
  };
  const piece = {
    type: "reasoning",
    conversationId: "c1",
    messageId: "r-1",
    replyTo: "m1",
    seq: 0,
    text: "hmm",
    final: true,
    at: "2026-12-01T10:00:00.000Z",
  };

  it("accept reports without the new fields, as earlier versions send them", () => {
    assert.equal(validateActivity(step), true);
    assert.equal(validateReasoning(piece), true);
  });

  it("accept whole numbers from 0 only", () => {
    for (const order of [-1, 1.5, "1", null]) {
      assert.equal(validateActivity({ ...step, order }), false, JSON.stringify(order));
      assert.equal(validateReasoning({ ...piece, block: 0, order }), false, JSON.stringify(order));
      assert.equal(validateReasoning({ ...piece, block: order, order: 0 }), false);
    }
    assert.equal(validateActivity({ ...step, order: 0 }), true);
    assert.equal(validateReasoning({ ...piece, block: 4, order: 9 }), true);
  });
});

describe("the timeline of a message", () => {
  it("counts from 0 for each message and never gives a number twice", () => {
    const timeline = new Timeline();
    assert.deepEqual(
      [timeline.next("m1"), timeline.next("m1"), timeline.next("m2"), timeline.next("m1")],
      [0, 1, 0, 2],
    );
  });

  it("keeps the counter of a message that is still in use among many newer ones", () => {
    const timeline = new Timeline();
    timeline.next("m1");
    for (let i = 0; i < 5000; i += 1) {
      timeline.next(`other-${i}`);
      if (i % 500 === 0) timeline.next("m1");
    }
    assert.equal(timeline.next("m1"), 11);
  });
});

describe("reasoning blocks without the extension", () => {
  it("number blocks from the shared timeline and take no number once the text is cut", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sent: OutboundReasoning[] = [];
    const timeline = new Timeline();
    const reasoning = new ReasoningReports({
      send: async (report) => {
        sent.push(report);
      },
      conversationOfOpen: (id) => (id === "m1" ? "c1" : undefined),
      log: () => undefined,
      timeline,
    });
    reasoning.heard({
      role: "user",
      content: [{ type: "text", text: '<channel-message messageId="m1">hi</channel-message>' }],
    });
    const line = `${"abcdefgh ".repeat(11)}\n`;
    reasoning.update({ type: "thinking_start", contentIndex: 0 });
    for (let size = 0; size < MAX_REASONING_BYTES + 5000; size += line.length) {
      reasoning.update({ type: "thinking_delta", contentIndex: 0, delta: line });
    }
    reasoning.update({ type: "thinking_end", contentIndex: 0 });
    // The limit is reached: a later block can say nothing, so it takes no number.
    reasoning.update({ type: "thinking_start", contentIndex: 1 });
    reasoning.update({ type: "thinking_delta", contentIndex: 1, delta: "more" });
    assert.equal(timeline.next("m1"), 1);
    await reasoning.finish("m1");
    for (let i = 0; i < 5; i += 1) await flush();
    assert.deepEqual(
      [...new Set(sent.map((report) => `${report.block}/${report.order}`))],
      ["0/0"],
    );
    assert.equal(sent.at(-1)?.truncated, true);
    assert.equal(sent.at(-1)?.final, true);
  });
});
