import { type SetTimer, withTimeout } from "./context.js";
import {
  buildJobs,
  JOB_TITLE_MAX_LENGTH,
  JOBS_MAX,
  type JobKind,
  type JobReport,
  type JobState,
  type OutboundJobs,
} from "./protocol.js";
import { activityText } from "./redact.js";

/** Reports leave at most this often: a service takes a limited number of them. */
export const JOBS_MIN_INTERVAL_MS = 5_000;
/** While a job runs, the list is repeated this often, so the service knows the agent is alive. */
export const JOBS_HEARTBEAT_MS = 30_000;
/** A report that takes longer counts as refused. */
export const JOBS_TIMEOUT_MS = 5_000;

const KINDS: Readonly<Record<string, JobKind>> = {
  task: "agent",
  bash: "command",
  eval: "command",
};
const STATES: Readonly<Record<string, JobState>> = {
  running: "running",
  completed: "done",
  failed: "failed",
  cancelled: "stopped",
};

/** One job of Oh My Pi, as its snapshot lists it. Only what is needed; the rest is never read. */
export interface JobReading {
  readonly id: string;
  /** `task` (a subagent), `bash` or `eval`. */
  readonly type: string;
  /** `running`, `completed`, `failed` or `cancelled`. */
  readonly status: string;
  /** The name of a subagent, or the command line of a command: the latter is never sent. */
  readonly label: string;
  readonly intent?: string | undefined;
  /** The full command line of a command: it is only used to take it out of the intent. */
  readonly command?: string | undefined;
  readonly startTime: number;
  readonly endTime?: number | undefined;
  /** The agent that started the job, and the subagent the job runs. */
  readonly ownerId?: string | undefined;
  readonly agentId?: string | undefined;
}

/**
 * The background jobs of the session, from an Oh My Pi extension context: the running ones and
 * the few that ended last, each once. Undefined when Oh My Pi gives no list (no method, no answer).
 * Rows that are not jobs of a known type are left out. Nothing is made up.
 */
export function readJobs(ctx: unknown): JobReading[] | undefined {
  if (!isRecord(ctx) || typeof ctx.getAsyncJobSnapshot !== "function") {
    return undefined;
  }
  let snapshot: unknown;
  try {
    snapshot = (ctx.getAsyncJobSnapshot as () => unknown)();
  } catch {
    return undefined;
  }
  if (!isRecord(snapshot)) {
    return undefined;
  }
  const seen = new Set<string>();
  const jobs: JobReading[] = [];
  for (const row of [...list(snapshot.running), ...list(snapshot.recent)]) {
    const job = readRow(row);
    if (job !== undefined && !seen.has(job.id)) {
      seen.add(job.id);
      jobs.push(job);
    }
  }
  return jobs;
}

function readRow(row: unknown): JobReading | undefined {
  if (
    !isRecord(row) ||
    typeof row.id !== "string" ||
    row.id === "" ||
    typeof row.type !== "string" ||
    !(row.type in KINDS) ||
    typeof row.status !== "string" ||
    !(row.status in STATES) ||
    typeof row.startTime !== "number" ||
    !Number.isFinite(row.startTime)
  ) {
    return undefined;
  }
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    label: typeof row.label === "string" ? row.label : "",
    intent: typeof row.intent === "string" ? row.intent : undefined,
    command: typeof row.command === "string" ? row.command : undefined,
    startTime: row.startTime,
    endTime:
      typeof row.endTime === "number" && Number.isFinite(row.endTime) ? row.endTime : undefined,
    ownerId: typeof row.ownerId === "string" ? row.ownerId : undefined,
    agentId: typeof row.agentId === "string" ? row.agentId : undefined,
  };
}

/**
 * The title of a job. A subagent is named by its label (its name). A command is only called
 * `command`, with the intent the model stated for it: its own text is never used, and what of it
 * the intent quotes is taken out.
 */
function titleOf(job: JobReading, kind: JobKind): string {
  const name = kind === "agent" ? job.label : "command";
  const quoted =
    kind === "agent" ? [] : [job.command ?? "", job.label].filter((text) => text !== "");
  const text = activityText(name === "" ? "agent" : name, job.intent, quoted);
  const symbols = [...text];
  return symbols.length <= JOB_TITLE_MAX_LENGTH
    ? text
    : `${symbols.slice(0, JOB_TITLE_MAX_LENGTH - 1).join("")}…`;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export interface JobReportsOptions {
  readonly send: (report: OutboundJobs) => Promise<void>;
  /** The open conversation, undefined when none is open. */
  readonly conversation: () => string | undefined;
  readonly now: () => Date;
  readonly timer: SetTimer;
  readonly log: (line: string) => void;
}

interface Known {
  readonly state: JobState;
  readonly title: string;
  readonly revision: number;
}

/**
 * Reports the subagents and background commands of the session (docs/protocol.md, section 18).
 * Each report is the complete list: the jobs that run, and those that ended since the last one.
 * The first reading is sent even when the list is empty; after it only a change is sent, at most
 * once every JOBS_MIN_INTERVAL_MS (a change that comes sooner is held and read again when due),
 * and, while a job runs, the same list again every JOBS_HEARTBEAT_MS. Reports leave one at a
 * time. A report that is not accepted is logged once and its news go out with the next one.
 */
export class JobReports {
  readonly #options: JobReportsOptions;
  /** What the service has been told, so only a change is sent. Forgotten when a report fails. */
  #reported = new Map<string, Known>();
  /** The last revision of each job: it never goes back, whatever the service accepted. */
  #revisions = new Map<string, Known>();
  /**
   * The id sent for each job of Oh My Pi. Its own id is never sent: Oh My Pi names a background
   * command after its command line (`./scripts/deploy.sh` runs as `deploy`).
   */
  #ids = new Map<string, string>();
  #nextId = 1;
  #first = true;
  #lastAt: number | undefined;
  #latest: (() => JobReading[] | undefined) | undefined;
  #cancel: (() => void) | undefined;
  #queue: Promise<void> = Promise.resolve();
  #refusedLogged = false;

  constructor(options: JobReportsOptions) {
    this.#options = options;
  }

  /** `read` gives the jobs of Oh My Pi now; it is called again when a held change is due. */
  observe(read: () => JobReading[] | undefined, options: { force?: boolean } = {}): void {
    this.#latest = read;
    const readings = read();
    if (readings === undefined) {
      return;
    }
    const now = this.#options.now().getTime();
    const jobs = this.#reports(readings);
    const ids = new Set(jobs.map((job) => job.jobId));
    const running = jobs.filter((job) => job.state === "running");
    const fresh = jobs.filter((job) => !this.#same(job));
    const vanished = [...this.#reported].some(
      ([id, known]) => known.state === "running" && !ids.has(id),
    );
    const changed = this.#first || options.force === true || fresh.length > 0 || vanished;
    const last = this.#lastAt;
    const heartbeatDue = last === undefined ? now : last + JOBS_HEARTBEAT_MS;
    if (!changed && (running.length === 0 || now < heartbeatDue)) {
      this.#arm(running.length > 0 ? heartbeatDue - now : undefined);
      return;
    }
    if (changed && last !== undefined && now < last + JOBS_MIN_INTERVAL_MS) {
      this.#arm(last + JOBS_MIN_INTERVAL_MS - now);
      return;
    }
    // The running jobs always, and what ended or changed since the service heard of it.
    const listed = jobs.filter((job) => job.state === "running" || !this.#same(job));
    this.#send(listed.slice(0, JOBS_MAX), ids, now);
  }

  /** A new session: the next reading is a first one. */
  reset(): void {
    this.#arm(undefined);
    this.#reported = new Map();
    this.#revisions = new Map();
    this.#ids = new Map();
    this.#first = true;
    this.#lastAt = undefined;
  }

  /** The id sent for a job: `job-` and a number, the same while Oh My Pi lists the job. */
  #idOf(own: string): string {
    let id = this.#ids.get(own);
    if (id === undefined) {
      id = `job-${this.#nextId}`;
      this.#nextId += 1;
      this.#ids.set(own, id);
    }
    return id;
  }

  /** The reports of the jobs of a reading, with their revisions. Running jobs come first. */
  #reports(readings: readonly JobReading[]): JobReport[] {
    const byAgent = new Map<string, string>();
    const ids = new Map<string, string>();
    for (const job of readings) {
      const id = this.#idOf(job.id);
      ids.set(job.id, id);
      if (job.agentId !== undefined) {
        byAgent.set(job.agentId, id);
      }
    }
    const reports = readings.map((job): JobReport => {
      const kind = KINDS[job.type] ?? "command";
      const state = STATES[job.status] ?? "running";
      const jobId = ids.get(job.id) ?? "job";
      const title = titleOf(job, kind);
      const parent = job.ownerId === undefined ? undefined : byAgent.get(job.ownerId);
      const before = this.#revisions.get(jobId);
      const revision =
        before === undefined
          ? 1
          : before.state === state && before.title === title
            ? before.revision
            : before.revision + 1;
      return {
        jobId,
        ...(parent === undefined || parent === jobId ? {} : { parentJobId: parent }),
        kind,
        title,
        state,
        startedAt: iso(job.startTime),
        ...(state === "running" || job.endTime === undefined ? {} : { endedAt: iso(job.endTime) }),
        revision,
      };
    });
    return [
      ...reports.filter((job) => job.state === "running"),
      ...reports.filter((job) => job.state !== "running"),
    ];
  }

  #same(job: JobReport): boolean {
    const known = this.#reported.get(job.jobId);
    return known !== undefined && known.state === job.state && known.title === job.title;
  }

  #send(listed: readonly JobReport[], open: ReadonlySet<string>, now: number): void {
    this.#first = false;
    this.#lastAt = now;
    for (const job of listed) {
      const known = { state: job.state, title: job.title, revision: job.revision };
      this.#reported.set(job.jobId, known);
      this.#revisions.set(job.jobId, known);
    }
    // What Oh My Pi no longer lists is forgotten, so the maps stay as small as its own list.
    for (const map of [this.#reported, this.#revisions]) {
      for (const id of [...map.keys()]) {
        if (!open.has(id)) {
          map.delete(id);
        }
      }
    }
    for (const [own, id] of [...this.#ids]) {
      if (!open.has(id)) {
        this.#ids.delete(own);
      }
    }
    this.#arm(listed.some((job) => job.state === "running") ? JOBS_HEARTBEAT_MS : undefined);
    const report = buildJobs(this.#options.conversation(), listed, new Date(now));
    this.#queue = this.#queue.then(async () => {
      try {
        await withTimeout(this.#options.send(report), JOBS_TIMEOUT_MS, this.#options.timer);
        this.#refusedLogged = false;
      } catch (error) {
        // The service did not hear it: what it did not hear is sent again at the next reading.
        this.#reported = new Map();
        if (!this.#refusedLogged) {
          this.#refusedLogged = true;
          this.#options.log(
            `a jobs report was not accepted (${error instanceof Error ? error.name : "unknown"})`,
          );
        }
      }
    });
  }

  /** Reads again after `ms`, replacing the timer that was set. */
  #arm(ms: number | undefined): void {
    this.#cancel?.();
    this.#cancel = undefined;
    if (ms !== undefined) {
      this.#cancel = this.#options.timer(ms, () => {
        this.#cancel = undefined;
        const latest = this.#latest;
        if (latest !== undefined) {
          this.observe(latest);
        }
      });
    }
  }
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
