/** Messages whose counter is kept. The one used longest ago is forgotten first. */
const MAX_REMEMBERED = 1000;

/**
 * The order of the work on each message (docs/protocol.md, "The order of the work"). Each message
 * has one counter, from 0, shared by the activity and the reasoning reports: a tool use takes the
 * next number when it starts, a block of thinking when it starts. The number is taken while Oh My
 * Pi's event is handled, so it follows the order of the events, whatever happens to the reports
 * later. A number is never given twice for one message.
 */
export class Timeline {
  readonly #next = new Map<string, number>();

  /** The number of a new item of the work on `replyTo`: 0 for the first, then 1, 2 and so on. */
  next(replyTo: string): number {
    const order = this.#next.get(replyTo) ?? 0;
    // Set again, so the message becomes the newest one and is forgotten last.
    this.#next.delete(replyTo);
    this.#next.set(replyTo, order + 1);
    if (this.#next.size > MAX_REMEMBERED) {
      const oldest = this.#next.keys().next();
      if (oldest.value !== undefined) {
        this.#next.delete(oldest.value);
      }
    }
    return order;
  }
}
