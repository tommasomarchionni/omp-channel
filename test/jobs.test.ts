import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension } from "../src/extension.js";
import {
  JOBS_HEARTBEAT_MS,
  JOBS_MIN_INTERVAL_MS,
  type JobReading,
  JobReports,
  readJobs,
} from "../src/jobs.js";
import type { AgentStart, OutboundJobs } from "../src/protocol.js";
import { fakeClock, fakeContext, fakePi, flush } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../schema/${name}`, import.meta.url), "utf8")) as object;
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateJobs = ajv.compile(load("jobs.schema.json"));

const START = Date.parse("2026-12-01T10:00:00.000Z");

const job = (id: string, extra: Partial<JobReading> = {}): JobReading => ({
  id,
  type: "task",
  status: "running",
  label: "0-Explore",
  startTime: START,
  ...extra,
});

/** Reports with a fake clock; `jobs` is what Oh My Pi lists now. */
function reportsWith(options: { conversation?: string; refuse?: number } = {}) {
  const clock = fakeClock();
  const sent: OutboundJobs[] = [];
  const logs: string[] = [];
  let refusals = options.refuse ?? 0;
  let jobs: JobReading[] | undefined = [];
  const reports = new JobReports({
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
    reports.observe(() => jobs, { force });
    await flush();
  };
  const set = (value: JobReading[] | undefined) => {
    jobs = value;
  };
  return { reports, clock, sent, logs, observe, set };
}

describe("job reports", () => {
  it("send the first reading at once, even when nothing runs", async () => {
    const { sent, observe } = reportsWith({ conversation: "c1" });
    await observe();
    assert.deepEqual(sent, [
      { type: "jobs", conversationId: "c1", jobs: [], at: "2026-12-01T10:00:00.000Z" },
    ]);
    assert.equal(validateJobs(sent[0]), true, JSON.stringify(validateJobs.errors));
  });

  it("report a subagent and a background command with name, state and times, never the command", async () => {
    const { sent, observe, set } = reportsWith();
    set([
      job("j1", { label: "0-Explore", agentId: "0-Explore", ownerId: "Main" }),
      job("j2", {
        type: "bash",
        label: "npm run build --token=abc",
        command: "npm run build --token=abcdef123456",
        intent: "Build the package",
        startTime: START + 1_000,
      }),
    ]);
    await observe();
    const [report] = sent;
    assert.deepEqual(report?.jobs, [
      {
        jobId: "job-1",
        kind: "agent",
        title: "0-Explore",
        state: "running",
        startedAt: "2026-12-01T10:00:00.000Z",
        revision: 1,
      },
      {
        jobId: "job-2",
        kind: "command",
        title: "command: Build the package",
        state: "running",
        startedAt: "2026-12-01T10:00:01.000Z",
        revision: 1,
      },
    ]);
    assert.equal(validateJobs(report), true, JSON.stringify(validateJobs.errors));
    assert.equal(JSON.stringify(report).includes("npm run"), false);
    assert.equal(JSON.stringify(report).includes("abc"), false);
  });

  it("name a command that has no intent without its text", async () => {
    const { sent, observe, set } = reportsWith();
    set([job("j2", { type: "bash", label: "rm -rf build", command: "rm -rf build" })]);
    await observe();
    assert.equal(sent[0]?.jobs[0]?.title, "command");
  });

  it("never send the id of Oh My Pi, which it makes from the command line", async () => {
    // Oh My Pi 19.4.3, seen in a live session: `./scripts/deploy-customer-acme.sh --dry-run` ran in
    // the background as job `deploy-customer`, `sleep 4; exit 3` as `sleep-2`.
    const { sent, observe, set, clock } = reportsWith();
    const jobs = [
      job("ProbeHelper", { label: "ProbeHelper", agentId: "ProbeHelper", ownerId: "Main" }),
      job("deploy-customer", { type: "bash", label: "x", command: "x", ownerId: "ProbeHelper" }),
      job("sleep-2", { type: "bash", label: "x", command: "x" }),
    ];
    set(jobs);
    await observe();
    const ids = (sent[0]?.jobs ?? []).map((item) => [item.jobId, item.parentJobId]);
    assert.deepEqual(ids, [
      ["job-1", undefined],
      ["job-2", "job-1"],
      ["job-3", undefined],
    ]);
    clock.advance(JOBS_MIN_INTERVAL_MS);
    set([jobs[2] as JobReading, job("sleep", { type: "bash", label: "x", command: "x" })]);
    await observe();
    assert.deepEqual(
      sent[1]?.jobs.map((item) => item.jobId),
      ["job-3", "job-4"],
      "a job keeps its id, a new one takes the next",
    );
    assert.equal(validateJobs(sent[1]), true, JSON.stringify(validateJobs.errors));
  });

  it("report an ended job once, with its outcome and end time, then no more", async () => {
    const { sent, observe, set, clock } = reportsWith();
    set([job("j1")]);
    await observe();
    clock.advance(JOBS_MIN_INTERVAL_MS);
    set([job("j1", { status: "completed", endTime: START + 4_000 })]);
    await observe();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]?.jobs[0], {
      jobId: "job-1",
      kind: "agent",
      title: "0-Explore",
      state: "done",
      startedAt: "2026-12-01T10:00:00.000Z",
      endedAt: "2026-12-01T10:00:04.000Z",
      revision: 2,
    });
    assert.equal(validateJobs(sent[1]), true, JSON.stringify(validateJobs.errors));
    clock.advance(JOBS_MIN_INTERVAL_MS);
    await observe();
    clock.advance(JOBS_HEARTBEAT_MS * 2);
    await observe();
    assert.equal(sent.length, 2);
  });

  it("map failed and cancelled to failed and stopped", async () => {
    const { sent, observe, set } = reportsWith();
    set([
      job("a", { status: "failed", endTime: START + 1 }),
      job("b", { status: "cancelled", endTime: START + 2 }),
    ]);
    await observe();
    assert.deepEqual(
      sent[0]?.jobs.map((item) => item.state),
      ["failed", "stopped"],
    );
  });

  it("send nothing again while nothing changed, before the heartbeat", async () => {
    const { sent, observe, set, clock } = reportsWith();
    set([job("j1")]);
    await observe();
    clock.advance(JOBS_MIN_INTERVAL_MS);
    await observe();
    assert.equal(sent.length, 1);
  });

  it("repeat the running jobs with the same revision after the heartbeat, by itself", async () => {
    const { sent, observe, set, clock } = reportsWith();
    set([job("j1")]);
    await observe();
    clock.advance(JOBS_HEARTBEAT_MS);
    await flush();
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.jobs[0]?.revision, 1);
  });

  it("send no heartbeat when nothing runs", async () => {
    const { observe, clock } = reportsWith();
    await observe();
    assert.equal(clock.pending(), 0);
  });

  it("hold a change that comes sooner than the minimum interval and send it then", async () => {
    const { sent, observe, set, clock } = reportsWith();
    set([job("j1")]);
    await observe();
    set([job("j1"), job("j2")]);
    await observe();
    assert.equal(sent.length, 1);
    clock.advance(JOBS_MIN_INTERVAL_MS);
    await flush();
    assert.equal(sent.length, 2);
    assert.deepEqual(
      sent[1]?.jobs.map((item) => item.jobId),
      ["job-1", "job-2"],
    );
  });

  it("leave a running job out when Oh My Pi no longer lists it, so the service can close it", async () => {
    const { sent, observe, set, clock } = reportsWith();
    set([job("j1"), job("j2")]);
    await observe();
    clock.advance(JOBS_MIN_INTERVAL_MS);
    set([job("j2")]);
    await observe();
    assert.deepEqual(
      sent[1]?.jobs.map((item) => item.jobId),
      ["job-2"],
    );
  });

  it("nest a job under the job of the subagent that owns it", async () => {
    const { sent, observe, set } = reportsWith();
    set([
      job("j1", { agentId: "0-Explore", ownerId: "Main" }),
      job("j2", { type: "bash", label: "x", ownerId: "0-Explore" }),
    ]);
    await observe();
    assert.equal(sent[0]?.jobs[0]?.parentJobId, undefined);
    assert.equal(sent[0]?.jobs[1]?.parentJobId, "job-1");
    assert.equal(validateJobs(sent[0]), true, JSON.stringify(validateJobs.errors));
  });

  it("keep at most 50 jobs, the running ones first, and an id the service accepts", async () => {
    const { sent, observe, set } = reportsWith();
    const many = Array.from({ length: 60 }, (_, index) => job(`job-${index}`));
    set([
      job("done", { status: "completed", endTime: START + 1 }),
      ...many,
      job("an id with spaces and ? marks that is also far too long to be kept as it is, really"),
    ]);
    await observe();
    const jobs = sent[0]?.jobs ?? [];
    assert.equal(jobs.length, 50);
    assert.equal(
      jobs.every((item) => item.state === "running"),
      true,
    );
    assert.equal(
      jobs.every((item) => /^[A-Za-z0-9_.:-]{1,64}$/.test(item.jobId)),
      true,
    );
    assert.equal(validateJobs(sent[0]), true, JSON.stringify(validateJobs.errors));
  });

  it("hide a secret an intent holds and cut a long title", async () => {
    const { sent, observe, set } = reportsWith();
    set([
      job("j1", {
        type: "bash",
        label: "x",
        intent: `Call the api with Authorization: Bearer sk-abcdefghijklmnop ${"word ".repeat(80)}`,
      }),
    ]);
    await observe();
    const title = sent[0]?.jobs[0]?.title ?? "";
    assert.equal(title.includes("sk-abcdefghijklmnop"), false);
    assert.ok([...title].length <= 160);
    assert.equal(validateJobs(sent[0]), true, JSON.stringify(validateJobs.errors));
  });

  it("send nothing when Oh My Pi lists no jobs at all", async () => {
    const { sent, observe, set } = reportsWith();
    set(undefined);
    await observe();
    assert.deepEqual(sent, []);
  });

  it("send again when asked to, and after a reset as a first report", async () => {
    const { sent, observe, set, reports, clock } = reportsWith();
    set([job("j1")]);
    await observe();
    clock.advance(JOBS_MIN_INTERVAL_MS);
    reports.reset();
    await observe();
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.jobs[0]?.revision, 1);
  });

  it("log a refused report once and send the same news again at the next reading", async () => {
    const { sent, observe, set, logs, clock } = reportsWith({ refuse: 2 });
    set([job("j1")]);
    await observe();
    clock.advance(JOBS_MIN_INTERVAL_MS);
    await observe();
    clock.advance(JOBS_MIN_INTERVAL_MS);
    await observe();
    assert.equal(logs.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.jobs[0]?.revision, 1);
  });
});

describe("reading the jobs from Oh My Pi", () => {
  const snapshot = {
    running: [job("a")],
    recent: [job("a"), job("b", { status: "completed", endTime: START + 1 })],
    delivery: {},
  };

  it("takes the running jobs and the recent ones once each, with the full command beside the label", () => {
    const ctx = { getAsyncJobSnapshot: () => snapshot };
    assert.deepEqual(
      readJobs(ctx)?.map((item) => [item.id, item.status]),
      [
        ["a", "running"],
        ["b", "completed"],
      ],
    );
  });

  it("gives nothing without the method, without a snapshot, or when it throws", () => {
    assert.equal(readJobs({}), undefined);
    assert.equal(readJobs({ getAsyncJobSnapshot: () => null }), undefined);
    assert.equal(
      readJobs({
        getAsyncJobSnapshot: () => {
          throw new Error("x");
        },
      }),
      undefined,
    );
    assert.equal(readJobs(undefined), undefined);
  });

  it("skips rows that are not jobs", () => {
    const ctx = {
      getAsyncJobSnapshot: () => ({
        running: [null, { id: 3 }, job("ok"), { id: "x", type: "other", status: "running" }],
        recent: [],
      }),
    };
    assert.deepEqual(
      readJobs(ctx)?.map((item) => item.id),
      ["ok"],
    );
  });
});

/** An adapter that takes job reports (unless `jobs` is false) and yields nothing. */
function jobsAdapter(options: { jobs?: boolean; start?: boolean } = {}) {
  const reports: OutboundJobs[] = [];
  const starts: AgentStart[] = [];
  const adapter: ChannelAdapter = {
    async *receive(signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
    reply: async () => undefined,
    ...(options.jobs === false
      ? {}
      : {
          jobs: async (report: OutboundJobs) => {
            reports.push(report);
          },
        }),
    ...(options.start === true
      ? {
          start: async (info: AgentStart) => {
            starts.push(info);
          },
        }
      : {}),
  };
  return { adapter, reports, starts };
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

/** A context whose snapshot is `rows()`; `agent` says which agent the session is. */
const ctxWith = (rows: () => JobReading[], agent?: { kind: "main" | "sub" }) =>
  Object.assign(
    fakeContext(),
    {
      getAsyncJobSnapshot: () => ({ running: rows(), recent: [], delivery: {} }),
    },
    agent === undefined ? {} : { agent },
  );

describe("job reports in the extension", () => {
  it("report at the start of the session and when a tool ends, with what Oh My Pi lists", async () => {
    const { adapter, reports } = jobsAdapter();
    const { pi, clock } = startExtension(adapter);
    let rows: JobReading[] = [];
    const ctx = ctxWith(() => rows, { kind: "main" });
    pi.lifecycle("session_start", ctx);
    await flush();
    rows = [job("j1")];
    clock.advance(JOBS_MIN_INTERVAL_MS);
    pi.lifecycle("tool_execution_end", ctx, { toolCallId: "t1", toolName: "task" });
    await flush();
    assert.deepEqual(
      reports.map((report) => report.jobs.length),
      [0, 1],
    );
  });

  it("also read at the start and the end of a run and at the end of a turn", async () => {
    const { adapter, reports } = jobsAdapter();
    const { pi, clock } = startExtension(adapter);
    let rows: JobReading[] = [];
    const ctx = ctxWith(() => rows);
    pi.lifecycle("session_start", ctx);
    for (const name of ["agent_start", "turn_end", "agent_end"] as const) {
      rows = [...rows, job(`j-${name}`)];
      clock.advance(JOBS_MIN_INTERVAL_MS);
      pi.lifecycle(name, ctx);
      await flush();
    }
    assert.deepEqual(
      reports.map((report) => report.jobs.length),
      [0, 1, 2, 3],
    );
  });

  it("report nothing from a subagent session", async () => {
    const { adapter, reports } = jobsAdapter();
    const { pi } = startExtension(adapter);
    pi.lifecycle(
      "session_start",
      ctxWith(() => [job("j1")], { kind: "sub" }),
    );
    await flush();
    assert.deepEqual(reports, []);
  });

  it("start over after a session switch", async () => {
    const { adapter, reports } = jobsAdapter();
    const { pi, clock } = startExtension(adapter);
    const ctx = ctxWith(() => [job("j1")]);
    pi.lifecycle("session_start", ctx);
    clock.advance(JOBS_MIN_INTERVAL_MS);
    pi.lifecycle("session_switch", ctx);
    await flush();
    assert.equal(reports.length, 2);
  });

  it("read nothing and send nothing to an adapter without the jobs method", async () => {
    let reads = 0;
    const { adapter, reports } = jobsAdapter({ jobs: false });
    const { pi, logs } = startExtension(adapter);
    const ctx = ctxWith(() => {
      reads += 1;
      return [job("j1")];
    });
    pi.lifecycle("session_start", ctx);
    pi.lifecycle("turn_end", ctx);
    await flush();
    assert.equal(reads, 0);
    assert.deepEqual(reports, []);
    assert.deepEqual(logs, []);
  });

  it("send nothing with reports.jobs false", async () => {
    const { adapter, reports } = jobsAdapter();
    const off = { ...config, reports: { ...config.reports, jobs: false } };
    const { pi } = startExtension(adapter, off);
    pi.lifecycle(
      "session_start",
      ctxWith(() => [job("j1")]),
    );
    await flush();
    assert.deepEqual(reports, []);
  });

  it("declares jobs in accepts only for an adapter that takes them and when reports.jobs is not false", async () => {
    const accepted = async (adapter: ChannelAdapter, settings = config) => {
      const { pi } = startExtension(adapter, settings);
      pi.lifecycle("session_start", fakeContext());
      await flush();
    };
    const on = jobsAdapter({ start: true });
    await accepted(on.adapter);
    assert.deepEqual(on.starts[0]?.accepts, ["jobs"]);
    const without = jobsAdapter({ start: true, jobs: false });
    await accepted(without.adapter);
    assert.equal(without.starts[0]?.accepts, undefined);
    const off = jobsAdapter({ start: true });
    await accepted(off.adapter, { ...config, reports: { ...config.reports, jobs: false } });
    assert.equal(off.starts[0]?.accepts, undefined);
  });
});
