/**
 * Reads the arguments of a `reply` call while the model writes them: JSON text that arrives in
 * pieces (Oh My Pi's `toolcall_delta`). Only two values of the top-level object are read, the
 * string `messageId` and the string `text`; everything else is skipped, nested values included.
 *
 * A piece may end anywhere: inside an escape (`\`, `\u00`), between the two halves of a surrogate
 * pair, or between a key and its value. What cannot be decoded yet waits for the next piece, so the
 * text given out never holds half an escape or half a pair. A lone half of a pair becomes U+FFFD.
 * Input that is not a JSON object stops the reading: nothing more is given out.
 */
export class ReplyArgumentsReader {
  #failed = false;
  /** The top-level object is closed. */
  #complete = false;
  /** Depth of objects and arrays, outside strings. 1 is the top-level object. */
  #depth = 0;
  /** At depth 1: whether the next string is a key or a value. */
  #expect: "key" | "value" | "none" = "none";
  /** The key at depth 1 whose value comes next. */
  #key: string | undefined;
  #inString = false;
  /** What the open string is: a key at depth 1, a wanted value, or something skipped. */
  #role: "key" | "messageId" | "text" | "skip" = "skip";
  #escape: "none" | "backslash" | "unicode" = "none";
  #hex = "";
  /** A high surrogate that waits for its low half. */
  #high: number | undefined;
  #collected = "";
  #messageId: string | undefined;
  #textSeen = false;
  #textEnded = false;

  /** The messageId, once its value is complete. */
  get messageId(): string | undefined {
    return this.#messageId;
  }

  /** True once the text value is closed: no more text will come. */
  get textEnded(): boolean {
    return this.#textEnded;
  }

  /** True when the input is not a JSON object: nothing more is read. */
  get failed(): boolean {
    return this.#failed;
  }

  /** Reads one piece. Returns the text of the `text` value that this piece completed. */
  feed(piece: string): string {
    let out = "";
    for (let at = 0; at < piece.length && !this.#failed; at += 1) {
      const unit = piece.charCodeAt(at);
      if (this.#inString) {
        out += this.#stringUnit(unit);
      } else {
        this.#structure(piece.charAt(at));
      }
    }
    return out;
  }

  #structure(char: string): void {
    if (this.#depth === 0) {
      if (char === "{" && !this.#complete) {
        this.#depth = 1;
        this.#expect = "key";
      } else if (!/\s/.test(char)) {
        this.#failed = true;
      }
      return;
    }
    switch (char) {
      case '"':
        this.#inString = true;
        this.#collected = "";
        this.#role = this.#roleOfString();
        if (this.#depth === 1 && this.#expect === "value") {
          this.#expect = "none";
        }
        return;
      case "{":
      case "[":
        if (this.#depth === 1) {
          this.#expect = "none";
        }
        this.#depth += 1;
        return;
      case "}":
      case "]":
        this.#depth -= 1;
        if (this.#depth === 0) {
          // The object is complete: whatever follows is not read.
          this.#complete = true;
          this.#expect = "none";
          if (this.#textSeen) {
            this.#textEnded = true;
          }
        }
        return;
      case ":":
        if (this.#depth === 1) {
          this.#expect = "value";
        }
        return;
      case ",":
        if (this.#depth === 1) {
          this.#expect = "key";
          this.#key = undefined;
        }
        return;
      default:
        // Numbers, true, false, null and spaces need nothing.
        return;
    }
  }

  #roleOfString(): "key" | "messageId" | "text" | "skip" {
    if (this.#depth !== 1) {
      return "skip";
    }
    if (this.#expect === "key") {
      return "key";
    }
    if (this.#expect !== "value") {
      return "skip";
    }
    if (this.#key === "messageId" && this.#messageId === undefined) {
      return "messageId";
    }
    if (this.#key === "text" && !this.#textSeen) {
      this.#textSeen = true;
      return "text";
    }
    return "skip";
  }

  /** One UTF-16 unit inside a string. Returns the text it completes for the `text` value. */
  #stringUnit(unit: number): string {
    if (this.#escape === "backslash") {
      this.#escape = "none";
      const char = String.fromCharCode(unit);
      if (char === "u") {
        this.#escape = "unicode";
        this.#hex = "";
        return "";
      }
      const simple = SIMPLE_ESCAPES[char];
      if (simple === undefined) {
        this.#failed = true;
        return "";
      }
      return this.#take(simple.charCodeAt(0));
    }
    if (this.#escape === "unicode") {
      const char = String.fromCharCode(unit);
      if (!/^[0-9A-Fa-f]$/.test(char)) {
        this.#failed = true;
        return "";
      }
      this.#hex += char;
      if (this.#hex.length < 4) {
        return "";
      }
      this.#escape = "none";
      return this.#take(Number.parseInt(this.#hex, 16));
    }
    if (unit === 0x5c) {
      this.#escape = "backslash";
      return "";
    }
    if (unit === 0x22) {
      const rest = this.#give(this.#lone());
      this.#closeString();
      return rest;
    }
    return this.#take(unit);
  }

  /** A decoded unit of the open string, with surrogate pairs kept whole. */
  #take(unit: number): string {
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const before = this.#lone();
      this.#high = unit;
      return this.#give(before);
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      if (this.#high === undefined) {
        return this.#give(REPLACEMENT);
      }
      const pair = String.fromCharCode(this.#high, unit);
      this.#high = undefined;
      return this.#give(pair);
    }
    return this.#give(this.#lone() + String.fromCharCode(unit));
  }

  /** A high surrogate that waited in vain, as U+FFFD; empty when none waits. */
  #lone(): string {
    if (this.#high === undefined) {
      return "";
    }
    this.#high = undefined;
    return REPLACEMENT;
  }

  /** Decoded text goes out for the text value, is kept for a key or the messageId. */
  #give(text: string): string {
    if (text === "") {
      return "";
    }
    if (this.#role === "text") {
      return text;
    }
    if (this.#role !== "skip") {
      this.#collected += text;
    }
    return "";
  }

  #closeString(): void {
    this.#inString = false;
    if (this.#role === "key") {
      this.#key = this.#collected;
      this.#expect = "none";
    } else if (this.#role === "messageId") {
      this.#messageId = this.#collected;
    } else if (this.#role === "text") {
      this.#textEnded = true;
    }
    this.#collected = "";
    this.#role = "skip";
  }
}

const REPLACEMENT = "�";

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
