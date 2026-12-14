import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ChannelAdapter, Delivery } from "../src/adapter.js";
import {
  BUSY_REASON,
  COMPACT_CLOSED_REASON,
  COMPACT_SWITCHED_REASON,
  EXPIRED_REASON,
  NOT_CURRENT_REASON,
} from "../src/compact.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension } from "../src/extension.js";
import {
  COMPACT_MAX_INSTRUCTIONS_LENGTH,
  COMPACT_SUMMARY_MAX_LENGTH,
  type InboundEvent,
  type OutboundCompacted,
  type OutboundCompaction,
  parseInboundEvent,
} from "../src/protocol.js";
import { fakeClock, fakeContext, fakePi, flush } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../schema/${name}`, import.meta.url), "utf8")) as object;
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateInbound = ajv.compile(load("inbound-event.schema.json"));
const validateCompacted = ajv.compile(load("compacted.schema.json"));

const LATER = "2026-12-01T10:01:00.000Z";

describe("the compact event", () => {
  const event = {
    type: "compact",
    conversationId: "c1",
    requestId: "k-1",
    expiresAt: LATER,
    instructions: "Keep the decisions\nand the open questions.",
  };

  it("is parsed with its instructions, which keep their lines", () => {
    assert.deepEqual(parseInboundEvent(event), { ok: true, value: event });
    const { instructions: _, ...plain } = event;
    assert.deepEqual(parseInboundEvent(plain), { ok: true, value: plain });
    assert.equal(validateInbound(event), true, JSON.stringify(validateInbound.errors));
    assert.equal(validateInbound(plain), true, JSON.stringify(validateInbound.errors));
  });

  it("bounds the instructions", () => {
    const longest = { ...event, instructions: "x".repeat(COMPACT_MAX_INSTRUCTIONS_LENGTH) };
    assert.equal(parseInboundEvent(longest).ok, true);
    assert.equal(validateInbound(longest), true);
    const tooLong = { ...event, instructions: "x".repeat(COMPACT_MAX_INSTRUCTIONS_LENGTH + 1) };
    assert.equal(parseInboundEvent(tooLong).ok, false);
    assert.equal(validateInbound(tooLong), false);
  });

  it("is rejected when a field is missing, unknown or out of shape", () => {
    const cases: unknown[] = [
      { ...event, instructions: "" },
      { ...event, instructions: "a\u0000b" },
      { ...event, instructions: 7 },
      { ...event, requestId: "a b" },
      { ...event, expiresAt: "tomorrow" },
      { ...event, extra: true },
      { type: "compact", conversationId: "c1", requestId: "k-1" },
      { type: "compact", conversationId: "c1", expiresAt: LATER },
    ];
    for (const item of cases) {
      assert.equal(parseInboundEvent(item).ok, false, JSON.stringify(item));
      assert.equal(validateInbound(item), false, JSON.stringify(item));
    }
    // The schema checks the shape of the date; the parser also refuses a date that does not exist.
    assert.equal(parseInboundEvent({ ...event, expiresAt: "2026-13-45T10:00:00Z" }).ok, false);
  });
});

/** The session as the fake Oh My Pi shows it, and what its `compact` does. */
function session() {
  const state = {
    idle: true,
    pending: false,
    tokens: 20_000 as number | undefined,
    calls: [] as unknown[][],
    /** Runs inside `ctx.compact`. The default compacts to 4000 tokens and reports the entry. */
    compact: undefined as ((...args: unknown[]) => Promise<void>) | undefined,
  };
  return state;
}

/** An adapter the test feeds with deliveries; it records acks and compaction outcomes. */
function compactAdapter(options: { compacted?: boolean; refuse?: number } = {}) {
  const outcomes: OutboundCompacted[] = [];
  const acks: string[] = [];
  const reports: OutboundCompaction[] = [];
  const queue: Delivery[] = [];
  let wake: (() => void) | undefined;
  let refusals = options.refuse ?? 0;
  const adapter: ChannelAdapter = {
    async *receive(signal) {
      while (!signal.aborted) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
    reply: async () => undefined,
    ack: async (deliveryId) => {
      acks.push(deliveryId);
    },
    compaction: async (report) => {
      reports.push(report);
    },
    ...(options.compacted === false
      ? {}
      : {
          compacted: async (outcome: OutboundCompacted) => {
            if (refusals > 0) {
              refusals -= 1;
              throw new Error("refused");
            }
            outcomes.push(outcome);
          },
        }),
  };
  let count = 0;
  const push = (event: InboundEvent, deliveryId?: string) => {
    count += 1;
    queue.push({ deliveryId: deliveryId ?? `d${count}`, event });
    wake?.();
  };
  return { adapter, outcomes, acks, reports, push };
}

const settle = async () => {
  for (let i = 0; i < 8; i += 1) {
    await flush();
  }
};

function start(options: { compacted?: boolean; refuse?: number; settings?: typeof config } = {}) {
  const pi = fakePi();
  const clock = fakeClock();
  const logs: string[] = [];
  const waits: number[] = [];
  const state = session();
  const { adapter, outcomes, acks, reports, push } = compactAdapter(options);
  const ctx = fakeContext({
    idle: () => state.idle,
    pending: () => state.pending,
    usage: () =>
      state.tokens === undefined
        ? undefined
        : { tokens: state.tokens, contextWindow: 32_000, percent: state.tokens / 320 },
    model: { provider: "local", id: "scripted", contextWindow: 32_000 },
    compact: async (...args: unknown[]) => {
      state.calls.push(args);
      if (state.compact !== undefined) {
        await state.compact(...args);
        return;
      }
      state.tokens = 4_000;
      pi.lifecycle("session_compact", ctx, {
        compactionEntry: {
          type: "compaction",
          summary: "The user asked for a summary.",
          tokensBefore: 20_100,
          tokensAfter: 4_100,
        },
      });
    },
  });
  createChannelExtension({
    config: options.settings ?? config,
    adapter,
    log: (line) => logs.push(line),
    wait: async (ms) => {
      waits.push(ms);
    },
    now: clock.now,
    timer: clock.timer,
  })(pi.api);
  pi.lifecycle("session_start", ctx);
  const message = async (messageId = "m1", conversationId = "c1") => {
    push({
      type: "message",
      conversationId,
      messageId,
      sender: "ann",
      attribution: "user",
      text: "hello",
    });
    await settle();
  };
  const compact = async (
    requestId = "k1",
    extra: { conversationId?: string; expiresAt?: string; instructions?: string } = {},
    deliveryId?: string,
  ) => {
    push(
      {
        type: "compact",
        conversationId: extra.conversationId ?? "c1",
        requestId,
        expiresAt: extra.expiresAt ?? LATER,
        ...(extra.instructions === undefined ? {} : { instructions: extra.instructions }),
      },
      deliveryId,
    );
    await settle();
  };
  return { pi, ctx, clock, logs, waits, state, outcomes, acks, reports, message, compact, push };
}

const AT = "2026-12-01T10:00:00.000Z";

describe("a compaction asked by the service", () => {
  it("runs on an idle session with the instructions and reports the numbers and the summary", async () => {
    const t = start();
    await t.message();
    await t.compact("k1", { instructions: "Keep the decisions." }, "dk");
    assert.deepEqual(t.state.calls, [["Keep the decisions."]]);
    assert.deepEqual(t.outcomes, [
      {
        type: "compacted",
        conversationId: "c1",
        requestId: "k1",
        outcome: "done",
        beforeTokens: 20_000,
        afterTokens: 4_000,
        summary: "The user asked for a summary.",
        at: AT,
      },
    ]);
    assert.equal(validateCompacted(t.outcomes[0]), true, JSON.stringify(validateCompacted.errors));
    assert.ok(t.acks.includes("dk"));
  });

  it("passes no instructions when the request has none", async () => {
    const t = start();
    await t.message();
    await t.compact();
    assert.deepEqual(t.state.calls, [[]]);
  });

  it("takes the numbers of the compaction entry when Oh My Pi gives no usage", async () => {
    const t = start();
    t.state.tokens = undefined;
    t.state.compact = async () => {
      t.pi.lifecycle("session_compact", t.ctx, {
        compactionEntry: { summary: "s", tokensBefore: 20_100, tokensAfter: 4_100 },
      });
    };
    await t.message();
    await t.compact();
    assert.equal(t.outcomes[0]?.beforeTokens, 20_100);
    assert.equal(t.outcomes[0]?.afterTokens, 4_100);
  });

  it("sends no numbers and no summary that Oh My Pi did not give", async () => {
    const t = start();
    t.state.tokens = undefined;
    t.state.compact = async () => undefined;
    await t.message();
    await t.compact();
    assert.deepEqual(t.outcomes, [
      { type: "compacted", conversationId: "c1", requestId: "k1", outcome: "done", at: AT },
    ]);
  });

  it("hides secrets in the summary and cuts it at its limit", async () => {
    const t = start();
    t.state.compact = async () => {
      t.pi.lifecycle("session_compact", t.ctx, {
        compactionEntry: { summary: `token=abcdef123456 ${"word ".repeat(4_000)}` },
      });
    };
    await t.message();
    await t.compact();
    const summary = t.outcomes[0]?.summary ?? "";
    assert.ok(summary.startsWith("token=[hidden] word"));
    assert.equal([...summary].length, COMPACT_SUMMARY_MAX_LENGTH);
    assert.ok(summary.endsWith("[Cut here: the summary was longer than 15000 characters.]"));
    assert.equal(validateCompacted(t.outcomes[0]), true, JSON.stringify(validateCompacted.errors));
  });

  it("reports a refusal of Oh My Pi as failed, with the reason cleaned", async () => {
    const t = start();
    t.state.compact = async () => {
      throw new Error("Nothing to compact (session too small)\nkey sk-abcdef123456789");
    };
    await t.message();
    await t.compact();
    assert.deepEqual(t.outcomes, [
      {
        type: "compacted",
        conversationId: "c1",
        requestId: "k1",
        outcome: "failed",
        code: "error",
        reason: "Nothing to compact (session too small) key [hidden]",
        at: AT,
      },
    ]);
    assert.equal(validateCompacted(t.outcomes[0]), true, JSON.stringify(validateCompacted.errors));
  });

  it("leaves the error text of Oh My Pi out with failures.includeReason false", async () => {
    const settings = { ...config, failures: { includeReason: false } };
    const t = start({ settings });
    t.state.compact = async () => {
      throw new Error("Nothing to compact");
    };
    await t.message();
    await t.compact();
    assert.equal(t.outcomes[0]?.outcome, "failed");
    assert.equal(t.outcomes[0]?.reason, undefined);
  });

  it("refuses an expired request without running it", async () => {
    const t = start();
    await t.message();
    await t.compact("k1", { expiresAt: AT });
    assert.deepEqual(t.state.calls, []);
    assert.deepEqual(t.outcomes, [
      {
        type: "compacted",
        conversationId: "c1",
        requestId: "k1",
        outcome: "failed",
        code: "expired",
        reason: EXPIRED_REASON,
        at: AT,
      },
    ]);
  });

  it("runs a request once and answers it once, however often it is delivered", async () => {
    const t = start();
    await t.message();
    await t.compact("k1", {}, "d-a");
    await t.compact("k1", {}, "d-b");
    await t.compact("k2", { expiresAt: AT }, "d-c");
    await t.compact("k2", { expiresAt: AT }, "d-d");
    assert.equal(t.state.calls.length, 1);
    assert.deepEqual(
      t.outcomes.map((outcome) => [outcome.requestId, outcome.outcome]),
      [
        ["k1", "done"],
        ["k2", "failed"],
      ],
    );
    for (const deliveryId of ["d-a", "d-b", "d-c", "d-d"]) {
      assert.ok(t.acks.includes(deliveryId), deliveryId);
    }
  });

  it("refuses a request while another compaction runs", async () => {
    const t = start();
    let finish: () => void = () => undefined;
    t.state.compact = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    await t.message();
    await t.compact("k1");
    await t.compact("k2");
    assert.equal(t.state.calls.length, 1);
    assert.deepEqual(
      t.outcomes.map((outcome) => [outcome.requestId, outcome.code, outcome.reason]),
      [["k2", "busy", BUSY_REASON]],
    );
    finish();
    await settle();
    assert.deepEqual(
      t.outcomes.map((outcome) => [outcome.requestId, outcome.outcome]),
      [
        ["k2", "failed"],
        ["k1", "done"],
      ],
    );
  });

  it("refuses a request while Oh My Pi compacts on its own", async () => {
    const t = start();
    await t.message();
    t.pi.lifecycle("auto_compaction_start", t.ctx);
    await t.compact("k1");
    assert.equal(t.outcomes[0]?.code, "busy");
    t.pi.lifecycle("auto_compaction_end", t.ctx);
    await t.compact("k2");
    assert.equal(t.outcomes[1]?.outcome, "done");
    assert.equal(t.state.calls.length, 1);
  });

  it("refuses a request for a conversation that is not the open one", async () => {
    const t = start();
    await t.compact("k0");
    await t.message();
    await t.compact("k1", { conversationId: "c2" });
    assert.deepEqual(t.state.calls, []);
    assert.deepEqual(
      t.outcomes.map((outcome) => [outcome.requestId, outcome.conversationId, outcome.code]),
      [
        ["k0", "c1", "not-current"],
        ["k1", "c2", "not-current"],
      ],
    );
    assert.equal(t.outcomes[0]?.reason, NOT_CURRENT_REASON);
  });

  it("waits for the run in progress to end, never compacting inside it", async () => {
    const t = start();
    await t.message();
    t.state.idle = false;
    t.pi.lifecycle("agent_start", t.ctx);
    await t.compact("k1");
    assert.deepEqual(t.state.calls, [], "not during the run");
    t.pi.lifecycle("agent_end", t.ctx, { willContinue: true, messages: [] });
    await settle();
    assert.deepEqual(t.state.calls, [], "not while Oh My Pi continues the run");
    t.state.idle = true;
    t.pi.lifecycle("agent_end", t.ctx, { messages: [] });
    await settle();
    assert.equal(t.state.calls.length, 1);
    assert.equal(t.outcomes[0]?.outcome, "done");
  });

  it("waits while Oh My Pi holds messages that will start a run", async () => {
    const t = start();
    await t.message();
    t.state.pending = true;
    await t.compact("k1");
    assert.deepEqual(t.state.calls, []);
    t.state.pending = false;
    t.pi.lifecycle("agent_end", t.ctx, { messages: [] });
    await settle();
    assert.equal(t.state.calls.length, 1);
  });

  it("hands a message that arrives during the compaction to Oh My Pi, which holds it", async () => {
    const t = start();
    let finish: () => void = () => undefined;
    t.state.compact = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    await t.message("m1");
    await t.compact("k1");
    await t.message("m2");
    assert.equal(t.pi.sent.length, 2, "the message is not held back by the extension");
    finish();
    await settle();
    assert.equal(t.outcomes[0]?.outcome, "done");
  });

  it("answers a waiting request as expired when its time passes", async () => {
    const t = start();
    await t.message();
    t.state.idle = false;
    await t.compact("k1");
    t.clock.advance(60_000);
    await settle();
    assert.deepEqual(
      t.outcomes.map((outcome) => [outcome.code, outcome.reason]),
      [["expired", EXPIRED_REASON]],
    );
    t.state.idle = true;
    t.pi.lifecycle("agent_end", t.ctx, { messages: [] });
    await settle();
    assert.deepEqual(t.state.calls, []);
    assert.equal(t.outcomes.length, 1);
  });

  it("refuses a waiting request when its conversation closes before it runs", async () => {
    const t = start();
    await t.message();
    t.state.idle = false;
    await t.compact("k1");
    t.push({ type: "close", conversationId: "c1" });
    await settle();
    t.state.idle = true;
    t.pi.lifecycle("agent_end", t.ctx, { messages: [] });
    await settle();
    assert.deepEqual(t.state.calls, []);
    assert.deepEqual(
      t.outcomes.map((outcome) => [outcome.code, outcome.reason]),
      [["not-current", NOT_CURRENT_REASON]],
    );
  });

  it("answers a waiting request when the session switches or closes", async () => {
    const t = start();
    await t.message();
    t.state.idle = false;
    await t.compact("k1");
    t.pi.lifecycle("session_switch", t.ctx);
    await settle();
    const u = start();
    await u.message();
    u.state.idle = false;
    await u.compact("k2");
    u.pi.lifecycle("session_shutdown", u.ctx);
    await settle();
    assert.deepEqual(
      [...t.outcomes, ...u.outcomes].map((outcome) => [outcome.code, outcome.reason]),
      [
        ["closed", COMPACT_SWITCHED_REASON],
        ["closed", COMPACT_CLOSED_REASON],
      ],
    );
  });

  it("tries a refused outcome again, and delivers it once", async () => {
    const t = start({ refuse: 1 });
    await t.message();
    await t.compact();
    assert.equal(t.outcomes.length, 1);
    assert.deepEqual(t.waits, [1_000]);
  });

  it("compacts and sends nothing, without error, for an adapter without the compacted method", async () => {
    const t = start({ compacted: false });
    await t.message();
    await t.compact();
    assert.equal(t.state.calls.length, 1);
    assert.deepEqual(t.outcomes, []);
  });

  it("reports a failure when Oh My Pi gives no way to compact", async () => {
    const t = start();
    const pi = t.pi;
    pi.lifecycle("session_start", fakeContext());
    await t.message();
    await t.compact();
    assert.equal(t.outcomes[0]?.code, "error");
    assert.match(t.outcomes[0]?.reason ?? "", /cannot compact/);
  });

  it("reports the start of a requested compaction and those Oh My Pi does on its own", async () => {
    const t = start();
    await t.message();
    await t.compact("k1");
    t.pi.lifecycle("auto_compaction_start", t.ctx);
    t.pi.lifecycle("auto_compaction_end", t.ctx, { result: { summary: "Done alone." } });
    await settle();
    assert.deepEqual(
      t.reports.map((report) => [report.state, report.requestId]),
      [
        ["started", "k1"],
        ["started", undefined],
        ["done", undefined],
      ],
    );
  });
});
