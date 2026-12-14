import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  COMPACT_INTERRUPTED_REASON,
  COMPACT_NOTHING_REASON,
  CompactionReports,
} from "../src/compact.js";
import type { OutboundCompaction } from "../src/protocol.js";

const schema = JSON.parse(
  readFileSync(new URL("../schema/compaction.schema.json", import.meta.url), "utf8"),
);
const valid = new Ajv2020.default({ strict: false }).compile(schema);

function start(
  options: { conversation?: string | undefined; refuse?: boolean; reason?: boolean } = {},
) {
  const sent: OutboundCompaction[] = [];
  const logs: string[] = [];
  let tokens = 160_000;
  const reports = new CompactionReports({
    send: async (report) => {
      if (options.refuse) throw new Error("refused");
      sent.push(report);
    },
    usage: () => ({ usedTokens: tokens, contextTokens: 200_000 }),
    activeConversation: () => ("conversation" in options ? options.conversation : "c1"),
    includeReason: options.reason ?? true,
    now: () => new Date("2026-12-14T10:00:00.000Z"),
    log: (line) => logs.push(line),
  });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    reports,
    sent,
    logs,
    settle,
    use: (value: number) => {
      tokens = value;
    },
  };
}

describe("compactions Oh My Pi does on its own", () => {
  it("reports the start and the end, with the sizes and the summary", async () => {
    const t = start();
    t.reports.started();
    t.use(38_000);
    t.reports.ended({ result: { summary: "What we did.", tokensBefore: 159_000 } });
    await t.settle();
    assert.deepEqual(
      t.sent.map((report) => [report.state, report.beforeTokens, report.afterTokens]),
      [
        ["started", undefined, undefined],
        ["done", 160_000, 38_000],
      ],
    );
    assert.equal(t.sent[1]?.summary, "What we did.");
    for (const report of t.sent) assert.ok(valid(report), JSON.stringify(valid.errors));
  });

  it("gives no size after while the use has not been read again", async () => {
    const t = start();
    t.reports.started();
    t.reports.ended({ result: {} });
    await t.settle();
    assert.equal(t.sent[1]?.afterTokens, undefined);
  });

  it("says why one did not compact", async () => {
    for (const [event, reason] of [
      [{ aborted: true }, COMPACT_INTERRUPTED_REASON],
      [{ skipped: true }, COMPACT_NOTHING_REASON],
      [{ errorMessage: "model unreachable" }, "model unreachable"],
    ] as const) {
      const t = start();
      t.reports.started();
      t.reports.ended(event);
      await t.settle();
      assert.deepEqual([t.sent[1]?.state, t.sent[1]?.reason], ["failed", reason]);
    }
    const hidden = start({ reason: false });
    hidden.reports.started();
    hidden.reports.ended({ errorMessage: "model unreachable" });
    await hidden.settle();
    assert.equal(hidden.sent[1]?.reason, undefined);
  });

  it("reports the start of a requested one with its requestId", async () => {
    const t = start();
    t.reports.requested({
      type: "compact",
      conversationId: "c2",
      requestId: "k1",
      expiresAt: "2026-12-14T10:10:00.000Z",
    });
    await t.settle();
    assert.deepEqual(
      [t.sent[0]?.state, t.sent[0]?.requestId, t.sent[0]?.conversationId],
      ["started", "k1", "c2"],
    );
    assert.ok(valid(t.sent[0]), JSON.stringify(valid.errors));
  });

  it("sends nothing without a conversation, and only logs a refusal", async () => {
    const quiet = start({ conversation: undefined });
    quiet.reports.started();
    quiet.reports.ended({ result: {} });
    await quiet.settle();
    assert.deepEqual(quiet.sent, []);
    const refused = start({ refuse: true });
    refused.reports.started();
    await refused.settle();
    assert.deepEqual(refused.logs, ["a compaction report was not sent (Error)"]);
  });
});
