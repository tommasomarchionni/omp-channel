import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AttachmentStore } from "../src/attachments.js";
import { loadConfig } from "../src/config.js";
import { createChannelExtension } from "../src/extension.js";
import { ACCEPTS_HEADER, createHttpAdapter } from "../src/http-adapter.js";
import { ATTACHMENT_TOOL_NAME } from "../src/protocol.js";
import { fakePi } from "./helpers.js";

const KEY = "loopback-attachment-key";
const TEXT = Buffer.from("a,b\n1,2\n", "utf8");

/** A local service: loopback only. It serves one message with three attachments. */
function startService() {
  const requests: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
  const acked: string[] = [];
  const event = {
    type: "message",
    conversationId: "c1",
    messageId: "m1",
    sender: "ann",
    attribution: "user",
    text: "",
    attachments: [
      { id: "agx_1", name: "table.csv", mediaType: "text/csv", bytes: TEXT.length },
      { id: "agx_2", name: "declared.csv", mediaType: "text/csv", bytes: 4 },
      { id: "agx_3", name: "streamed.csv", mediaType: "text/csv", bytes: 4 },
    ],
  };
  const server: Server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    req.resume();
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/messages") {
      const deliveries = acked.includes("d1")
        ? []
        : [{ deliveryId: "d1", leaseExpiresAt: "2026-12-03T10:00:30Z", event }];
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ deliveries }));
    } else if (req.method === "POST" && url.pathname === "/api/messages/ack") {
      acked.push("d1");
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    } else if (req.method === "GET" && url.pathname === "/api/attachments/agx_1") {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(TEXT);
    } else if (req.method === "GET" && url.pathname === "/api/attachments/agx_2") {
      // Says in advance that it is larger than the message declared.
      res
        .writeHead(200, { "content-type": "application/octet-stream" })
        .end(Buffer.from("1,2,3,4,5,6"));
    } else if (req.method === "GET" && url.pathname === "/api/attachments/agx_3") {
      // Chunked, without a length: the agent stops reading past the declared size.
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write("1,2,");
      res.end("3,4,5,6");
    } else if (req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    } else {
      res.writeHead(404).end();
    }
  });
  return { server, requests, acked };
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), `timed out waiting for ${label}`);
}

function configFor(port: number, attachment: string | undefined) {
  return loadConfig({
    env: { OMP_CHANNEL_KEY: KEY },
    cwd: "/",
    readText: (path) =>
      path === "/.omp/omp-channel.json"
        ? JSON.stringify({
            service: {
              url: `http://127.0.0.1:${port}/api`,
              paths: attachment === undefined ? {} : { attachment },
            },
            poll: { intervalMs: 100, maxBackoffMs: 500, batchSize: 5 },
          })
        : undefined,
  });
}

describe("attachments over the HTTP transport (loopback service)", () => {
  const service = startService();
  const root = mkdtempSync(join(tmpdir(), "omp-channel-attachments-http-"));
  let port = 0;

  before(async () => {
    await new Promise<void>((resolve) => service.server.listen(0, "127.0.0.1", () => resolve()));
    port = (service.server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => service.server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  it("asks for the bytes by id, and refuses more than the message declared", async () => {
    const config = configFor(port, "/attachments/{attachmentId}");
    assert.ok(config.service !== undefined);
    const adapter = createHttpAdapter({
      service: config.service,
      poll: config.poll,
      limits: config.limits,
      log: () => undefined,
    });
    const pi = fakePi();
    const store = new AttachmentStore({ root: mkdtempSync(join(root, "r-")) });
    createChannelExtension({ config, adapter, attachments: store })(pi.api);
    pi.lifecycle("session_start");
    try {
      await until(() => pi.sent.length === 1, "the message");
      await until(() => service.acked.includes("d1"), "the acknowledgement");
      const poll = service.requests.find((request) => request.url.startsWith("/api/messages?"));
      assert.equal(poll?.headers[ACCEPTS_HEADER], "attachments");
      assert.match(pi.sent[0]?.content ?? "", /The message has 3 attachments and no text/);

      const read = async (attachmentId: string) => {
        const result = await pi
          .tool(ATTACHMENT_TOOL_NAME)
          .execute(
            "t1",
            { messageId: "m1", attachmentId },
            undefined,
            undefined,
            undefined as never,
          );
        return (result.content[0] as { text: string }).text;
      };
      const text = await read("agx_1");
      const path = /^Saved at (.+?)\. Read/m.exec(text)?.[1] ?? "";
      assert.deepEqual(readFileSync(path), TEXT);
      const download = service.requests.find((request) =>
        request.url.startsWith("/api/attachments/agx_1"),
      );
      assert.equal(download?.method, "GET");
      assert.equal(download?.url, "/api/attachments/agx_1?conversationId=c1&messageId=m1");
      assert.equal(download?.headers.authorization, `Bearer ${KEY}`);
      assert.equal(download?.headers.accept, "application/octet-stream");

      for (const id of ["agx_2", "agx_3"]) {
        assert.equal(
          await read(id),
          "Attachment not read: the service did not give it: the attachment is larger than its message declared.",
          id,
        );
      }
      assert.equal(JSON.stringify(pi.sent).includes(KEY), false, "the key never reaches the model");
    } finally {
      pi.lifecycle("session_shutdown");
    }
  });

  it("without the attachment path, polls as before and offers no tool", async () => {
    service.acked.length = 0;
    service.requests.length = 0;
    const config = configFor(port, undefined);
    assert.ok(config.service !== undefined);
    const adapter = createHttpAdapter({
      service: config.service,
      poll: config.poll,
      limits: config.limits,
      log: () => undefined,
    });
    assert.equal(adapter.attachment, undefined);
    const pi = fakePi();
    createChannelExtension({ config, adapter })(pi.api);
    pi.lifecycle("session_start");
    try {
      await until(() => pi.sent.length === 1, "the message");
      assert.equal(
        service.requests.some((request) => request.headers[ACCEPTS_HEADER] !== undefined),
        false,
      );
      assert.equal(
        pi.tools.some((tool) => tool.name === ATTACHMENT_TOOL_NAME),
        false,
      );
      assert.match(pi.sent[0]?.content ?? "", /they cannot be read here/);
    } finally {
      pi.lifecycle("session_shutdown");
    }
  });

  it("refuses an attachment path without the place of the id", () => {
    assert.throws(() => configFor(port, "/attachments"), /service\/paths\/attachment/);
  });
});
