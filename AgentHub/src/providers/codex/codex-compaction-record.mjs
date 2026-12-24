import { StringDecoder } from "node:string_decoder";

const FIELD_CHARS = 4096;
const MAX_NESTING = 512;
const ESTIMATE_FIELDS = {
  timestamp: true,
  type: true,
  payload: {
    type: true,
    turn_id: true,
    info: {
      model_context_window: true,
      last_token_usage: {
        total_tokens: true,
        input_tokens: true,
        cached_input_tokens: true,
        output_tokens: true,
        reasoning_output_tokens: true,
      },
    },
  },
};

const NUMBER_TRANSITIONS = {
  start: { "-": "sign", "0": "zero", digit: "integer" },
  sign: { "0": "zero", digit: "integer" },
  zero: { ".": "dot", e: "exponent" },
  integer: { "0": "integer", digit: "integer", ".": "dot", e: "exponent" },
  dot: { "0": "fraction", digit: "fraction" },
  fraction: { "0": "fraction", digit: "fraction", e: "exponent" },
  exponent: { "+": "exponentSign", "-": "exponentSign", "0": "exponentDigits", digit: "exponentDigits" },
  exponentSign: { "0": "exponentDigits", digit: "exponentDigits" },
  exponentDigits: { "0": "exponentDigits", digit: "exponentDigits" },
};
const COMPLETE_NUMBERS = new Set(["zero", "integer", "fraction", "exponentDigits"]);
const LITERALS = { t: "true", f: "false", n: "null" };
const JSON_SPACE = /^[ \t\r\n]$/u;
const SCALAR_END = /^[ \t\r\n,}\]]$/u;

function invalidRecord() {
  return new SyntaxError("Invalid large Codex rollout record");
}

function retain(token, text) {
  if (token.text !== null) token.text = token.text.length + text.length <= FIELD_CHARS ? token.text + text : null;
}

// Large rollout records are validated while projecting only estimate fields.
// Container state follows nesting depth, independent of the number and size
// of history items. Strings in discarded fields never accumulate.
export class CodexCompactionRecord {
  #decoder = new StringDecoder("utf8");
  #stringSyntax = /["\\\x00-\x1f]/gu;
  #stack = [{ kind: "root", next: "value", project: ESTIMATE_FIELDS }];
  #token = null;
  #result;

  push(bytes) {
    this.#scan(this.#decoder.write(bytes));
  }

  finish() {
    this.#scan(this.#decoder.end());
    if (this.#token?.mode === "scalar") this.#finishScalar();
    if (this.#token || this.#stack.length !== 1 || this.#stack[0].next !== "end") throw invalidRecord();
    return this.#result;
  }

  #scan(text) {
    let index = 0;
    while (index < text.length) {
      if (this.#token?.mode === "string") {
        index = this.#scanString(text, index);
      } else if (this.#token?.mode === "scalar") {
        if (SCALAR_END.test(text[index])) this.#finishScalar();
        else this.#scanScalar(text[index++]);
      } else {
        this.#scanStructure(text[index++]);
      }
    }
  }

  #scanString(text, index) {
    const token = this.#token;
    if (token.unicode > 0) {
      if (!/^[\da-f]$/iu.test(text[index])) throw invalidRecord();
      retain(token, text[index]);
      token.unicode -= 1;
      return index + 1;
    }
    if (token.escape) {
      if (!/^["\\/bfnrtu]$/u.test(text[index])) throw invalidRecord();
      retain(token, text[index]);
      token.escape = false;
      if (text[index] === "u") token.unicode = 4;
      return index + 1;
    }
    this.#stringSyntax.lastIndex = index;
    const match = this.#stringSyntax.exec(text);
    const end = match?.index ?? text.length;
    if (token.text !== null) retain(token, text.slice(index, end));
    if (!match) return end;
    if (match[0] === "\\") {
      retain(token, "\\");
      token.escape = true;
    } else if (match[0] === '"') {
      const value = token.text === null ? undefined : JSON.parse('"' + token.text + '"');
      this.#token = null;
      if (token.isKey) token.frame.key = value;
      else this.#save(token.frame, value);
    } else {
      throw invalidRecord();
    }
    return end + 1;
  }

  #scanScalar(char) {
    const token = this.#token;
    if (token.literal) {
      if (token.literal[token.consumed++] !== char) throw invalidRecord();
    } else {
      const key = /^[1-9]$/u.test(char) ? "digit" : char === "E" ? "e" : char;
      const next = Object.hasOwn(NUMBER_TRANSITIONS[token.number], key) ? NUMBER_TRANSITIONS[token.number][key] : null;
      if (!next) throw invalidRecord();
      token.number = next;
    }
    retain(token, char);
  }

  #finishScalar() {
    const token = this.#token;
    if (token.literal ? token.consumed !== token.literal.length : !COMPLETE_NUMBERS.has(token.number)) {
      throw invalidRecord();
    }
    this.#token = null;
    this.#save(token.frame, token.text === null ? undefined : JSON.parse(token.text));
  }

  #scanStructure(char) {
    if (JSON_SPACE.test(char)) return;
    const frame = this.#stack.at(-1);
    if (frame.kind === "root" && frame.next === "end") throw invalidRecord();
    if (frame.next === "colon") {
      if (char !== ":") throw invalidRecord();
      frame.next = "value";
      return;
    }
    const closer = frame.kind === "object" ? "}" : "]";
    if (frame.kind !== "root" && char === closer && (frame.next === "open" || frame.next === "separator")) {
      this.#stack.pop();
      return;
    }
    if (frame.next === "separator") {
      if (char !== ",") throw invalidRecord();
      frame.next = frame.kind === "object" ? "key" : "value";
      return;
    }
    if (frame.kind === "object" && (frame.next === "open" || frame.next === "key")) {
      if (char !== '"') throw invalidRecord();
      frame.next = "colon";
      this.#token = { mode: "string", frame, isKey: true, text: frame.project ? "" : null };
      return;
    }
    this.#startValue(frame, char);
  }

  #startValue(frame, char) {
    const project = frame.kind === "root" ? frame.project
      : frame.project && Object.hasOwn(frame.project, frame.key) ? frame.project[frame.key] : undefined;
    frame.next = frame.kind === "root" ? "end" : "separator";
    if (char === "{" || char === "[") {
      if (this.#stack.length >= MAX_NESTING) throw invalidRecord();
      const fields = char === "{" && project && project !== true ? project : null;
      const output = fields ? {} : undefined;
      this.#save(frame, output);
      this.#stack.push({ kind: char === "{" ? "object" : "array", next: "open", project: fields, output });
    } else if (char === '"') {
      this.#token = { mode: "string", frame, text: project === true ? "" : null };
    } else {
      this.#token = { mode: "scalar", frame, text: project === true ? "" : null, literal: LITERALS[char],
        consumed: 0, number: "start" };
      this.#scanScalar(char);
    }
  }

  #save(frame, value) {
    if (frame.kind === "root") this.#result = value;
    else if (frame.output && Object.hasOwn(frame.project, frame.key)) frame.output[frame.key] = value;
  }
}
