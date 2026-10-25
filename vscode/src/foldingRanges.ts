/**
 * Folding-range computation for compelem sources.
 *
 * Two families of ranges are produced:
 *
 *  1. **Paired HTML tags inside a template** — `h\`\`` templates in
 *     `.ts` / `.tsx`, and the `<template>` body of a `.ce` SFC. This is the
 *     original behaviour and applies to every supported language.
 *
 *  2. **`.ce` structural ranges** — the top-level section tags
 *     (`<template>` / `<script>` / `<style>` / `<cssvar>`) and every
 *     multi-line `{ ... }` block inside `<script>` and `<style>`.
 *
 * Why (2) has to exist: VS Code only falls back to *indentation-based*
 * folding when a language has **no** folding range provider. This extension
 * registers one for `compelem-ce`, so indentation folding is suppressed and
 * anything we fail to emit simply cannot be folded. The section tags and the
 * braces inside `<script>` / `<style>` were never emitted, hence the gap.
 *
 * This module deliberately imports nothing from `vscode`, so it can be run
 * from plain Node against the compiled `out/foldingRanges.js` (see
 * `scripts/probe-folding.mjs`).
 */

import {
  CE_SECTION_TAGS,
  findCeSections,
  findHTemplateRanges,
  findTemplateRanges,
  matchTagPairs,
  tokenizeTags,
  type CeSection,
  type CeSectionName,
} from "./htmlParser";

/** A folding range expressed in 0-based line numbers (VS Code convention). */
export interface LineRange {
  startLine: number;
  endLine: number;
}

// Section discovery (`findCeSections`, `CeSection`, …) is shared with the
// formatter and with the embedded-language virtual documents, so it lives in
// `htmlParser`. Re-exported here so callers that already reach for it through
// this module keep working.
export { CE_SECTION_TAGS };
export type { CeSection, CeSectionName };

// ---------------------------------------------------------------------------
// Line index
// ---------------------------------------------------------------------------

/** Offsets at which each line starts. `starts[0]` is always 0. */
export function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/** 0-based line number containing `offset` (binary search). */
function lineAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Brace matching
// ---------------------------------------------------------------------------

export type BraceMode = "js" | "css";

export interface BracePair {
  /** Offset of `{`. */
  open: number;
  /** Offset of the matching `}`. */
  close: number;
}

/** Skip a `'` / `"` quoted string starting at `i` (the opening quote). */
function skipQuoted(text: string, i: number, end: number): number {
  for (let j = i + 1; j < end; j++) {
    const c = text[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "\n") return j; // unterminated — stop at the line break
    if (c === text[i]) return j + 1;
  }
  return end;
}

/** Skip a line comment (`// ...`) starting at `i`. Returns the newline offset. */
function skipLineComment(text: string, i: number, end: number): number {
  const nl = text.indexOf("\n", i + 2);
  return nl < 0 || nl > end ? end : nl;
}

/** Skip a block comment (`/* ... *\/`) starting at `i`. */
function skipBlockComment(text: string, i: number, end: number): number {
  const close = text.indexOf("*/", i + 2);
  return close < 0 || close + 1 > end ? end : close + 2;
}

/**
 * Skip a template literal starting at `i` (the opening backtick). The
 * `${ ... }` interpolations are skipped as balanced expressions so that a
 * backtick nested inside one does not terminate the literal early.
 */
function skipTemplateLiteral(text: string, i: number, end: number): number {
  let j = i + 1;
  while (j < end) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") return j + 1;
    if (c === "$" && text[j + 1] === "{") {
      j = skipBalancedExpr(text, j + 1, end);
      continue;
    }
    j++;
  }
  return end;
}

/**
 * Skip a `{ ... }` expression starting at `i` (which points at the `{`).
 * Understands nested braces, quoted strings, template literals and comments.
 */
function skipBalancedExpr(text: string, i: number, end: number): number {
  let depth = 1;
  let j = i + 1;
  while (j < end) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      j = skipQuoted(text, j, end);
      continue;
    }
    if (c === "`") {
      j = skipTemplateLiteral(text, j, end);
      continue;
    }
    if (c === "/" && text[j + 1] === "/") {
      j = skipLineComment(text, j, end);
      continue;
    }
    if (c === "/" && text[j + 1] === "*") {
      j = skipBlockComment(text, j, end);
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return end;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

/**
 * True when a `/` seen right after `prev` can only start a regular expression
 * literal (and is therefore *not* a division operator). `prev` is the last
 * significant code character, or the trailing word when it is an identifier.
 */
function canStartRegex(prev: string): boolean {
  if (prev === "") return true;
  if (/[([{,;:=!&|?+\-*%~^<>]/.test(prev)) return true;
  return REGEX_PRECEDING_KEYWORDS.has(prev);
}

/**
 * Skip a regular expression literal starting at `i` (the `/`). Returns the
 * offset just after the closing `/` + flags, or `i` when this does not look
 * like a regex literal (e.g. a division, or a `/` on its own line).
 */
function skipRegexLiteral(text: string, i: number, end: number): number {
  let inClass = false;
  let j = i + 1;
  while (j < end) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "\n") return i; // regex literals cannot span lines
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") {
      inClass = true;
    } else if (c === "/") {
      j++;
      while (j < end && /[a-z]/i.test(text[j])) j++;
      return j;
    }
    j++;
  }
  return i;
}

/**
 * Match every `{ ... }` pair inside `[start, end)`.
 *
 * `mode` selects the comment syntax:
 *  - `"js"`  — `//` line comments, `/* *\/` block comments, template literals
 *              (with `${}` nesting) and regex literals;
 *  - `"css"` — `/* *\/` block comments only.
 *
 * Quoted strings and escapes are handled in both modes so that a brace inside
 * a `content: "}"` or a `url("...")` value never opens a range.
 */
export function matchBraces(
  text: string,
  start: number,
  end: number,
  mode: BraceMode
): BracePair[] {
  const pairs: BracePair[] = [];
  const stack: number[] = [];
  let prev = "";
  let i = start;

  while (i < end) {
    const c = text[i];

    if (c === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i, end);
      prev = "/";
      continue;
    }

    if (mode === "js") {
      if (c === "/" && text[i + 1] === "/") {
        i = skipLineComment(text, i, end);
        prev = "/";
        continue;
      }
      if (c === "/" && canStartRegex(prev)) {
        const next = skipRegexLiteral(text, i, end);
        if (next > i) {
          i = next;
          prev = "/";
          continue;
        }
      }
      if (c === "`") {
        i = skipTemplateLiteral(text, i, end);
        prev = "`";
        continue;
      }
    }

    if (c === '"' || c === "'") {
      i = skipQuoted(text, i, end);
      prev = c;
      continue;
    }

    if (c === "{") {
      stack.push(i);
      prev = c;
      i++;
      continue;
    }
    if (c === "}") {
      const open = stack.pop();
      if (open !== undefined) pairs.push({ open, close: i });
      prev = c;
      i++;
      continue;
    }

    if (!/\s/.test(c)) {
      // Track the last significant token so `canStartRegex` can tell a regex
      // literal apart from a division. Words are collapsed to their last
      // character except when they end a `return`-style keyword.
      if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < end && /[A-Za-z0-9_$]/.test(text[j])) j++;
        const word = text.slice(i, j);
        prev = REGEX_PRECEDING_KEYWORDS.has(word) ? word : c;
        i = j;
        continue;
      }
      prev = c;
    }
    i++;
  }

  return pairs;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Compute every folding range for a document.
 *
 * @param text  the raw document text
 * @param isCe  true for `.ce` SFC files (`languageId === "compelem-ce"`),
 *              false for `.ts` / `.tsx`
 */
export function computeFoldingRanges(text: string, isCe: boolean): LineRange[] {
  const starts = buildLineStarts(text);
  const out: LineRange[] = [];
  const seen = new Set<string>();

  /** Map an offset pair to a line range, dropping same-line duplicates. */
  const push = (startOffset: number, endOffset: number): void => {
    if (endOffset < startOffset) return;
    const startLine = lineAt(starts, startOffset);
    const endLine = lineAt(starts, endOffset);
    if (endLine <= startLine) return; // nothing to fold
    const key = `${startLine}:${endLine}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ startLine, endLine });
  };

  const sections = isCe ? findCeSections(text) : [];
  // 1) Paired HTML tags inside templates (`.ts`/`.tsx` h`` and `.ce` template).
  for (const range of findTemplateRanges(text, isCe)) {
    for (const p of matchTagPairs(tokenizeTags(text, range))) {
      if (p.open.start === p.close.tagEnd) continue;
      push(p.open.start, p.close.tagEnd);
    }
  }

  // 1b) `.ce` only: `h\`\`` bodies nested inside `${...}` interpolations.
  //
  // `tokenizeTags` skips an interpolation wholesale, which is right for the
  // *outer* template: `${this.x}` is TypeScript, not markup. But directive
  // branches put markup back inside the interpolation —
  // `${ifElse(cond, () => h\`<div>…</div>\`)}` — and those tags never reach
  // `matchTagPairs`, so every directive-controlled block stayed unfoldable.
  // Tokenizing each `h\`\`` body on its own recovers them; `push` already
  // de-duplicates against the outer pass.
  if (isCe) {
    for (const sec of sections) {
      if (sec.name !== "template" && sec.name !== "script") continue;
      for (const range of findHTemplateRanges(
        text,
        sec.contentStart,
        sec.contentEnd
      )) {
        for (const p of matchTagPairs(tokenizeTags(text, range))) {
          if (p.open.start === p.close.tagEnd) continue;
          push(p.open.start, p.close.tagEnd);
        }
      }
    }
  }

  // 2) `.ce` only: section tags + braces inside <script> / <style>.
  if (isCe) {
    for (const sec of sections) {
      push(sec.openStart, sec.closeEnd);
      if (sec.name === "script" || sec.name === "style") {
        const mode: BraceMode = sec.name === "script" ? "js" : "css";
        for (const b of matchBraces(text, sec.contentStart, sec.contentEnd, mode)) {
          push(b.open, b.close);
        }
      }
    }
  }

  out.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  return out;
}
