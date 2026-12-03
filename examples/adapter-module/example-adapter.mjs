// Example custom adapter for omp-channel (see docs/protocol.md, section 6).
// It shows the shape of the contract. It keeps everything in memory and contacts no service.
// Replace the in-memory queue with calls to your own service.

const queue = [];
const replies = [];
// The content of the attachments of the queued messages, by id. A real adapter asks its service.
const files = new Map();

export default {
  async *receive(signal) {
    while (!signal.aborted) {
      const next = queue.shift();
      if (next === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      yield { deliveryId: `local-${next.messageId}`, event: next };
    }
  },

  async reply(reply) {
    replies.push(reply);
  },

  async ack() {
    // Nothing to acknowledge: the queue is in memory and is consumed on delivery.
  },

  async status() {
    // Optional: a real adapter would forward the agent state to the service.
  },

  async start(info) {
    // Optional: declare to the service what omp-channel accepts. Send `attachments` in a message
    // only when info.accepts includes "attachments".
    console.error(`agent started; accepts: ${(info.accepts ?? []).join(", ") || "nothing more"}`);
  },

  async attachment(request) {
    // Optional: the bytes of an attachment the model reads (docs/protocol.md, section 3.7).
    // omp-channel checks size, type and SHA-256 and writes the file; never return more than
    // request.maxBytes, and never choose a path here.
    const bytes = files.get(request.attachmentId);
    if (bytes === undefined) {
      throw new Error("unknown attachment");
    }
    return bytes;
  },

  async failure(report) {
    // Optional: a message got no answer. A real adapter tells the person, with report.reason.
    console.error(`no answer for ${report.replyTo}`);
  },
};

// Helper for local experiments: a message with one text file attached.
export function enqueueExampleWithFile(text, name, content) {
  const bytes = Buffer.from(content, "utf8");
  const id = `file-${files.size + 1}`;
  files.set(id, bytes);
  queue.push({
    type: "message",
    conversationId: "example-conversation",
    messageId: `example-${queue.length + 1}`,
    sender: "example-user",
    attribution: "user",
    text,
    attachments: [{ id, name, mediaType: "text/plain", bytes: bytes.length }],
  });
}

// Helper for local experiments: call from another module in the same process.
export function enqueueExample(text) {
  queue.push({
    type: "message",
    conversationId: "example-conversation",
    messageId: `example-${queue.length + 1}`,
    sender: "example-user",
    text,
  });
}
