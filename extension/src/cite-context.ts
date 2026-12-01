// Pure helpers: is the cursor inside a \cite{...} argument, and what edit
// inserts a citation key there. No DOM, no CodeMirror; unit tested.

/** How far around the cursor we look. Cite arguments are short. */
export const SCAN_LIMIT = 2000;

const CITE_NAME =
  /^(?:(?:no|paren|text|auto|foot|super|smart|full)?cite(?:p|t|alp|alt|author|year|yearpar|num|title|url|date|text)?|footcitetext|Cite|Citep|Citet|Citealp|Citealt|Citeauthor|Parencite|Textcite|Autocite|Footcite|Smartcite|Supercite|cites|parencites|textcites|autocites|footcites)$/;

export interface CiteContext {
  /** Command name without backslash or star, e.g. "citep". */
  command: string;
  /** Offsets into the text passed in. argFrom is just after "{". */
  argFrom: number;
  /** Just before the closing "}" (or end of scanned text if unclosed). */
  argTo: number;
  /** Whether a closing brace was found. */
  closed: boolean;
  /** Keys already in the argument, trimmed, without the one under the cursor. */
  otherKeys: string[];
  /** The key (or partial key) under the cursor, trimmed. "" if none. */
  partial: string;
  /** Range of `partial` in the text (equal when partial is ""). */
  tokenFrom: number;
  tokenTo: number;
}

export interface Edit {
  from: number;
  to: number;
  insert: string;
  /** Cursor position after applying the edit. */
  cursor: number;
}

/** A character at i is escaped when preceded by an odd number of backslashes. */
export function isEscaped(text: string, i: number): boolean {
  let n = 0;
  for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) n++;
  return n % 2 === 1;
}

export function isCiteCommand(name: string): boolean {
  return CITE_NAME.test(name);
}

/**
 * Walk back from `end` (exclusive) over optional args `[...]`, whitespace and a
 * star, and return the cite command name if the brace at `end` belongs to one.
 */
function commandBefore(text: string, end: number): string | null {
  let i = end - 1;
  const skipWs = () => {
    while (i >= 0 && /\s/.test(text[i]!)) i--;
  };
  skipWs();
  let skippedBraceGroup = false;
  // Up to two optional args, e.g. \cite[see][p.~3]{...}. Also \cites{a}{b}.
  for (let groups = 0; groups < 4; groups++) {
    if (text[i] === "]" && !isEscaped(text, i)) {
      let depth = 0;
      let j = i;
      for (; j >= 0 && i - j < 500; j--) {
        const c = text[j];
        if (isEscaped(text, j)) continue;
        if (c === "]") depth++;
        else if (c === "[") {
          depth--;
          if (depth === 0) break;
        }
      }
      if (j < 0 || text[j] !== "[") return null;
      i = j - 1;
      skipWs();
    } else if (text[i] === "}" && !isEscaped(text, i)) {
      // multicite commands: \cites{a}{b|}, \parencites[x]{a}[y]{b}
      let j = i - 1;
      while (j >= 0 && !((text[j] === "{" || text[j] === "}") && !isEscaped(text, j))) j--;
      if (j < 0 || text[j] !== "{") return null;
      i = j - 1;
      skipWs();
      skippedBraceGroup = true;
    } else break;
  }
  if (text[i] === "*") i--;
  const nameEnd = i + 1;
  while (i >= 0 && /[a-zA-Z]/.test(text[i]!)) i--;
  if (text[i] !== "\\" || isEscaped(text, i)) return null;
  const name = text.slice(i + 1, nameEnd);
  if (!name || !isCiteCommand(name)) return null;
  if (skippedBraceGroup && !/cites$/.test(name)) return null;
  return name;
}

/** Returns the cite context if `pos` is inside a cite key argument. */
export function findCiteContext(text: string, pos: number): CiteContext | null {
  if (pos < 0 || pos > text.length) return null;
  // Find the unescaped "{" that opens the group containing pos.
  let open = -1;
  for (let i = pos - 1; i >= 0 && pos - i <= SCAN_LIMIT; i--) {
    const c = text[i];
    if ((c === "{" || c === "}") && !isEscaped(text, i)) {
      if (c === "{") open = i;
      break;
    }
  }
  if (open < 0) return null;
  if (inComment(text, open)) return null;
  const command = commandBefore(text, open);
  if (!command) return null;

  let close = -1;
  for (let i = pos; i < text.length && i - pos <= SCAN_LIMIT; i++) {
    const c = text[i];
    if ((c === "{" || c === "}") && !isEscaped(text, i)) {
      if (c === "}") close = i;
      break;
    }
  }
  const argFrom = open + 1;
  const argTo = close >= 0 ? close : lineEnd(text, pos);
  // Token under the cursor: between commas.
  let tFrom = pos;
  while (tFrom > argFrom && text[tFrom - 1] !== ",") tFrom--;
  let tTo = pos;
  while (tTo < argTo && text[tTo] !== ",") tTo++;
  while (tFrom < tTo && /\s/.test(text[tFrom]!)) tFrom++;
  while (tTo > tFrom && /\s/.test(text[tTo - 1]!)) tTo--;
  // Cursor in whitespace before or after a key (", |key" or "key |"): an empty slot.
  if (pos < tFrom || pos > tTo) {
    tFrom = tTo = pos;
  }
  const partial = text.slice(tFrom, tTo);
  const all = text.slice(argFrom, argTo).split(",");
  const otherKeys: string[] = [];
  let off = argFrom;
  for (const raw of all) {
    const segFrom = off;
    const segTo = off + raw.length;
    off = segTo + 1;
    const k = raw.trim();
    if (!k) continue;
    if (tFrom >= segFrom && tTo <= segTo && partial) continue; // the one under the cursor
    otherKeys.push(k);
  }
  return { command, argFrom, argTo, closed: close >= 0, otherKeys, partial, tokenFrom: tFrom, tokenTo: tTo };
}

function lineEnd(text: string, pos: number): number {
  const nl = text.indexOf("\n", pos);
  return nl < 0 ? text.length : nl;
}

function inComment(text: string, i: number): boolean {
  const start = text.lastIndexOf("\n", i - 1) + 1;
  for (let j = start; j < i; j++) if (text[j] === "%" && !isEscaped(text, j)) return true;
  return false;
}

/**
 * The edit that puts `key` at the cursor.
 * - Inside a cite with a key under the cursor: replace that key.
 * - Inside a cite in an empty slot: insert, adding a comma where needed.
 * - Outside any cite (ctx null): insert "\cite{key}".
 */
export function computeInsert(text: string, pos: number, key: string, ctx: CiteContext | null): Edit {
  if (!ctx) {
    const insert = `\\cite{${key}}`;
    return { from: pos, to: pos, insert, cursor: pos + insert.length };
  }
  if (ctx.partial) {
    return { from: ctx.tokenFrom, to: ctx.tokenTo, insert: key, cursor: ctx.tokenFrom + key.length };
  }
  let before = pos - 1;
  while (before >= ctx.argFrom && /\s/.test(text[before]!)) before--;
  let after = pos;
  while (after < ctx.argTo && /\s/.test(text[after]!)) after++;
  const needLeading = before >= ctx.argFrom && text[before] !== ",";
  const needTrailing = after < ctx.argTo && text[after] !== ",";
  if (needLeading) {
    // "key |" -> "key, new|": put the comma right after the previous key.
    const from = before + 1;
    const insert = ", " + key + (needTrailing ? "," : "");
    return { from, to: pos, insert, cursor: from + 2 + key.length };
  }
  const insert = key + (needTrailing ? "," : "");
  return { from: pos, to: pos, insert, cursor: pos + key.length };
}
