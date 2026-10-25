
/**
 * A small, dependency-free HTML tokenizer that operates on the *raw* document
 * text of a `.ts` file. It understands the compelem `h\`\`` tagged-template
 * syntax, including:
 *
 *   - template interpolation `${ ... }`
 *   - nested template literals / braces / single & double quoted strings
 *     inside `${ ... }`
 *   - quoted attribute values that themselves contain `${ ... }`
 *   - self closing tags `<div />`, void tags and `<!-- comments -->`
 *
 * All offsets are document-character offsets, so they can be mapped straight
 * back to `vscode.Position` ranges for the editor.
 */

export interface AttrInfo {
  /** Attribute prefix: '', '@', '.', '?', '*' */
  prefix: string;
  /** Attribute key (without the prefix). */
  key: string;
  /** `prefix + key` */
  full: string;
  /** Raw value text (quotes stripped). Empty string for boolean attributes. */
  value: string;
  hasValue: boolean;
  /** Absolute document offset of the first attribute prefix char. */
  start: number;
  /** Absolute document offset just after the attribute. */
  end: number;
  /** Absolute document offset of the key (first char after the prefix). */
  keyStart: number;
  /** Absolute document offset just after the key (first char of `=` or whitespace or `>`). */
  keyEnd: number;
      /** Absolute document offset of the first value char (after opening quote). */
  valueStart: number;
  /**
   * Absolute document offset of the opening quote char for a quoted value.
   * For unquoted values or boolean attributes this is -1. The span
   * `[quoteStart, end)` covers the whole `string.quoted.*.*` token.
   */
  quoteStart: number;
}

export interface TagInfo {
  kind: "open" | "close";
  name: string;
  /** Absolute offset of '<' (or '</'). */
  start: number;
  /** Absolute offset of the tag name start. */
  nameStart: number;
  /** Absolute offset just after the tag name. */
  nameEnd: number;
  /** Absolute offset just after '>' or '/>'. */
  tagEnd: number;
  attrs: AttrInfo[];
  selfClosing: boolean;
  /** Optional namespace when tags like `svg:path` or `xlink` are used. */
  ns?: string;
  /**
   * `${...}` expressions found as direct attribute injections in the tag's
   * attribute area (i.e. not inside quoted attribute values). Each entry's
   * `start` points at the `$` and `end` is just after the closing `}`.
   */
  directiveExprs: TemplateRange[];
}

export interface TemplateRange {
  start: number;
  end: number;
}

export interface TagPair {
  open: TagInfo;
  close: TagInfo;
}

/** HTML void elements that never need a closing tag. */
export const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

// ---------------------------------------------------------------------------
// Template-literal discovery
// ---------------------------------------------------------------------------

/** Skip a single/double quoted string starting at `i` (the opening quote). */
function skipQuoted(text: string, i: number, q: string): number {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === q) return j + 1;
  }
  return text.length;
}

/** Skip a template literal starting at `i` (the opening backtick). */
function skipTemplateLiteral(text: string, i: number): number {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") return j + 1;
    if (c === "$" && n === "{") {
      j = skipTemplateExpr(text, j + 1) - 1;
      continue;
    }
  }
  return text.length;
}

/**
 * Skip a `${...}` expression starting at `i` (which points at the '{').
 * Correctly skips nested braces, brackets, parens, quoted strings and nested
 * template literals. Returns the offset just after the matching '}'.
 */
function skipTemplateExpr(text: string, i: number): number {
  let depth = 1;
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "'") {
      j = skipQuoted(text, j, "'") - 1;
      continue;
    }
    if (c === '"') {
      j = skipQuoted(text, j, '"') - 1;
      continue;
    }
    if (c === "`") {
      j = skipTemplateLiteral(text, j) - 1;
      continue;
    }
    if (c === "$" && n === "{") {
      depth++;
      j++;
      continue;
    }
    if (c === "{") {
      depth++;
      continue;
    }
    if (c === "}") {
      depth--;
      if (depth === 0) return j + 1;
      continue;
    }
  }
  return text.length;
}

/**
 * Skip a balanced `{ ... }` starting at `i` (which points at the opening
 * brace). Braces inside `'` / `"` strings, template literals and `//` · `/* *\/`
 * comments do not count towards the depth, so `{a: "}"}` is handled.
 *
 * Returns the offset just after the matching `}` — or `text.length` when the
 * brace never closes (the user is still typing), which callers treat as
 * "runs to end of file".
 *
 * Used to locate JS block bodies (e.g. a `{ … }` arrow body in `<script>`).
 */
export function skipJsBraces(text: string, i: number): number {
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "/" && n === "/") {
      while (j < text.length && text[j] !== "\n") j++;
      continue;
    }
    if (c === "/" && n === "*") {
      const e = text.indexOf("*/", j + 2);
      j = e < 0 ? text.length : e + 1;
      continue;
    }
    if (c === "'" || c === '"') {
      j = skipQuoted(text, j, c) - 1;
      continue;
    }
    if (c === "`") {
      j = skipTemplateLiteral(text, j) - 1;
      continue;
    }
    if (c === "{") {
      depth++;
      continue;
    }
    if (c === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return text.length;
}

/**
 * Find the offset of the backtick that closes an `h\`\`` template that starts
 * at `hOffset`. Returns -1 when the template is unterminated.
 */
function findTemplateEnd(text: string, hOffset: number): number {
  const start = hOffset + 2; // skip 'h`'
  for (let j = start; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") return j;
    if (c === "$" && n === "{") {
      j = skipTemplateExpr(text, j + 1) - 1;
      continue;
    }
  }
  return -1;
}

/**
 * Local names bound to compelem's `h` (the view-template tag function).
 * Matches `import { h } from 'compelem'` and `import { h as view } from
 * 'compelem'`; always includes `h` itself. The compiler tracks the same
 * aliases, so a renamed import must not blind every template feature.
 */
function hTemplateAliases(text: string): string[] {
  const names = new Set<string>(["h"]);
  const re = /import\s*\{([^}]*)\}\s*from\s*['"]compelem['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    for (const spec of m[1].split(",")) {
      const parts = spec.trim().split(/\s+as\s+/);
      if (parts[0] && parts[0].trim() === "h") {
        const local = (parts[1] || parts[0]).trim();
        if (local) names.add(local);
      }
    }
  }
  return [...names];
}

/**
 * Locate every `h\`\`` template literal in a piece of TypeScript source.
 * The tag identifier is matched so that `this.h\`\`` / `.h\`\`` are ignored,
 * and import aliases of `h` are recognised.
 *
 * `isCeFile` is tri-state:
 *  - `true`  → treat the text as an SFC: ranges are the `<template>` bodies;
 *  - `false` → treat the text as plain TypeScript: ranges are the `h\`\``
 *    template literals only;
 *  - `undefined` (legacy callers) → auto-detect by looking for a `<template>`
 *    tag.
 *
 * Passing an explicit boolean matters because auto-detection misfires on a
 * `.ts` file whose `h\`\`` template happens to contain a literal `<template>`
 * element — that file is *not* an SFC.
 */
export function findTemplateRanges(text: string, isCeFile?: boolean): TemplateRange[] {
  const ranges: TemplateRange[] = [];

  // Explicit value wins; only auto-detect when the caller did not decide.
  const ce = isCeFile ?? /<template\b[^>]*>/.test(text);

  if (ce) {
    // For .ce files, find <template>...</template> content
    const TEMPLATE_RE = /<template\b[^>]*>([\s\S]*?)<\/template>/gi;
    let m: RegExpExecArray | null;
    while ((m = TEMPLATE_RE.exec(text)) !== null) {
      const contentStart = m.index + m[0].indexOf('>') + 1;
      const contentEnd = contentStart + m[1].length;
      ranges.push({ start: contentStart, end: contentEnd });
    }
    return ranges;
  }

  return findHTemplateRanges(text);
}

/**
 * Locate every `h\`\`` template literal inside `[from, to)`.
 *
 * `findTemplateRanges` only answers "which range is the *outer* template"
 * for a `.ce` file: it returns the `<template>` body and stops there. Inside
 * that body the markup is routinely wrapped in a directive, and every branch
 * is a fresh `h\`\`` template literal:
 *
 * ```html
 * ${ifElse(cond, () => h`
 *    <div>…</div>
 * `)}
 * ```
 *
 * `tokenizeTags` skips `${...}` interpolations wholesale, so those bodies are
 * invisible to the outer pass — no tag pairing, no folding, no completion
 * inside them. This helper tokenizes them on their own. Offsets are absolute
 * (computed against `text`), so callers can mix the results with ranges that
 * came from the outer template.
 *
 * Aliases follow the same `import { h as view }` rule as the `.ts` path.
 */
export function findHTemplateRanges(
  text: string,
  from = 0,
  to = text.length
): TemplateRange[] {
  const ranges: TemplateRange[] = [];
  if (to <= from) return ranges;

  const body = text.slice(from, to);
  const aliases = hTemplateAliases(text).map((a) =>
    a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  const re = new RegExp(`(^|[^.\\w])(?:${aliases.join("|")})\``, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const hOffset = from + m.index + m[1].length;
    const end = findTemplateEnd(text, hOffset);
    if (end < 0) {
      // Unterminated template (user is still typing) — treat the end of the
      // scanned window as the template end so completion / auto-insert work.
      ranges.push({ start: hOffset + 2, end: to });
    } else {
      ranges.push({ start: hOffset + 2, end });
    }
  }
  return ranges;
}

/**
 * Find the innermost (smallest) `h\`\`` template range containing `offset`.
 * This is critical for nested h`` templates (e.g. h`` inside forEach/ifTrue
 * callbacks) — the outer template range would skip `${...}` interpolations
 * when tokenized, causing inner template tags to be invisible.
 *
 * Also works with `.ce` files by auto-detecting `<template>` content.
 */
export function findInnermostTemplateRange(
  text: string,
  offset: number
): TemplateRange | undefined {
  const all = findMarkupRanges(text);
  let best: TemplateRange | undefined;
  for (const r of all) {
    if (offset >= r.start && offset <= r.end + 1) {
      if (!best || (r.end - r.start) < (best.end - best.start)) {
        best = r;
      }
    }
  }
  return best;
}

/**
 * Every range whose content is markup, i.e. every range `tokenizeTags` can be
 * pointed at:
 *
 *  - `.ts` / `.tsx` / `.js`: each `h`\`\`` template body;
 *  - `.ce`: the `<template>` body **plus** every `h`\`\`` body nested inside
 *    the `<template>` / `<script>` sections.
 *
 * Why the second half has to exist: `tokenizeTags` skips a `${…}`
 * interpolation wholesale, which is right for `${this.count}` — that is
 * TypeScript, not markup. But directives put markup back *inside* the
 * interpolation:
 *
 * ```html
 * ${ifElse(ok, () => h`<div class="x">…</div>`)}
 * ```
 *
 * Read through the outer `<template>` range alone, that whole branch is one
 * opaque `${…}` and none of its tags exist. Emitting each `h`\`\`` body as its
 * own range brings them back for folding, tag matching and directive colouring.
 */
export function findMarkupRanges(
  text: string,
  isCeFile?: boolean
): TemplateRange[] {
  const ce = isCeFile ?? /<template\b[^>]*>/.test(text);
  const out = findTemplateRanges(text, ce);
  if (!ce) return out;

  for (const sec of findCeSections(text)) {
    if (sec.name !== "template" && sec.name !== "script") continue;
    out.push(...findHTemplateRanges(text, sec.contentStart, sec.contentEnd));
  }

  // A nested body is reported by both passes (outer template + its own h``
  // scan); keep one entry per range and order the result by position so
  // "innermost range containing offset" is stable.
  const seen = new Set<string>();
  const unique: TemplateRange[] = [];
  for (const r of out.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const key = `${r.start}:${r.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(r);
  }
  return unique;
}

/**
 * Offsets of the two tag *names* to highlight for the tag pair surrounding
 * `offset` — the open tag's name and the matching close tag's name.
 *
 * Returns an empty array when the cursor is not inside a paired tag. The
 * innermost markup range wins, so an `h`\`\`` body inside a directive branch
 * is matched against itself rather than against the outer template.
 */
export function findTagMatchRanges(
  text: string,
  offset: number,
  isCeFile?: boolean
): TemplateRange[] {
  let best: TemplateRange | undefined;
  for (const r of findMarkupRanges(text, isCeFile)) {
    if (offset < r.start || offset > r.end + 1) continue;
    if (!best || r.end - r.start < best.end - best.start) best = r;
  }
  if (!best) return [];

  const tags = tokenizeTags(text, best);
  const pair = pairContainingTag(matchTagPairs(tags), offset);
  if (!pair) return [];
  return [
    { start: pair.open.nameStart, end: pair.open.nameEnd },
    { start: pair.close.nameStart, end: pair.close.nameEnd },
  ];
}

/**
 * Collect the top-level interpolation ranges inside a template body.
 * Nested interpolations (inside another interpolation) are not returned —
 * the outer one already covers them.
 *
 * Interpolations are always `${ ... }`: a compelem template has one flavour,
 * whether it lives in an `h`\`\` literal or in a `.ce` `<template>` body.
 */
export function findInterpolations(
  text: string,
  range: TemplateRange
): TemplateRange[] {
  const exprs: TemplateRange[] = [];
  for (let j = range.start; j < range.end; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "$" && n === "{") {
      const end = skipTemplateExpr(text, j + 1);
      exprs.push({ start: j, end });
      j = end - 1;
    }
  }
  return exprs;
}


// ---------------------------------------------------------------------------
// Tag tokenization
// ---------------------------------------------------------------------------

/** Skip a quoted attribute value (may contain ${...}) starting at `i`. */
function skipAttrValue(text: string, i: number, q: string): number {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === q) return j + 1;
    if (c === "$" && n === "{") {
      j = skipTemplateExpr(text, j + 1) - 1;
      continue;
    }
  }
  return text.length;
}

interface TagResult {
  tag: TagInfo;
  next: number;
}

function parseTag(text: string, i: number, end: number): TagResult | null {
  let j = i + 1;
  let kind: "open" | "close" = "open";
  if (text[j] === "/") {
    kind = "close";
    j++;
  }
  while (j < end && /\s/.test(text[j])) j++;
  const nameStart = j;
  while (j < end && /[\w:-]/.test(text[j])) j++;
  if (j === nameStart) return null; // '<' followed by nothing valid (e.g. comment)
  const nameEnd = j;
  const rawName = text.slice(nameStart, nameEnd);
  let name = rawName;
  let ns: string | undefined;
  const colon = rawName.indexOf(":");
  if (colon > 0 && !rawName.startsWith("--")) {
    ns = rawName.slice(0, colon);
    name = rawName.slice(colon + 1);
  }

  // Closing tags have no attributes.
  if (kind === "close") {
    while (j < end && /\s/.test(text[j])) j++;
    if (text[j] === ">") j++;
    const tag: TagInfo = {
      kind,
      name,
      start: i,
      nameStart,
      nameEnd,
      tagEnd: j,
      attrs: [],
      selfClosing: false,
      ns,
      directiveExprs: [],
    };
    return { tag, next: j };
  }

  const attrs: AttrInfo[] = [];
  const directiveExprs: TemplateRange[] = [];
  let selfClosing = false;

  while (j < end) {
    while (j < end && /\s/.test(text[j])) j++;
    if (j >= end) break;
    const c = text[j];
    if (c === "$" && text[j + 1] === "{") {
      const exprStart = j;
      j = skipTemplateExpr(text, j + 1); // dynamic attribute injection
      directiveExprs.push({ start: exprStart, end: j });
      continue;
    }
    if (c === ">") {
      j++;
      break;
    }
    if (c === "/" && text[j + 1] === ">") {
      selfClosing = true;
      j += 2;
      break;
    }
    if (c === "<" || c === "`" || c === "'" || c === '"') {
      j++;
      continue;
    }

    const attrStart = j;
    let prefix = "";
    const pc = text[j];
    if (pc === "@" || pc === "." || pc === "?" || pc === "*") {
      prefix = pc;
      j++;
    }
    const keyStart = j;
    while (j < end && /[\w.:-]/.test(text[j])) j++;
    const keyEnd = j;
    if (keyEnd === keyStart) {
      if (prefix) {
        // A bare directive prefix with no key yet (e.g. the user just typed
        // `@`) — stop the tag right here instead of scanning further (which
        // could swallow `</div>` as attributes).
        break;
      }
      // A stray character without a prefix (e.g. `/` while typing `<div /`)
      // — skip it and keep parsing so attributes on the next line work.
      j++;
      continue;
    }
    const key = text.slice(keyStart, keyEnd);

    let value = "";
    let hasValue = false;
    let valueStart = -1;
    let quoteStart = -1;
    while (j < end && /\s/.test(text[j])) j++;
    if (text[j] === "=") {
      hasValue = true;
      j++;
      while (j < end && /\s/.test(text[j])) j++;
      if (j < end && (text[j] === '"' || text[j] === "'")) {
        const q = text[j];
        quoteStart = j;
        const vStart = j + 1;
        valueStart = vStart;
        const vEnd = skipAttrValue(text, j, q);
        value = text.slice(vStart, Math.max(vStart, vEnd - 1));
        j = vEnd;
      } else {
        const vStart = j;
        valueStart = vStart;
        while (j < end && !/[\s>]/.test(text[j])) j++;
        value = text.slice(vStart, j);
      }
    }

    attrs.push({
      prefix,
      key,
      full: prefix + key,
      value,
      hasValue,
      start: attrStart,
      // Boolean attributes (no `=value`) must end at the key so the token
      // does NOT swallow the whitespace that follows. Previously `end` was
      // always `j`, which — for value-less attrs — pointed past the skipped
      // whitespace before `>` / `/>`. That made the token contain trailing
      // newlines/indentation, and `renderOpenTag` re-emitted them as blank
      // lines that grew on every formatting pass.
      end: hasValue ? j : keyEnd,
      keyStart,
      keyEnd,
      valueStart,
      quoteStart,
    });
  }

  const tag: TagInfo = {
    kind,
    name,
    start: i,
    nameStart,
    nameEnd,
    tagEnd: j,
    attrs,
    selfClosing,
    ns,
    directiveExprs,
  };
  return { tag, next: j };
}

/**
 * Tokenize all HTML tags inside a template literal. `range` should come from
 * `findTemplateRanges` / `findMarkupRanges`. Interpolations are skipped whole,
 * so a `<` inside `${ a < b }` never spawns a bogus tag.
 */
export function tokenizeTags(text: string, range: TemplateRange): TagInfo[] {
  const tags: TagInfo[] = [];
  const exprs = findInterpolations(text, range);
  const skipExpr = (p: number): number => {
    for (const e of exprs) if (p >= e.start && p < e.end) return e.end;
    return p;
  };
  let i = range.start;
  while (i < range.end) {
    i = skipExpr(i);
    if (i >= range.end) break;
    if (text[i] === "<") {
      const r = parseTag(text, i, range.end);
      if (r) {
        tags.push(r.tag);
        i = r.next;
        continue;
      }
    }
    i++;
  }
  return tags;
}


// ---------------------------------------------------------------------------
// Tag pairing
// ---------------------------------------------------------------------------

export function matchTagPairs(tags: TagInfo[]): TagPair[] {
  const pairs: TagPair[] = [];
  const stack: TagInfo[] = [];
  for (const t of tags) {
    if (t.kind === "open") {
      if (t.selfClosing || VOID_TAGS.has(t.name.toLowerCase())) continue;
      stack.push(t);
    } else {
      let matchIdx = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name.toLowerCase() === t.name.toLowerCase()) {
          matchIdx = k;
          break;
        }
      }
      if (matchIdx >= 0) {
        const open = stack.splice(matchIdx, 1)[0];
        pairs.push({ open, close: t });
      }
    }
  }
  return pairs;
}

/**
 * Return the smallest tag pair that contains a given document offset.
 * Used by the tag-match highlighting and by the definition provider.
 */
export function pairContainingTag(
  pairs: TagPair[],
  offset: number
): TagPair | undefined {
  let best: TagPair | undefined;
  for (const p of pairs) {
    if (offset >= p.open.start && offset <= p.close.tagEnd) {
      const size = p.close.tagEnd - p.open.start;
      if (!best || size < best.close.tagEnd - best.open.start) best = p;
    }
  }
  return best;
}

/**
 * True when `offset` lies inside an HTML comment (`<!-- ... -->`) within the
 * given template range. Unterminated comments (still being typed) cover the
 * rest of the range.
 */
export function isInsideHtmlComment(
  text: string,
  range: TemplateRange,
  offset: number
): boolean {
  let i = range.start;
  while (i < range.end && i <= offset) {
    const s = text.indexOf("<!--", i);
    if (s < 0 || s > offset || s >= range.end) return false;
    const e = text.indexOf("-->", s + 4);
    if (e < 0 || e >= range.end) return offset >= s;
    if (offset >= s && offset <= e) return true;
    i = e + 3;
  }
  return false;
}

/**
 * Every HTML comment (`<!-- ... -->`, markers included) inside a template
 * range. An unterminated comment extends to the end of the range.
 */
export function findHtmlCommentRanges(
  text: string,
  range: TemplateRange
): TemplateRange[] {
  const out: TemplateRange[] = [];
  let i = range.start;
  while (i < range.end) {
    const s = text.indexOf("<!--", i);
    if (s < 0 || s >= range.end) break;
    const e = text.indexOf("-->", s + 4);
    if (e < 0 || e >= range.end) {
      out.push({ start: s, end: range.end });
      break;
    }
    out.push({ start: s, end: e + 3 });
    i = e + 3;
  }
  return out;
}


/**
 * Find every `<cssvar>` section content range in the document.
 * Used for `this.` completion inside cssvar blocks.
 */
export function findCssvarRanges(text: string): TemplateRange[] {
  const ranges: TemplateRange[] = [];
  const CSSVAR_RE = /<cssvar\b[^>]*>([\s\S]*?)<\/cssvar>/gi;
  let m: RegExpExecArray | null;
  while ((m = CSSVAR_RE.exec(text)) !== null) {
    const contentStart = m.index + m[0].indexOf('>') + 1;
    const contentEnd = contentStart + m[1].length;
    ranges.push({ start: contentStart, end: contentEnd });
  }
  return ranges;
}


// ---------------------------------------------------------------------------
// `.ce` SFC sections
// ---------------------------------------------------------------------------

/** Top-level section tags recognised in a `.ce` SFC. */
export const CE_SECTION_TAGS = ["template", "script", "style", "cssvar"] as const;
export type CeSectionName = (typeof CE_SECTION_TAGS)[number];

export interface CeSection {
  name: CeSectionName;
  /** Offset of `<` of the opening tag. */
  openStart: number;
  /** Offset just after `>` of the opening tag (start of the body). */
  contentStart: number;
  /** Offset of `<` of the closing tag (end of the body). */
  contentEnd: number;
  /** Offset just after `>` of the closing tag. */
  closeEnd: number;
  /** Raw opening tag text, e.g. `<template>`. */
  openTag: string;
}

/**
 * Locate the top-level section tags of a `.ce` SFC. Sections are siblings (no
 * nesting among them), so a non-greedy per-tag regex is enough — and it is far
 * more robust than running the HTML tokenizer over `<script>` / `<style>`
 * bodies, which contain `<` (generics, comparisons) and `{}`.
 *
 * Shared by folding, formatting and the embedded-language virtual documents.
 */
export function findCeSections(text: string): CeSection[] {
  const out: CeSection[] = [];
  const re = /<(template|script|style|cssvar)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const name = m[1].toLowerCase() as CeSectionName;
    const openStart = m.index;
    const contentStart = openStart + m[0].indexOf(">") + 1;
    // NOTE: group 2 is the attribute text, group 3 the body. Reading the body
    // off the wrong group silently truncates it to the length of the tag name.
    const contentEnd = contentStart + m[3].length;
    const section: CeSection = {
      name,
      openStart,
      contentStart,
      contentEnd,
      closeEnd: openStart + m[0].length,
      openTag: text.slice(openStart, contentStart),
    };
    out.push(section);
  }
  return out;
}

/** The `template` section of a `.ce` document, if any. */
export function findCeTemplateSection(text: string): CeSection | undefined {
  return findCeSections(text).find((s) => s.name === "template");
}

/**
 * Section spans **as the build reads them**, i.e. restricted to what the SFC
 * parser's own regexes accept (`vite/sfc/src/parser.ts`):
 *
 *   TAG_RE        /^<(template|script|style|cssvar)(\s[^>]*)?>\s*\n/gm
 *   CLOSE_TAG_RE  /^<\/(template|script|style|cssvar)>\s*$/gm
 *
 * Two consequences that {@link findCeSections} deliberately does not have:
 *
 *  - a section tag **must start at column 0** — an indented `<script>` is not a
 *    section at all to the build;
 *  - the opening tag must be followed by a newline, so `<script>class X {}</script>`
 *    on one line is not a section either.
 *
 * Both of those used to be *silent*: the block simply vanished, and a `.ce` with
 * a `<template>` then failed with "必须在 `<script>` 里声明恰好一个组件类" —
 * pointing at the class, never at the indentation that caused it.
 *
 * Scanning stops at the first unbalanced pair (the build throws "Unclosed"),
 * so a half-typed `</script>` never makes the editor claim there is no script.
 */
export function findCeSectionsColumn0(text: string): CeSection[] {
  const out: CeSection[] = [];
  const tagRe = /^<(template|script|style|cssvar)(\s[^>]*)?>\s*\n/gm;
  const closeRe = /^<\/(template|script|style|cssvar)>\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(text)) !== null) {
    const name = m[1].toLowerCase() as CeSectionName;
    const contentStart = m.index + m[0].length;
    closeRe.lastIndex = contentStart;
    const close = closeRe.exec(text);
    if (!close || close[1].toLowerCase() !== name) break;
    out.push({
      name,
      openStart: m.index,
      contentStart,
      contentEnd: close.index,
      closeEnd: close.index + close[0].length,
      openTag: text.slice(m.index, contentStart),
    });
    tagRe.lastIndex = close.index + close[0].length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// `.ce` section attributes
// ---------------------------------------------------------------------------

/** One accepted value of a section attribute. */
export interface CeSectionAttrValue {
  value: string;
  detail: string;
}

/** An attribute a section tag understands, as the SFC parser reads it. */
export interface CeSectionAttrSpec {
  name: string;
  detail: string;
  /** Snippet inserted for the attribute *name* (tab stop 1 = value). */
  snippet: string;
  values?: CeSectionAttrValue[];
  /** The value is a whitespace separated list → only the token under the caret is completed. */
  multi?: boolean;
}

/**
 * Attributes of each `.ce` section tag — the single source of truth for the
 * editor, mirroring `vite/sfc/src/parser.ts`:
 *
 *  - `<style>`  → `lang` (`css` | `scss` | `sass`) and `scope`
 *                 (`inner` | `host` | `global`, space separated);
 *  - `<template>` / `<script>` / `<cssvar>` → none. `<template type="jsx">` is
 *    a build error since the JSX flavour was removed in sfc 0.3.0, so it must
 *    not be offered.
 *
 * Keep this table in sync with the parser, not with what "looks like" HTML: an
 * attribute the editor suggests but the build ignores (`<style lang="less">`,
 * `<style scoped>`) is worse than no suggestion at all — `lang` silently falls
 * back to `css` and `scoped` has no meaning here (`scope=` is the real knob).
 *
 * ⚠️ The attribute-name snippet is a **choice** placeholder
 * (`lang="${1|css,scss,sass|}"`), not a plain tab stop, and that is the whole
 * point: accepting `lang` immediately presents the accepted values as a picker.
 * A value position is *inside a string*, where `editor.quickSuggestions.strings`
 * (default `"off"`) means no completion request is ever made, so a suggestion
 * list can only appear on an explicit trigger — a choice placeholder works
 * unconditionally. `snippet` is derived from `values` so the two can never drift.
 */
const STYLE_LANG_VALUES: CeSectionAttrValue[] = [
  { value: "css", detail: "plain CSS — emitted as is" },
  { value: "scss", detail: "SCSS — compiled by dart-sass at build time" },
  { value: "sass", detail: "Sass indented syntax — compiled by dart-sass" },
];

const STYLE_SCOPE_VALUES: CeSectionAttrValue[] = [
  { value: "inner", detail: "inside the component's shadow root (default)" },
  { value: "host", detail: "on the host — parent shadow root or ownerDocument" },
  { value: "global", detail: "on the document, not scoped to the component" },
];

/**
 * `<style lang="${1|css,scss,sass|}">` — a snippet whose first tab stop is a
 * choice over exactly `values`.
 */
function attrChoiceSnippet(name: string, values: CeSectionAttrValue[]): string {
  return name + '="${1|' + values.map((v) => v.value).join(",") + '|}"';
}

export const CE_SECTION_ATTRS: Record<CeSectionName, CeSectionAttrSpec[]> = {
  style: [
    {
      name: "lang",
      detail: "style language — css | scss | sass",
      snippet: attrChoiceSnippet("lang", STYLE_LANG_VALUES),
      values: STYLE_LANG_VALUES,
    },
    {
      name: "scope",
      detail: "where the sheet applies — inner | host | global",
      snippet: attrChoiceSnippet("scope", STYLE_SCOPE_VALUES),
      multi: true,
      values: STYLE_SCOPE_VALUES,
    },
  ],
  template: [],
  script: [],
  cssvar: [],
};

/**
 * The span that holds an attribute's **value text**, plus whether the closing
 * quote is actually there.
 *
 * `AttrInfo.end` is "just after the attribute", so for a quoted value the last
 * character is the closing quote and the value text ends one before it. The
 * subtle case is an **unterminated** value — the user is still typing, e.g.
 * `<style lang="` at end of file. `parseTag` then reports `end = text.length`,
 * and `text[end - 1]` is the *opening* quote, so a naive
 * `end - 1` check would place the value span one character too short and the
 * caret sitting right after the quote would be judged "outside the value"
 * (measured: `<style lang="` returned attribute *names* instead of values).
 *
 * A quote is only a closing quote when it is not the opening one, hence the
 * `end - 1 > quoteStart` guard.
 */
export function attrValueSpan(
  text: string,
  attr: AttrInfo
): { start: number; end: number; closed: boolean } | undefined {
  if (!attr.hasValue || attr.valueStart < 0) return undefined;
  const last = text[attr.end - 1];
  const closed =
    (last === '"' || last === "'") && attr.end - 1 > attr.quoteStart;
  return {
    start: attr.valueStart,
    end: closed ? attr.end - 1 : attr.end,
    closed,
  };
}

/**
 * The `.ce` **section opening tag** whose attribute area contains `offset`.
 *
 * Two rules decide what counts, and both are copied from the build rather than
 * from generic HTML intuition:
 *
 *  1. the tag starts at **column 0** — the SFC parser anchors its regex with
 *     `^` + `m` (`TAG_RE = /^<(template|script|style|cssvar)…>/gm`), so an
 *     indented `<style>` is *not* a section;
 *  2. it is one of `CE_SECTION_TAGS`.
 *
 * Consequence: a `<style>` element written inside a `<template>` body is only
 * treated as a section when it is at column 0 — which is exactly the case the
 * build also mis-reads as a section, so editor and build stay consistent. An
 * editor that offers section-attribute completion in positions the build
 * ignores teaches the wrong thing.
 *
 * The returned `TagInfo` carries parsed `attrs` (offsets included), so callers
 * can answer both "which attribute may I write here" and "is the caret inside
 * an attribute value".
 */
export function findCeSectionOpenTag(
  text: string,
  offset: number
): TagInfo | undefined {
  const re = /<(template|script|style|cssvar)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const lt = m.index;
    // (1) column 0 — the build's own anchoring rule.
    if (lt > 0 && text[lt - 1] !== "\n") continue;
    // Sections are ordered; past the caret nothing can contain it.
    if (lt > offset) return undefined;

    // End of the opening tag = first `>` outside a quoted value / `${…}`.
    // A `<` first means the tag is still being typed (`<style lang`, with the
    // closing tag already sitting on the next line).
    let j = lt + 1 + m[1].length;
    let end = text.length;
    while (j < text.length) {
      const c = text[j];
      if (c === ">" || c === "<") {
        end = j;
        break;
      }
      if (c === '"' || c === "'") {
        j = skipAttrValue(text, j, c);
        continue;
      }
      if (c === "$" && text[j + 1] === "{") {
        j = skipTemplateExpr(text, j + 1);
        continue;
      }
      j++;
    }
    if (offset > end) continue;

    // Bounded parse: `end` is the `>` (or the `<` of the next tag), so the
    // attribute list never swallows the following closing tag.
    const r = parseTag(text, lt, end);
    if (!r) continue;
    // `offset > nameEnd` — right after the tag name the user is still typing
    // the name itself (`<style|`), not an attribute.
    if (offset > r.tag.nameEnd) return r.tag;
  }
  return undefined;
}

/**
 * Locate every template literal (any `` ` `` pair) in the source, not just the
 * `h\`\`` ones. Nested template literals inside `${ ... }` are skipped because
 * the closing scan consumes them as part of the interpolation. Used by the CSS
 * highlighter to find CSS written inside backticks.
 */
export function findAllTemplateRanges(text: string): TemplateRange[] {
  const ranges: TemplateRange[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    const end = templateLiteralEnd(text, i);
    if (end < 0) {
      i++;
      continue;
    }
    ranges.push({ start: i + 1, end });
    i = end + 1;
  }
  return ranges;
}

/** Find the closing backtick of a template literal starting at `backtickIdx`. */
function templateLiteralEnd(text: string, backtickIdx: number): number {
  for (let j = backtickIdx + 1; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") return j;
    if (c === "$" && n === "{") {
      j = skipTemplateExpr(text, j + 1) - 1;
      continue;
    }
  }
  return -1;
}

