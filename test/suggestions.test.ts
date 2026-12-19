import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelAdapter, ReplyReceipt } from "../src/adapter.js";
import { loadConfig } from "../src/config.js";
import {
  SUGGESTION_ALREADY_GIVEN,
  SUGGESTION_TOO_LATE,
  SUGGESTION_UNSUPPORTED,
} from "../src/dispatcher.js";
import {
  ALREADY_ANSWERED,
  createChannelExtension,
  REPLY_TOOL_NAME,
  SUGGESTION_KEPT,
} from "../src/extension.js";
import type { OutboundFailure, OutboundReply } from "../src/protocol.js";
import { fakeContext, fakePi, flush, resultText } from "./helpers.js";

const fileConfig = (file: object) =>
  loadConfig({
    env: {},
    cwd: "/",
    readText: (path) => (path.endsWith(".json") ? JSON.stringify(file) : undefined),
  });
const config = fileConfig({});
const plainText = fileConfig({ replies: { plainText: true } });

const BAD_SUGGESTION =
  "suggestion must be one line of 1 to 200 characters without control characters";

/** An adapter that yields the given messages, records what it is told and answers `receipt`. */
function service(
  options: { suggestions?: boolean; receipt?: ReplyReceipt; messages?: string[] } = {},
) {
  const replies: OutboundReply[] = [];
  const failures: OutboundFailure[] = [];
  const adapter: ChannelAdapter = {
    ...(options.suggestions === false ? {} : { suggestions: true }),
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
      replies.push(reply);
      return options.receipt;
    },
    failure: async (failure) => {
      failures.push(failure);
    },
  };
  return { adapter, replies, failures };
}

async function start(adapter: ChannelAdapter, settings = config) {
  const logs: string[] = [];
  const pi = fakePi();
  createChannelExtension({
    config: settings,
    adapter,
    log: (line) => logs.push(line),
    wait: async () => undefined,
  })(pi.api);
  pi.lifecycle("session_start");
  await flush();
  await flush();
  const reply = async (args: object) =>
    resultText(
      await pi
        .tool(REPLY_TOOL_NAME)
        .execute("t1", { messageId: "m1", ...args }, undefined, undefined, fakeContext()),
    );
  /** Ends a run the way Oh My Pi does, with the messages the extension sent in the transcript. */
  const end = async (stopReason: string, text = "") => {
    pi.lifecycle("agent_end", fakeContext(), {
      messages: [
        ...pi.sent.map((prompt) => ({
          role: "user",
          content: [{ type: "text", text: prompt.content }],
        })),
        {
          role: "assistant",
          stopReason,
          content: text === "" ? [] : [{ type: "text", text }],
          ...(stopReason === "error" ? { errorMessage: "model error" } : {}),
        },
      ],
    });
    await flush();
    await flush();
  };
  return { pi, logs, reply, end };
}

const schemaOf = (pi: ReturnType<typeof fakePi>) =>
  pi.tool(REPLY_TOOL_NAME).parameters as unknown as {
    required: string[];
    properties: Record<string, { description?: string }>;
  };

describe("the reply tool and suggestions", () => {
  it("declares suggestion, and tells the model only when the service takes it", async () => {
    const taking = await start(service().adapter);
    assert.match(taking.pi.tool(REPLY_TOOL_NAME).description, /you may add suggestion/);
    assert.match(schemaOf(taking.pi).properties.suggestion?.description ?? "", /one line/);
    assert.deepEqual(schemaOf(taking.pi).required, ["messageId", "text"]);
    const other = await start(service({ suggestions: false }).adapter);
    assert.doesNotMatch(other.pi.tool(REPLY_TOOL_NAME).description, /suggestion/);
    assert.match(schemaOf(other.pi).properties.suggestion?.description ?? "", /leave this out/);
  });

  it("sends the text and the suggestion together", async () => {
    const { adapter, replies } = service();
    const { reply } = await start(adapter);
    assert.equal(await reply({ text: "Done.", suggestion: "  Show me the logs " }), "Reply sent.");
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.text, "Done.");
    assert.equal(replies[0]?.suggestion, "Show me the logs");
  });

  it("leaves out a bad suggestion and still sends the reply", async () => {
    for (const suggestion of ["", "x".repeat(201), "two\nlines", "a b", 7]) {
      const { adapter, replies } = service();
      const { reply } = await start(adapter);
      assert.equal(
        await reply({ text: "Done.", suggestion }),
        `Reply sent, but its suggestion was left out: ${BAD_SUGGESTION}.`,
      );
      assert.equal(replies.length, 1);
      assert.equal("suggestion" in (replies[0] ?? {}), false);
    }
  });

  it("never gives a suggestion to an adapter that does not take them", async () => {
    const { adapter, replies } = service({ suggestions: false });
    const { reply } = await start(adapter);
    assert.equal(
      await reply({ text: "Done.", suggestion: "Next" }),
      `Reply sent, but its suggestion was not shown: ${SUGGESTION_UNSUPPORTED}.`,
    );
    assert.equal("suggestion" in (replies[0] ?? {}), false);
  });

  it("tells the model when the service did not show it, cleaned", async () => {
    const { adapter } = service({ receipt: { suggestionRefused: "too long\nfor the field" } });
    const { reply } = await start(adapter);
    assert.equal(
      await reply({ text: "Done.", suggestion: "Next" }),
      "Reply sent, but its suggestion was not shown: too long for the field.",
    );
  });

  it("goes only with the first answer to a message", async () => {
    const { adapter, replies } = service();
    const { reply } = await start(adapter);
    assert.equal(await reply({ text: "Done.", suggestion: "Next" }), "Reply sent.");
    // An outcome of work that continued after the answer carries none.
    assert.equal(
      await reply({ text: "The build ended.", suggestion: "Again" }),
      `Reply sent, but its suggestion was not shown: ${SUGGESTION_TOO_LATE}.`,
    );
    assert.equal(replies.length, 2);
    assert.equal("suggestion" in (replies[1] ?? {}), false);
  });

  it("is not counted as given when the reply was not accepted", async () => {
    let refuse = true;
    const recorded = service();
    const adapter: ChannelAdapter = {
      ...recorded.adapter,
      reply: async (outbound) => {
        if (refuse) {
          refuse = false;
          throw new Error("down");
        }
        return recorded.adapter.reply(outbound);
      },
    };
    const { reply } = await start(adapter);
    assert.match(await reply({ text: "Done.", suggestion: "Next" }), /^Reply not sent/);
    assert.equal(await reply({ text: "Done.", suggestion: "Next" }), "Reply sent.");
    assert.equal(recorded.replies[0]?.suggestion, "Next");
  });
});

describe("suggestions with plain-text answers", () => {
  it("lets the model give only a suggestion, which goes with the final text", async () => {
    const { adapter, replies } = service();
    const { pi, reply, end } = await start(adapter, plainText);
    assert.deepEqual(schemaOf(pi).required, ["messageId"]);
    assert.match(pi.tool(REPLY_TOOL_NAME).description, /with only messageId and suggestion/);
    assert.match(pi.sent[0]?.content ?? "", /with only a suggestion of their next message/);
    assert.equal(await reply({ suggestion: "Show me the logs" }), SUGGESTION_KEPT);
    assert.equal(replies.length, 0, "nothing leaves before the answer");
    await end("stop", "It is restarted.");
    assert.deepEqual(
      replies.map((sent) => [sent.replyTo, sent.text, sent.suggestion]),
      [["m1", "It is restarted.", "Show me the logs"]],
    );
  });

  it("does not count a suggestion as a plain reply, before or after one", async () => {
    const { adapter, replies } = service();
    const { reply } = await start(adapter, plainText);
    assert.equal(await reply({ suggestion: "Next" }), SUGGESTION_KEPT);
    // The first plain reply still leaves, with the kept suggestion.
    assert.equal(await reply({ text: "Ciao" }), "Reply sent.");
    assert.equal(replies[0]?.suggestion, "Next");
    // After the answer a suggestion is not shown, and is not refused as a second plain reply.
    assert.equal(
      await reply({ suggestion: "Later" }),
      `Suggestion not kept: ${SUGGESTION_TOO_LATE}. Your answer is not affected.`,
    );
    assert.equal(await reply({ text: "Ciao again" }), ALREADY_ANSWERED);
    assert.equal(replies.length, 1);
  });

  it("answers a second suggestion for the same message: already given", async () => {
    const { adapter, replies } = service();
    const { reply, end } = await start(adapter, plainText);
    assert.equal(await reply({ suggestion: "First" }), SUGGESTION_KEPT);
    assert.equal(
      await reply({ suggestion: "Second" }),
      `Suggestion not kept: ${SUGGESTION_ALREADY_GIVEN}. Your answer is not affected.`,
    );
    // A question asked later carries the kept one, and its own is not shown.
    const asked = await reply({
      text: "Which one?",
      question: { text: "Which one?", options: ["A", "B"] },
      suggestion: "Third",
    });
    assert.equal(
      asked,
      `Reply sent, but its suggestion was not shown: ${SUGGESTION_ALREADY_GIVEN}.`,
    );
    assert.equal(replies[0]?.suggestion, "First");
    await end("stop", "unused");
    assert.equal(replies.length, 1);
  });

  it("drops the suggestion when the turn fails or stops", async () => {
    for (const stop of ["error", "aborted"]) {
      const { adapter, replies, failures } = service();
      const { reply, end } = await start(adapter, plainText);
      assert.equal(await reply({ suggestion: "Next" }), SUGGESTION_KEPT);
      await end(stop);
      assert.equal(replies.length, 0, stop);
      assert.equal(failures.length, 1, stop);
      assert.equal(JSON.stringify(failures[0]).includes("Next"), false, stop);
    }
  });

  it("does not keep a suggestion for a later run", async () => {
    const { adapter, replies } = service({ messages: ["m1"] });
    const { pi, reply, end } = await start(adapter, plainText);
    assert.equal(await reply({ suggestion: "Next" }), SUGGESTION_KEPT);
    await end("stop");
    // The run ended without a text: the message got a failure report and the suggestion is gone.
    pi.lifecycle("agent_start");
    assert.equal(replies.length, 0);
    assert.equal(
      await reply({ suggestion: "Again" }),
      `Suggestion not kept: ${SUGGESTION_TOO_LATE}. Your answer is not affected.`,
    );
  });

  it("gives a suggestion only to the message the final text answers, not to a covered one", async () => {
    const { adapter, replies } = service({ messages: ["m1", "m2"] });
    const { pi, end } = await start(adapter, plainText);
    const suggest = async (messageId: string, suggestion: string) =>
      resultText(
        await pi
          .tool(REPLY_TOOL_NAME)
          .execute("t", { messageId, suggestion }, undefined, undefined, fakeContext()),
      );
    assert.equal(await suggest("m1", "For the first"), SUGGESTION_KEPT);
    assert.equal(await suggest("m2", "For the second"), SUGGESTION_KEPT);
    await end("stop", "Both done.");
    const byMessage = Object.fromEntries(replies.map((sent) => [sent.replyTo, sent]));
    assert.equal(byMessage.m2?.text, "Both done.");
    assert.equal(byMessage.m2?.suggestion, "For the second");
    assert.equal("suggestion" in (byMessage.m1 ?? {}), false);
  });

  it("says so when the service takes no suggestions or the suggestion is bad", async () => {
    const none = await start(service({ suggestions: false }).adapter, plainText);
    assert.equal(
      await none.reply({ suggestion: "Next" }),
      `Suggestion not kept: ${SUGGESTION_UNSUPPORTED}. Your answer is not affected.`,
    );
    const bad = await start(service().adapter, plainText);
    assert.equal(
      await bad.reply({ suggestion: "" }),
      `Suggestion not kept: ${BAD_SUGGESTION}. Your answer is not affected.`,
    );
    assert.equal(
      await bad.reply({ messageId: "unknown", suggestion: "Next" }),
      "Suggestion not kept: unknown messageId. Your answer is not affected.",
    );
    // A bad one is not counted as given: a good one may follow.
    assert.equal(await bad.reply({ suggestion: "Next" }), SUGGESTION_KEPT);
  });

  it("still needs a text where answers are not plain text", async () => {
    const { reply } = await start(service().adapter);
    assert.match(await reply({ suggestion: "Next" }), /^Reply rejected: text must be/);
  });
});
