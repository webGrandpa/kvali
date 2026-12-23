/**
 * Which keys a TOML file sets, without a TOML parser: enough to know whether a setting is there and
 * whether a table can be added at the end. Values are kept as text.
 */
export interface TomlEntry {
  /** The whole path: `["tools", "web_search"]` for `web_search = …` under `[tools]`. */
  path: string[];
  /** A table's header has none. */
  value?: string;
  /** `[[…]]`: one of a list of tables. */
  list?: boolean;
}

const BARE = /[A-Za-z0-9_-]+/y;

/** The file's tables and keys in its order, or undefined when it cannot be read this way. */
export function tomlEntries(text: string): TomlEntry[] | undefined {
  const n = text.length;
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const out: TomlEntry[] = [];
  let table: string[] = [];

  const inline = (): void => {
    while (pos < n && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
  };
  const comment = (): void => {
    const end = text.indexOf('\n', pos);
    pos = end < 0 ? n : end;
  };
  /** Past spaces, line ends and comments. */
  const blank = (): void => {
    for (; pos < n; pos += 1) {
      const c = text[pos]!;
      if (c === '#') comment();
      if (pos < n && !/[ \t\r\n]/.test(text[pos]!)) return;
    }
  };
  /** Past the string that begins here. */
  const string = (): boolean => {
    const q = text[pos]!;
    const long = text.startsWith(q.repeat(3), pos);
    const mark = long ? q.repeat(3) : q;
    pos += mark.length;
    while (pos < n) {
      if (text[pos] === '\\' && q === '"') pos += 2;
      else if (text.startsWith(mark, pos)) {
        pos += mark.length;
        // Up to two more quotes may stand right before the closing three.
        if (long) while (text[pos] === q) pos += 1;
        return true;
      } else if (text[pos] === '\n' && !long) return false;
      else pos += 1;
    }
    return false;
  };
  const keyPath = (): string[] | undefined => {
    const parts: string[] = [];
    for (;;) {
      inline();
      const c = text[pos];
      if (c === '"' || c === "'") {
        const at = pos;
        if (!string()) return undefined;
        parts.push(text.slice(at + 1, pos - 1));
      } else {
        BARE.lastIndex = pos;
        const m = BARE.exec(text);
        if (!m) return undefined;
        pos += m[0].length;
        parts.push(m[0]);
      }
      inline();
      if (text[pos] !== '.') return parts;
      pos += 1;
    }
  };
  /** Past a value: it ends with its line, unless a bracket or a long string is open. */
  const value = (): string | undefined => {
    const at = pos;
    let depth = 0;
    while (pos < n) {
      const c = text[pos]!;
      if (c === '"' || c === "'") {
        if (!string()) return undefined;
        continue;
      }
      if (c === '#') {
        if (!depth) break;
        comment();
        continue;
      }
      if (c === '\n' && !depth) break;
      if (c === '[' || c === '{') depth += 1;
      if (c === ']' || c === '}') depth -= 1;
      if (depth < 0) return undefined;
      pos += 1;
    }
    return depth ? undefined : text.slice(at, pos).trim();
  };

  for (;;) {
    blank();
    if (pos >= n) return out;
    if (text[pos] === '[') {
      const list = text[pos + 1] === '[';
      pos += list ? 2 : 1;
      const path = keyPath();
      if (!path || !text.startsWith(list ? ']]' : ']', pos)) return undefined;
      pos += list ? 2 : 1;
      table = path;
      out.push(list ? { path, list } : { path });
    } else {
      const path = keyPath();
      if (!path || text[pos] !== '=') return undefined;
      pos += 1;
      const v = value();
      if (!v) return undefined;
      out.push({ path: [...table, ...path], value: v });
    }
    // Nothing but a comment may follow on the line.
    inline();
    if (text[pos] === '\r') pos += 1;
    if (pos < n && text[pos] !== '\n' && text[pos] !== '#') return undefined;
  }
}
