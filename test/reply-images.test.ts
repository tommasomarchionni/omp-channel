import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ChannelAdapter, AdapterError, type ReplyReceipt } from "../src/adapter.js";
import { type ChannelConfig, loadConfig } from "../src/config.js";
import { createChannelExtension, REPLY_TOOL_NAME } from "../src/extension.js";
import { loadAdapterModule } from "../src/module-adapter.js";
import type { OutboundReply } from "../src/protocol.js";
import { fakeContext, fakePi, flush, PNG_BYTES, resultText } from "./helpers.js";

const config = loadConfig({ env: {}, cwd: "/", readText: () => undefined });
const off: ChannelConfig = { ...config, replies: { ...config.replies, images: false } };
const OUTSIDE_FILE = fileURLToPath(new URL("../package.json", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

let folder = "";

before(() => {
  folder = mkdtempSync(join(tmpdir(), "omp-channel-reply-images-"));
  writeFileSync(join(folder, "chart.png"), PNG_BYTES);
  writeFileSync(join(folder, "private-notes.png"), "private content");
});

after(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** The extension with one admitted message, `m1`. */
async function channel(adapter: ChannelAdapter, used: ChannelConfig = config, logs: string[] = []) {
  const pi = fakePi();
  createChannelExtension({ config: used, adapter, log: (line) => logs.push(line) })(pi.api);
  pi.lifecycle("session_start");
  pi.notify({
    type: "mcp_notification",
    server: "omp-channel",
    method: "notifications/omp/channel",
    params: {
      type: "message",
      conversationId: "c1",
      messageId: "m1",
      sender: "ann",
      attribution: "agent",
      text: "Show me",
    },
  });
  await flush();
  const reply = async (params: Record<string, unknown>): Promise<string> =>
    resultText(
      await pi
        .tool(REPLY_TOOL_NAME)
        .execute(
          "t1",
          { messageId: "m1", text: "Here", ...params },
          undefined,
          undefined,
          fakeContext({ cwd: folder }),
        ),
    );
  return { pi, reply };
}

function recorder(receipt?: ReplyReceipt) {
  const replies: OutboundReply[] = [];
  const adapter: ChannelAdapter = {
    receive: async function* () {},
    reply: async (reply) => {
      replies.push(reply);
      return receipt;
    },
  };
  return { adapter, replies };
}

type ImagesSchema = {
  type: string;
  maxItems?: number;
  description: string;
  items: {
    required?: string[];
    additionalProperties?: boolean;
    properties: Record<string, Record<string, unknown>>;
  };
};

const imagesSchema = (pi: ReturnType<typeof fakePi>) =>
  (pi.tool(REPLY_TOOL_NAME).parameters as unknown as { properties: { images: ImagesSchema } })
    .properties.images;

describe("images with the reply tool", () => {
  it("declares them without a limit that would reject the whole call", async () => {
    const { pi } = await channel(recorder().adapter);
    const images = imagesSchema(pi);
    assert.equal(images.type, "array");
    assert.equal(images.maxItems, undefined);
    assert.equal(images.items.required, undefined);
    assert.equal(images.items.additionalProperties, undefined);
    assert.deepEqual(images.items.properties, {
      path: { type: "string" },
      alt: { type: "string" },
    });
    assert.match(pi.tool(REPLY_TOOL_NAME).description, /images/);
  });

  it("reach a module adapter, and the model hears which were not shown", async () => {
    const adapter = await loadAdapterModule("./recording-adapter.mjs", fixtures);
    const { reply } = await channel(adapter);
    assert.equal(await reply({ images: [{ path: "chart.png" }] }), "Reply sent.");
    const result = await reply({
      images: [{ path: "chart.png" }, { path: OUTSIDE_FILE }, { path: "chart.png", alt: "Again" }],
    });
    assert.equal(
      result,
      "Reply sent, but not every image was shown: image 2: the file is not in the working folder or a temporary folder; image 3: only one picture at a time.",
    );
    const { replies } = (await import(
      pathToFileURL(join(fixtures, "recording-adapter.mjs")).href
    )) as { replies: OutboundReply[] };
    const data = PNG_BYTES.toString("base64");
    assert.deepEqual(replies.at(-1)?.images, [
      { mediaType: "image/png", data },
      { mediaType: "image/png", data, alt: "Again" },
    ]);
  });

  it("send the text when every image is refused", async () => {
    const service = recorder();
    const { reply } = await channel(service.adapter);
    const result = await reply({ images: [{ path: "private-notes.png" }] });
    assert.equal(
      result,
      "Reply sent, but not every image was shown: image 1: the file is not a PNG, JPEG or WebP image.",
    );
    assert.equal(service.replies[0]?.text, "Here");
    assert.equal(Object.hasOwn(service.replies[0] ?? {}, "images"), false);
    const other = await reply({ images: "chart.png" });
    assert.equal(other, "Reply sent, but not every image was shown: images must be a list.");
    assert.equal(service.replies.length, 2);
  });

  it("tell the model about the question and the images together", async () => {
    const service = recorder({ questionRefused: "another question waits" });
    const { reply } = await channel(service.adapter);
    const result = await reply({
      question: { text: "Which?", options: ["A"] },
      images: [{ path: "chart.png" }],
    });
    assert.match(
      result,
      /^Reply sent, but its question was not shown: another question waits\. Not every image was shown: image 1: the service did not confirm/,
    );
  });

  it("say how many the service left out without naming them", async () => {
    const { reply } = await channel(recorder({ images: { shown: 0 } }).adapter);
    const result = await reply({ images: [{ path: "chart.png" }, { path: "chart.png" }] });
    assert.equal(
      result,
      "Reply sent, but not every image was shown: 2 not named by the service, which gave no reason.",
    );
  });

  it("leave a reply without images as it was", async () => {
    const service = recorder({ images: { shown: 0 } });
    const { reply } = await channel(service.adapter);
    for (const params of [{}, { images: [] }]) {
      assert.equal(await reply(params), "Reply sent.");
      assert.deepEqual(Object.keys(service.replies.at(-1) ?? {}).sort(), [
        "at",
        "conversationId",
        "messageId",
        "replyTo",
        "text",
        "type",
      ]);
    }
  });

  it("are not read when they are turned off", async () => {
    const service = recorder();
    const { pi, reply } = await channel(service.adapter, off);
    assert.match(imagesSchema(pi).description, /turned off/);
    assert.doesNotMatch(pi.tool(REPLY_TOOL_NAME).description, /PNG/);
    const result = await reply({ images: [{ path: "chart.png" }] });
    assert.equal(
      result,
      "Reply sent, but not every image was shown: image 1: images are turned off in the configuration.",
    );
    assert.equal(Object.hasOwn(service.replies[0] ?? {}, "images"), false);
  });

  it("are not looked at for a message that cannot be answered", async () => {
    const service = recorder();
    const { reply } = await channel(service.adapter);
    // A file that was read would be mentioned in the answer.
    const result = await reply({ messageId: "other", images: [{ path: "chart.png" }] });
    assert.equal(result, "Reply not sent: unknown messageId.");
    assert.equal(service.replies.length, 0);
  });

  it("can be left out when the service does not take the reply", async () => {
    const adapter: ChannelAdapter = {
      receive: async function* () {},
      reply: async () => {
        throw new AdapterError("the service answered with HTTP 413");
      },
    };
    const { reply } = await channel(adapter);
    assert.equal(
      await reply({ images: [{ path: "chart.png" }] }),
      "Reply not sent: the service did not accept the reply: the service answered with HTTP 413. The reply carried images: it can be sent again without them.",
    );
    assert.equal(
      await reply({}),
      "Reply not sent: the service did not accept the reply: the service answered with HTTP 413.",
    );
  });

  it("put no path and no content in the log", async () => {
    const logs: string[] = [];
    const { reply } = await channel(recorder().adapter, config, logs);
    await reply({
      images: [{ path: "chart.png" }, { path: "private-notes.png" }, { path: OUTSIDE_FILE }],
    });
    assert.deepEqual(logs, []);
  });
});
