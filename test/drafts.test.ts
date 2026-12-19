import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ChannelAdapter } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import { DraftReports } from "../src/drafts.js";
import { createChannelExtension, REPLY_TOOL_NAME } from "../src/extension.js";
import { DRAFT_ID_PATTERN, type DraftReport, type OutboundReply } from "../src/protocol.js";
import { ReplyArgumentsReader } from "../src/reply-arguments.js";
import { fakeContext, fakePi, flush } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });
const plain = { ...config, replies: { ...config.replies, plainText: true } };

const validate = new Ajv2020({ strict: true, allErrors: true }).compile(
  JSON.parse(
    readFileSync(new URL("../schema/draft.schema.json", import.meta.url), "utf8"),
  ) as object,
);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** True when the text has no half of a surrogate pair. */
function wellFormed(text: string): boolean {
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(at + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      at += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Feeds the JSON in pieces of `size` units and returns each piece of text given out. */
function readInPieces(json: string, size: number) {
  const reader = new ReplyArgumentsReader();
  const out: string[] = [];
  for (let at = 0; at < json.length; at += size) {
    out.push(reader.feed(json.slice(at, at + size)));
  }
  return { reader, out };
}

describe("reading the arguments of a reply call while they are written", () => {
  const args = {
    question: { text: "nested, not the answer", options: ["a"] },
    messageId: "m1",
    text: 'Line one\nquote " back \\ slash, tab\t, é, emoji 😀, escaped   end',
    images: [{ path: "/tmp/x.png", alt: "text: no" }],
  };

  it("gives out the text and the messageId whatever the size of the pieces", () => {
    // JSON.stringify writes the emoji raw; the second form writes every non-ASCII unit as \uXXXX.
    const forms = [
      JSON.stringify(args),
      JSON.stringify(args).replace(
        /[\u007f-￿]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
      JSON.stringify(args, null, 2),
    ];
    for (const json of forms) {
      for (const size of [1, 2, 3, 5, 7, 64, json.length]) {
        const { reader, out } = readInPieces(json, size);
        assert.equal(out.join(""), args.text, `size ${size}`);
        assert.equal(reader.messageId, "m1");
        assert.equal(reader.textEnded, true);
        assert.equal(reader.failed, false);
        for (const piece of out) {
          assert.ok(wellFormed(piece), `half a pair in ${JSON.stringify(piece)}`);
        }
      }
    }
  });

  it("never gives out half an escape", () => {
    const reader = new ReplyArgumentsReader();
    assert.equal(reader.feed('{"text":"a\\'), "a");
    assert.equal(reader.feed("u00"), "");
    assert.equal(reader.feed("e9\\ud83d"), "é");
    assert.equal(reader.feed("\\ude00"), "😀");
    assert.equal(reader.feed('"'), "");
    assert.equal(reader.textEnded, true);
  });

  it("turns a lone half of a pair into a replacement character", () => {
    const reader = new ReplyArgumentsReader();
    assert.equal(reader.feed('{"text":"\\ud83dx\\ude00"}'), "�x�");
  });

  it("reads only the first text and messageId of the top-level object", () => {
    const json =
      '{"text":"first","nested":{"text":"no","messageId":"n"},"messageId":"m2","text":"x"}';
    const { reader, out } = readInPieces(json, 4);
    assert.equal(out.join(""), "first");
    assert.equal(reader.messageId, "m2");
  });

  it("skips a suggestion written before or after the text", () => {
    const before = { messageId: "m3", suggestion: 'Next: "text" too', text: "the answer" };
    const after = { text: "the answer", suggestion: "text", messageId: "m3" };
    for (const args of [before, after]) {
      const json = JSON.stringify(args);
      for (const size of [1, 3, json.length]) {
        const { reader, out } = readInPieces(json, size);
        assert.equal(out.join(""), "the answer", `size ${size}`);
        assert.equal(reader.messageId, "m3");
        assert.equal(reader.textEnded, true);
        assert.equal(reader.failed, false);
      }
    }
    // A call with only a suggestion gives out no text.
    const { reader, out } = readInPieces(JSON.stringify({ messageId: "m3", suggestion: "Yes" }), 2);
    assert.equal(out.join(""), "");
    assert.equal(reader.messageId, "m3");
    assert.equal(reader.textEnded, false);
  });

  it("stops at input that is not a JSON object", () => {
    for (const bad of ['"text"', "[1]", '{"text":"a\\q"}', '{"text":"\\u12G4"}']) {
      const reader = new ReplyArgumentsReader();
      reader.feed(bad);
      assert.equal(reader.failed, true, bad);
    }
  });
});

/** Drafts that report into a list. `open` says which messages can still be answered. */
function drafts(
  options: {
    open?: string[];
    send?: (report: DraftReport) => Promise<void>;
    fromText?: boolean;
    maxLength?: number;
  } = {},
) {
  const sent: DraftReport[] = [];
  const logs: string[] = [];
  const open = new Set(options.open ?? ["m1"]);
  let ids = 0;
  const reports = new DraftReports({
    send: async (report) => {
      await options.send?.(report);
      sent.push(report);
    },
    conversationOfOpen: (id) => (open.has(id) ? "c1" : undefined),
    log: (line) => logs.push(line),
    replyTool: "reply",
    maxLength: options.maxLength ?? 100_000,
    fromText: options.fromText ?? false,
    newId: () => `draft-${++ids}`,
    now: () => new Date("2026-12-01T10:00:00.000Z"),
    intervalMs: 5,
  });
  const taken = (id = "m1") =>
    reports.heard({
      role: "user",
      content: [{ type: "text", text: `<channel-message messageId="${id}">hi</channel-message>` }],
    });
  const partial = (index: number, name: string) => ({
    content: Object.assign([], {
      [index]: { type: "toolCall", id: `call-${index}`, name, arguments: {} },
    }),
  });
  /** A tool call written in the given pieces of JSON. */
  const call = (index: number, name: string, ...pieces: string[]) => {
    reports.update({ type: "toolcall_start", contentIndex: index, partial: partial(index, name) });
    for (const delta of pieces) {
      reports.update({
        type: "toolcall_delta",
        contentIndex: index,
        delta,
        partial: partial(index, name),
      });
    }
  };
  const callEnd = (index: number) => reports.update({ type: "toolcall_end", contentIndex: index });
  const text = (index: number, ...pieces: string[]) => {
    reports.update({ type: "text_start", contentIndex: index });
    for (const delta of pieces) {
      reports.update({ type: "text_delta", contentIndex: index, delta });
    }
  };
  const answerStarts = () => reports.heard({ role: "assistant", content: [] });
  const answerEnds = () => reports.ended({ role: "assistant", content: [] });
  const said = (draftId: string) =>
    sent
      .filter((report) => report.draftId === draftId)
      .map((report) => report.text)
      .join("");
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) {
      await sleep(10);
      await flush();
    }
  };
  return {
    reports,
    sent,
    logs,
    open,
    taken,
    call,
    callEnd,
    text,
    answerStarts,
    answerEnds,
    said,
    settle,
  };
}

describe("drafts of a reply call", () => {
  it("report the text of the call as it is written, under one draftId, the last report final", async () => {
    const d = drafts();
    d.taken();
    d.answerStarts();
    d.call(0, "reply", '{"messageId":"m1","te', 'xt":"The build ', "fails because ");
    await d.settle();
    d.call(0, "reply", 'the cache is old."}');
    d.callEnd(0);
    await d.settle();
    assert.equal(d.said("draft-1"), "The build fails because the cache is old.");
    assert.ok(d.sent.length >= 2, "the text left in more than one piece");
    assert.deepEqual(
      d.sent.map((report) => report.seq),
      d.sent.map((_report, at) => at),
    );
    assert.deepEqual(
      d.sent.map((report) => report.final),
      d.sent.map((_report, at) => at === d.sent.length - 1),
    );
    for (const report of d.sent) {
      assert.equal(validate(report), true, JSON.stringify(validate.errors));
      assert.equal(report.conversationId, "c1");
      assert.equal(report.messageId, "m1");
      assert.equal(report.replyTo, "m1");
      assert.match(report.draftId, DRAFT_ID_PATTERN);
      assert.equal(report.at, "2026-12-01T10:00:00.000Z");
    }
  });

  it("hold the text written before the messageId, and say it once the message is known", async () => {
    const d = drafts();
    d.call(0, "reply", '{"text":"Early words ', 'and more", "messageId":', '"m1"}');
    d.callEnd(0);
    await d.settle();
    assert.equal(d.said("draft-1"), "Early words and more");
    assert.equal(d.sent.at(-1)?.final, true);
  });

  it("say nothing for another tool, an unknown message, or arguments that are not JSON", async () => {
    const d = drafts();
    d.call(0, "read", '{"messageId":"m1","text":"not a reply"}');
    d.call(1, "reply", '{"messageId":"m9","text":"to nobody"}');
    d.call(2, "reply", "<call>text</call>");
    d.callEnd(0);
    d.callEnd(1);
    d.callEnd(2);
    await d.settle();
    assert.deepEqual(d.sent, []);
  });

  it("give each call its own draftId", async () => {
    const d = drafts({ open: ["m1", "m2"] });
    d.call(0, "reply", '{"messageId":"m1","text":"one"}');
    d.call(1, "reply", '{"messageId":"m2","text":"two"}');
    d.callEnd(0);
    d.callEnd(1);
    await d.settle();
    assert.equal(d.said("draft-1"), "one");
    assert.equal(d.said("draft-2"), "two");
    assert.equal(d.sent.find((report) => report.draftId === "draft-2")?.replyTo, "m2");
  });

  it("hide secrets, also when the name and the value come in different pieces", async () => {
    const d = drafts();
    d.call(
      0,
      "reply",
      '{"messageId":"m1","text":"Use password: ',
      "hunter2-very-secret",
      ' to log in."}',
    );
    await d.settle();
    d.callEnd(0);
    await d.settle();
    const text = d.said("draft-1");
    assert.doesNotMatch(text, /hunter2/);
    assert.match(text, /\[hidden\]/);
  });

  it("never say more than the reply limit", async () => {
    const d = drafts({ maxLength: 200 });
    const long = "word ".repeat(100);
    d.call(0, "reply", `{"messageId":"m1","text":"${long}`);
    await d.settle();
    d.call(0, "reply", `${long}"}`);
    d.callEnd(0);
    await d.settle();
    const text = d.said("draft-1");
    assert.ok(text.length <= 200, `${text.length} characters`);
    assert.ok(text.length >= 150, "the start is said");
    assert.equal(d.sent.at(-1)?.final, true);
  });
});

describe("drafts of the plain text", () => {
  it("are off unless asked for", async () => {
    const d = drafts();
    d.taken();
    d.answerStarts();
    d.text(0, "An answer.");
    d.answerEnds();
    await d.settle();
    assert.deepEqual(d.sent, []);
  });

  it("report the answer of the newest open message, its blocks joined by a line break", async () => {
    const d = drafts({ fromText: true, open: ["m1", "m2"] });
    d.taken("m1");
    d.taken("m2");
    d.answerStarts();
    d.text(0, "  \n", "First block.");
    await d.settle();
    d.text(2, "Second block.");
    d.answerEnds();
    await d.settle();
    assert.equal(d.said("draft-1"), "First block.\nSecond block.");
    assert.ok(d.sent.every((report) => report.replyTo === "m2"));
    assert.equal(d.sent.at(-1)?.final, true);
  });

  it("start a new draftId when the text before a tool call is abandoned", async () => {
    const d = drafts({ fromText: true });
    d.taken();
    d.answerStarts();
    d.text(0, "Let me look at the log first.");
    d.call(1, "read", '{"path":"log.txt"}');
    d.callEnd(1);
    d.answerEnds();
    d.answerStarts();
    d.text(0, "The log shows a timeout.");
    d.answerEnds();
    await d.settle();
    assert.equal(d.said("draft-1"), "Let me look at the log first.");
    assert.equal(d.said("draft-2"), "The log shows a timeout.");
    const finals = d.sent.filter((report) => report.final).map((report) => report.draftId);
    assert.deepEqual(finals, ["draft-1", "draft-2"]);
  });

  it("say nothing after a prompt typed at the terminal", async () => {
    const d = drafts({ fromText: true });
    d.taken();
    d.reports.heard({ role: "user", content: "a person types here" });
    d.answerStarts();
    d.text(0, "For the terminal.");
    d.answerEnds();
    await d.settle();
    assert.deepEqual(d.sent, []);
  });

  it("start again when Oh My Pi starts the answer again", async () => {
    const d = drafts({ fromText: true });
    d.taken();
    d.answerStarts();
    d.text(0, "First try");
    d.reports.update({ type: "start", partial: { content: [] } });
    d.text(0, "Second try");
    d.answerEnds();
    await d.settle();
    assert.equal(d.said("draft-1"), "First try");
    assert.equal(d.said("draft-2"), "Second try");
  });
});

describe("drafts and the adapter", () => {
  it("never throw, and log a refusal once", async () => {
    const d = drafts({
      send: async () => {
        throw new Error("refused");
      },
    });
    d.call(0, "reply", '{"messageId":"m1","text":"one ');
    await d.settle();
    d.call(0, "reply", 'two"}');
    d.callEnd(0);
    await d.settle();
    assert.equal(d.logs.filter((line) => line.includes("a draft was not reported")).length, 1);
  });

  it("keep the text of a slow adapter and send it later, without a hole", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const d = drafts({ send: () => gate });
    d.call(0, "reply", '{"messageId":"m1","text":"');
    for (let i = 0; i < 60; i += 1) {
      d.call(0, "reply", `piece ${i} `);
      await sleep(6);
    }
    d.call(0, "reply", 'end"}');
    d.callEnd(0);
    release();
    await d.settle();
    const expected = `${Array.from({ length: 60 }, (_, i) => `piece ${i} `).join("")}end`;
    assert.equal(d.said("draft-1"), expected);
  });

  it("send nothing about a message once its reply or failure report has left", async () => {
    const d = drafts();
    d.call(0, "reply", '{"messageId":"m1","text":"before ');
    d.reports.stop("m1");
    d.call(0, "reply", 'after"}');
    d.callEnd(0);
    await d.settle();
    assert.deepEqual(d.sent, []);
    const late = drafts();
    late.call(0, "reply", '{"messageId":"m1","text":"queued"}');
    late.callEnd(0);
    late.open.delete("m1");
    await late.settle();
    assert.deepEqual(late.sent, []);
  });

  it("drop everything when the session moves on", async () => {
    const d = drafts({ fromText: true });
    d.taken();
    d.answerStarts();
    d.text(0, "Half an answer");
    d.reports.reset();
    d.answerEnds();
    await d.settle();
    assert.deepEqual(d.sent, []);
  });
});

/** An adapter that yields one message and records drafts and replies, in order. */
function adapterWith(
  options: { hook?: boolean; draft?: (report: DraftReport) => Promise<void> } = {},
) {
  const drafted: DraftReport[] = [];
  const replies: OutboundReply[] = [];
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
      replies.push(reply);
      calls.push(`reply ${reply.replyTo}`);
    },
    failure: async (failure) => {
      calls.push(`failure ${failure.replyTo}`);
    },
    ...(options.hook === false
      ? {}
      : {
          draft: async (report: DraftReport) => {
            await options.draft?.(report);
            drafted.push(report);
            calls.push(`draft ${report.replyTo}${report.final ? " final" : ""}`);
          },
        }),
  };
  return { adapter, drafted, replies, calls };
}

async function start(adapter: ChannelAdapter, settings = config) {
  const pi = fakePi();
  const logs: string[] = [];
  createChannelExtension({
    config: settings,
    adapter,
    log: (line) => logs.push(line),
    wait: async () => undefined,
  })(pi.api);
  pi.lifecycle("session_start");
  await flush();
  await flush();
  const prompt = () => pi.sent[0]?.content ?? "";
  const user = () => ({ role: "user", content: [{ type: "text", text: prompt() }] });
  const emit = (event: object) =>
    pi.lifecycle("message_update", fakeContext(), { assistantMessageEvent: event });
  return { pi, logs, prompt, user, emit };
}

describe("drafts in the extension", () => {
  it("come from the reply call while it is written, and the reply is sent unchanged", async () => {
    const { adapter, drafted, replies } = adapterWith();
    const { pi, user, emit } = await start(adapter);
    pi.lifecycle("message_start", fakeContext(), { message: user() });
    pi.lifecycle("message_start", fakeContext(), { message: { role: "assistant", content: [] } });
    const partial = {
      content: [{ type: "toolCall", id: "t1", name: REPLY_TOOL_NAME, arguments: {} }],
    };
    emit({ type: "toolcall_start", contentIndex: 0, partial });
    emit({
      type: "toolcall_delta",
      contentIndex: 0,
      delta: '{"messageId":"m1","text":"All ',
      partial,
    });
    await sleep(600);
    emit({ type: "toolcall_delta", contentIndex: 0, delta: 'done."}', partial });
    emit({ type: "toolcall_end", contentIndex: 0, partial });
    pi.lifecycle("message_end", fakeContext(), { message: { role: "assistant", content: [] } });
    await pi
      .tool(REPLY_TOOL_NAME)
      .execute("t1", { messageId: "m1", text: "All done." }, undefined, undefined, fakeContext());
    await flush();
    assert.equal(drafted.map((report) => report.text).join(""), "All done.");
    assert.equal(drafted.at(-1)?.final, true);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.text, "All done.");
  });

  it("come from the plain text with replies.plainText, and the final text is the reply", async () => {
    const { adapter, drafted, replies, calls } = adapterWith();
    const { pi, prompt, user, emit } = await start(adapter, plain);
    assert.match(prompt(), /write the answer as your plain text reply/);
    assert.match(pi.tool(REPLY_TOOL_NAME).description ?? "", /answer with plain text instead/);
    pi.lifecycle("message_start", fakeContext(), { message: user() });
    pi.lifecycle("message_start", fakeContext(), { message: { role: "assistant", content: [] } });
    emit({ type: "text_start", contentIndex: 0 });
    emit({ type: "text_delta", contentIndex: 0, delta: "The answer " });
    emit({ type: "text_delta", contentIndex: 0, delta: "is 42." });
    emit({ type: "text_end", contentIndex: 0 });
    const answer = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "The answer is 42." }],
    };
    pi.lifecycle("message_end", fakeContext(), { message: answer });
    await flush();
    pi.lifecycle("agent_end", fakeContext(), { messages: [user(), answer] });
    for (let i = 0; i < 5; i += 1) await flush();
    assert.equal(drafted.map((report) => report.text).join(""), "The answer is 42.");
    assert.equal(replies[0]?.text, "The answer is 42.");
    assert.deepEqual(calls, ["draft m1 final", "reply m1"]);
  });

  it("never hold back or change the reply, even when the adapter hangs or fails on drafts", async () => {
    for (const draft of [
      () => new Promise<void>(() => undefined),
      async () => {
        throw new Error("down");
      },
    ]) {
      const { adapter, replies } = adapterWith({ draft });
      const { pi, user, emit } = await start(adapter, plain);
      pi.lifecycle("message_start", fakeContext(), { message: user() });
      pi.lifecycle("message_start", fakeContext(), { message: { role: "assistant", content: [] } });
      emit({ type: "text_start", contentIndex: 0 });
      emit({ type: "text_delta", contentIndex: 0, delta: "Short answer." });
      const answer = {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Short answer." }],
      };
      pi.lifecycle("message_end", fakeContext(), { message: answer });
      pi.lifecycle("agent_end", fakeContext(), { messages: [user(), answer] });
      for (let i = 0; i < 5; i += 1) await flush();
      assert.deepEqual(
        replies.map((reply) => reply.text),
        ["Short answer."],
      );
    }
  });

  it("are off when the configuration says so, and without the hook", async () => {
    const off = { ...config, reports: { ...config.reports, drafts: false } };
    const configured = await start(adapterWith().adapter, off);
    assert.equal(configured.pi.listensTo("message_end"), false);
    const without = await start(adapterWith({ hook: false }).adapter);
    assert.equal(without.pi.listensTo("message_end"), false);
    const on = await start(adapterWith().adapter);
    assert.equal(on.pi.listensTo("message_end"), true);
  });

  it("leave the prompt and the reply tool as they were without replies.plainText", async () => {
    const { pi, prompt } = await start(adapterWith({ hook: false }).adapter);
    assert.match(prompt(), /To answer, call the reply tool with this messageId\./);
    assert.doesNotMatch(prompt(), /plain text/);
    assert.doesNotMatch(pi.tool(REPLY_TOOL_NAME).description ?? "", /plain text/);
  });
});
