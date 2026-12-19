import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  buildFailure,
  buildReply,
  IMAGE_MAX_ALT_LENGTH,
  IMAGE_MAX_BYTES,
  parseInboundEvent,
  parseSuggestion,
  SUGGESTION_MAX_LENGTH,
} from "../src/protocol.js";
import { cleanReason, MAX_REASON_LENGTH } from "../src/redact.js";

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../schema/${name}`, import.meta.url), "utf8")) as object;

const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateInbound = ajv.compile(load("inbound-event.schema.json"));
const validateReply = ajv.compile(load("outbound-reply.schema.json"));
const validateStatus = ajv.compile(load("status.schema.json"));
const validateFailure = ajv.compile(load("failure.schema.json"));

const validMessage = {
  type: "message",
  conversationId: "conv-1",
  messageId: "msg-1",
  sender: "ann",
  text: "Hello",
  sentAt: "2026-11-26T10:00:00Z",
  replyTo: "msg-0",
  attribution: "user",
};

describe("published JSON Schemas", () => {
  it("accept each kind of inbound event", () => {
    assert.equal(validateInbound(validMessage), true, JSON.stringify(validateInbound.errors));
    assert.equal(validateInbound({ type: "interrupt", conversationId: "conv-1" }), true);
    assert.equal(validateInbound({ type: "close", conversationId: "conv-1" }), true);
  });

  it("reject what the hand-written validator rejects", () => {
    const cases: unknown[] = [
      { ...validMessage, text: "" },
      { ...validMessage, messageId: "a b" },
      { ...validMessage, extra: true },
      { ...validMessage, attribution: "robot" },
      { type: "interrupt" },
    ];
    for (const item of cases) {
      assert.equal(validateInbound(item), false, JSON.stringify(item));
      assert.equal(parseInboundEvent(item).ok, false, JSON.stringify(item));
    }
  });

  it("accept and reject the message context the same way the parser does", () => {
    const withContext = (context: unknown) => ({ ...validMessage, context });
    const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "v"]));
    const valid: unknown[] = [
      withContext({ route: "/pricing", title: "Prices" }),
      withContext({}),
      withContext({ a1_b: "x".repeat(200) }),
      withContext(eight),
    ];
    for (const item of valid) {
      assert.equal(validateInbound(item), true, JSON.stringify(validateInbound.errors));
      assert.equal(parseInboundEvent(item).ok, true, JSON.stringify(item));
    }
    const invalid: unknown[] = [
      withContext({ ...eight, k8: "v" }),
      withContext({ Route: "/x" }),
      withContext({ "1route": "/x" }),
      withContext({ route: 7 }),
      withContext("route"),
      withContext(["route"]),
      { type: "interrupt", conversationId: "conv-1", context: {} },
    ];
    for (const item of invalid) {
      assert.equal(validateInbound(item), false, JSON.stringify(item));
      assert.equal(parseInboundEvent(item).ok, false, JSON.stringify(item));
    }
    // The schema describes what a sender must send; the parser cuts a longer value instead.
    const long = withContext({ route: "x".repeat(201) });
    assert.equal(validateInbound(long), false);
    assert.equal(parseInboundEvent(long).ok, true);
  });

  it("validate the failure report that is built, with and without a reason", () => {
    const report = { messageId: "f-1", at: new Date("2026-11-26T10:00:00.000Z") };
    const long = cleanReason("x ".repeat(MAX_REASON_LENGTH));
    for (const reason of ["404 not loaded", long, undefined]) {
      const failure = buildFailure("conv-1", "msg-1", reason, report);
      assert.equal(validateFailure(failure), true, JSON.stringify(validateFailure.errors));
    }
    const failure = buildFailure("conv-1", "msg-1", "x", report);
    assert.equal(validateFailure({ ...failure, replyTo: undefined }), false);
    assert.equal(validateFailure({ ...failure, extra: 1 }), false);
  });

  it("validate outbound reply and status shapes", () => {
    const reply = {
      type: "reply",
      conversationId: "conv-1",
      messageId: "r-1",
      replyTo: "msg-1",
      text: "answer",
      at: "2026-11-26T10:00:00.000Z",
    };
    assert.equal(validateReply(reply), true, JSON.stringify(validateReply.errors));
    assert.equal(validateReply({ ...reply, replyTo: undefined }), false);
    const question = { text: "Which?", options: ["A", "B"], allowText: true };
    assert.equal(validateReply({ ...reply, question }), true, JSON.stringify(validateReply.errors));
    assert.equal(validateReply({ ...reply, question: { text: "Why?", allowText: true } }), true);
    assert.equal(validateReply({ ...reply, question: { text: "Which?" } }), false);
    assert.equal(validateReply({ ...reply, question: { ...question, extra: 1 } }), false);
    assert.equal(
      validateReply({ ...reply, question: { ...question, options: ["A", "A"] } }),
      false,
    );
    assert.equal(validateReply({ ...reply, question: { ...question, text: "a\nb" } }), false);
    const status = {
      type: "status",
      conversationId: "conv-1",
      status: "working",
      at: "2026-11-26T10:00:00.000Z",
    };
    assert.equal(validateStatus(status), true, JSON.stringify(validateStatus.errors));
    assert.equal(validateStatus({ ...status, status: "busy" }), false);
  });

  it("validate a reply with images", () => {
    const image = { mediaType: "image/png", data: "iVBORw0KGgo=", alt: "A chart" };
    const reply = buildReply("conv-1", "msg-1", "x", { messageId: "r-1", at: new Date() });
    const withImages = (...images: unknown[]) => ({ ...reply, images });
    const longest = Buffer.alloc(IMAGE_MAX_BYTES).toString("base64");
    for (const valid of [
      withImages(image),
      withImages(image, image, image, image),
      withImages({ mediaType: "image/jpeg", data: longest }),
      withImages({ mediaType: "image/webp", data: "AA==", alt: "x".repeat(IMAGE_MAX_ALT_LENGTH) }),
    ]) {
      assert.equal(validateReply(valid), true, JSON.stringify(validateReply.errors));
    }
    for (const invalid of [
      withImages(),
      withImages(image, image, image, image, image),
      withImages({ ...image, mediaType: "image/gif" }),
      withImages({ ...image, data: "" }),
      withImages({ ...image, data: "not base64!" }),
      withImages({ ...image, data: `${longest}AAAA` }),
      withImages({ ...image, alt: "" }),
      withImages({ ...image, alt: "x".repeat(IMAGE_MAX_ALT_LENGTH + 1) }),
      withImages({ ...image, alt: "a\nb" }),
      withImages({ ...image, alt: "a\u2028b" }),
      withImages({ ...image, path: "/tmp/a.png" }),
      withImages({ mediaType: "image/png" }),
    ]) {
      assert.equal(validateReply(invalid), false, JSON.stringify(invalid).slice(0, 200));
    }
  });

  it("accept a suggestion with a reply exactly when the parser keeps it", () => {
    const reply = buildReply("conv-1", "msg-1", "x", { messageId: "r-1", at: new Date() });
    const valid = ["Show me the logs", "x".repeat(SUGGESTION_MAX_LENGTH), "Ciao, è tutto?"];
    for (const suggestion of valid) {
      assert.equal(parseSuggestion(suggestion).ok, true, suggestion);
      assert.equal(
        validateReply({ ...reply, suggestion }),
        true,
        JSON.stringify(validateReply.errors),
      );
    }
    const invalid = [
      "",
      " padded ",
      "x".repeat(SUGGESTION_MAX_LENGTH + 1),
      "a\nb",
      "a\u0085b",
      "a\u2028b",
      "a\u2029b",
    ];
    for (const suggestion of invalid) {
      assert.equal(validateReply({ ...reply, suggestion }), false, JSON.stringify(suggestion));
      // The parser trims: only a padded line is kept by it, without the padding.
      const parsed = parseSuggestion(suggestion);
      assert.equal(parsed.ok ? parsed.value : false, suggestion === " padded " ? "padded" : false);
    }
  });
});
