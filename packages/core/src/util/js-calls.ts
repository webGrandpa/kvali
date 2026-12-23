/**
 * Reads the data that a piece of JavaScript hands to a function, without running any of it.
 *
 * Codex's newer models call their tools from short scripts, and the script's text is all that the
 * session file keeps of such a call:
 *
 *   const plan = [{ step: "Find the bug", status: "in_progress" }];
 *   await tools.update_plan({ plan });
 *
 * `readCalls` finds the calls and returns what they are given: objects, arrays, strings, numbers,
 * and variables the same script gives such a value. What the script only works out as it runs
 * (`steps.map(…)`, `done ? "a" : "b"`) comes back as `UNKNOWN`. A call written inside a string or a
 * comment is none.
 */

/** A value the script only works out when it runs. */
export const UNKNOWN: unique symbol = Symbol('worked out at run time');

/** Scripts are read up to here, and so many characters of them a second time at most. */
const MAX_CODE = 300_000;
const MAX_REREAD = 600_000;
const MAX_DEPTH = 24;
const MAX_ITEMS = 1_000;

const SPACE = /\s/;
const NAME_START = /[\p{L}_$]/u;
const NAME_PART = /[\p{L}\p{N}_$]/u;
const NUMBER = /-?(?:0[xX][\da-fA-F]+|(?:\d[\d_]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
const CLOSES: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
/** After one of these a slash begins a regular expression; after anything else it divides. */
const BEFORE_REGEX = /[([{,;:=!&|?+\-*%~^<>]/;
const WORD_BEFORE_REGEX = /^(?:return|typeof|case|in|of|do|else|void|delete|throw|await|yield)$/;

class Reader {
  readonly js: string;
  pos = 0;
  /** The script's variables that were given plain data. */
  readonly vars = new Map<string, unknown>();
  private depth = 0;
  private templates = 0;
  private reread = 0;

  constructor(js: string) {
    this.js = js.length > MAX_CODE ? js.slice(0, MAX_CODE) : js;
  }

  get done(): boolean {
    return this.pos >= this.js.length;
  }

  /** Back to an earlier place, to look for calls in what could not be read as data. */
  back(to: number): void {
    this.reread += this.pos - to;
    if (this.reread <= MAX_REREAD) this.pos = to;
  }

  /** Past spaces and comments; the sign that follows. */
  peek(): string | undefined {
    const { js } = this;
    while (this.pos < js.length) {
      const c = js[this.pos]!;
      if (SPACE.test(c)) this.pos += 1;
      else if (c === '/' && js[this.pos + 1] === '/') {
        const end = js.indexOf('\n', this.pos);
        this.pos = end < 0 ? js.length : end + 1;
      } else if (c === '/' && js[this.pos + 1] === '*') {
        const end = js.indexOf('*/', this.pos + 2);
        this.pos = end < 0 ? js.length : end + 2;
      } else return c;
    }
    return undefined;
  }

  name(): string | undefined {
    const start = this.pos;
    if (this.done || !NAME_START.test(this.js[start]!)) return undefined;
    let end = start + 1;
    while (end < this.js.length && NAME_PART.test(this.js[end]!)) end += 1;
    this.pos = end;
    return this.js.slice(start, end);
  }

  /** The text of the string that begins here. The `${…}` parts of a template read as "…". */
  private string(): string {
    const { js } = this;
    const quote = js[this.pos]!;
    let out = '';
    this.pos += 1;
    while (this.pos < js.length) {
      const c = js[this.pos]!;
      if (c === quote) {
        this.pos += 1;
        return out;
      }
      if (c === '\\') out += this.escape();
      else if (c === '$' && quote === '`' && js[this.pos + 1] === '{') {
        this.pos += 1;
        this.templates += 1;
        if (this.templates <= MAX_DEPTH) this.brackets();
        else this.pos = js.length; // templates in templates in templates: nobody's plan
        this.templates -= 1;
        out += '…';
      } else if (c === '\n' && quote !== '`') {
        return out; // no string after all
      } else {
        out += c;
        this.pos += 1;
      }
    }
    return out;
  }

  private escape(): string {
    const c = this.js[this.pos + 1] ?? '';
    const code = c === 'x' || c === 'u' ? /^(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]{1,6})\})/.exec(this.js.slice(this.pos + 1, this.pos + 10)) : null;
    if (code) {
      this.pos += 1 + code[0].length;
      const point = Number.parseInt(code[1] ?? code[2] ?? code[3]!, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : '';
    }
    this.pos += 2;
    if (c === 'n' || c === 't' || c === 'r') return ' ';
    return c === '\n' ? '' : c;
  }

  /** Whether the slash here begins a regular expression, going by what is before it. */
  private startsRegex(): boolean {
    let end = this.pos;
    while (end > 0 && SPACE.test(this.js[end - 1]!)) end -= 1;
    if (end === 0 || BEFORE_REGEX.test(this.js[end - 1]!)) return true;
    let start = end;
    while (start > 0 && end - start < 8 && NAME_PART.test(this.js[start - 1]!)) start -= 1;
    return WORD_BEFORE_REGEX.test(this.js.slice(start, end));
  }

  private regex(): void {
    let set = false;
    for (this.pos += 1; this.pos < this.js.length; this.pos += 1) {
      const c = this.js[this.pos]!;
      if (c === '\n') return;
      if (c === '\\') this.pos += 1;
      else if (c === '[') set = true;
      else if (c === ']') set = false;
      else if (c === '/' && !set) {
        this.pos += 1;
        return;
      }
    }
  }

  /** Past one piece of code, and what it was: a name, a sign, or `"` for a string. Empty at the end. */
  step(): string {
    const c = this.peek();
    if (c === undefined) return '';
    if (c === '"' || c === "'" || c === '`') {
      this.string();
      return '"';
    }
    if (c === '/' && this.startsRegex()) {
      this.regex();
      return '/';
    }
    const name = this.name();
    if (name !== undefined) return name;
    this.pos += 1;
    return c;
  }

  /** From an opening bracket to past the one that closes it. */
  private brackets(): void {
    const close: string[] = [];
    do {
      const c = this.step();
      if (c === '') return;
      if (CLOSES[c]) close.push(CLOSES[c]);
      else if (c === close[close.length - 1]) close.pop();
    } while (close.length);
  }

  /** Whether the expression ends here. */
  private ended(): boolean {
    const c = this.peek();
    return c === undefined || c === ',' || c === ')' || c === ']' || c === '}' || c === ';';
  }

  /** Past the rest of an expression. */
  private rest(): void {
    while (!this.ended()) {
      if (CLOSES[this.js[this.pos]!]) this.brackets();
      else this.step();
    }
  }

  /** The value of the expression here: plain data, or `UNKNOWN`. */
  value(): unknown {
    this.peek();
    this.depth += 1;
    const v = this.depth > MAX_DEPTH ? UNKNOWN : this.plain();
    this.depth -= 1;
    const end = this.pos;
    if (this.ended()) return v;
    // A statement may end with its line: `const a = [1]` and then, on the next, a name or a word.
    if (this.depth === 0 && NAME_START.test(this.js[this.pos]!) && this.js.slice(end, this.pos).includes('\n')) return v;
    this.rest();
    return UNKNOWN;
  }

  private plain(): unknown {
    const c = this.js[this.pos];
    if (c === undefined) return UNKNOWN;
    if (c === '"' || c === "'" || c === '`') return this.string();
    if (c === '[') return this.array();
    if (c === '{') return this.object();
    NUMBER.lastIndex = this.pos;
    const n = /[-.\d]/.test(c) ? NUMBER.exec(this.js) : null;
    if (n) {
      this.pos += n[0].length;
      return Number(n[0].replace(/_/g, ''));
    }
    const name = this.name();
    if (name === 'true') return true;
    if (name === 'false') return false;
    if (name === 'null' || name === 'undefined') return null;
    return name !== undefined && this.vars.has(name) ? this.vars.get(name) : UNKNOWN;
  }

  private array(): unknown {
    const out: unknown[] = [];
    this.pos += 1;
    for (;;) {
      const c = this.peek();
      if (c === undefined || out.length > MAX_ITEMS) return UNKNOWN;
      if (c === ']' || c === ',') {
        this.pos += 1;
        if (c === ']') return out;
        continue;
      }
      const at = this.pos;
      out.push(this.js.startsWith('...', at) ? UNKNOWN : this.value());
      if (this.pos === at) this.rest();
      if (this.pos === at) return UNKNOWN; // a bracket that closes nothing here
    }
  }

  private object(): unknown {
    const out = new Map<string, unknown>();
    this.pos += 1;
    for (;;) {
      const c = this.peek();
      if (c === undefined || out.size > MAX_ITEMS) return UNKNOWN;
      if (c === '}' || c === ',') {
        this.pos += 1;
        if (c === '}') return out;
        continue;
      }
      const at = this.pos;
      const key = c === '"' || c === "'" ? this.string() : this.name();
      const next = this.peek();
      if (key !== undefined && next === ':') {
        this.pos += 1;
        out.set(key, this.value());
      } else if (key !== undefined && (next === ',' || next === '}')) out.set(key, this.vars.has(key) ? this.vars.get(key) : UNKNOWN);
      else {
        // `...more`, a method, a key worked out at run time: nothing to read.
        this.rest();
        if (this.pos === at) return UNKNOWN;
      }
    }
  }
}

export interface JsCall {
  /** What it is given first: data (objects as a `Map`), or `UNKNOWN`. */
  given: unknown;
  /** It is what the script does instead of the call before it: in an `else` or a `catch`. */
  instead: boolean;
}

/** The script's calls of the function with this name (`tools.<name>(…)`, `<name>(…)`), in its order. */
export function readCalls(js: string, callee: string): JsCall[] {
  const out: JsCall[] = [];
  if (!js.includes(callee)) return out;
  const r = new Reader(js);
  let depth = 0;
  /** How deep the `else` or the `catch` began that the reader is in. */
  let other: number | undefined;
  while (!r.done) {
    const word = r.step();
    if (word === '{') depth += 1;
    else if (word === '}') {
      depth -= 1;
      if (other !== undefined && depth <= other) other = undefined;
    } else if (word === ';') {
      if (other === depth) other = undefined;
    } else if (word === 'else' || word === 'catch') other ??= depth;
    else if (word === 'const' || word === 'let' || word === 'var') {
      r.peek();
      const name = r.name();
      if (name === undefined || r.peek() !== '=') continue;
      r.pos += 1;
      const at = r.pos;
      const v = r.value();
      r.vars.set(name, v);
      // It can hold a call itself: `const r = await tools.update_plan(…)`.
      if (v === UNKNOWN) r.back(at);
    } else if (word === callee && r.peek() === '(') {
      r.pos += 1;
      const at = r.pos;
      const given = r.value();
      out.push({ given, instead: other !== undefined });
      if (given === UNKNOWN) r.back(at);
    }
  }
  return out;
}
