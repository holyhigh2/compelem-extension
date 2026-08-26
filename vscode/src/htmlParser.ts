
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
 * Locate every `h\`\`` template literal in a piece of TypeScript source.
 * The `h` identifier is matched so that `this.h\`\`` / `.h\`\`` are ignored.
 */
export function findTemplateRanges(text: string): TemplateRange[] {
  const ranges: TemplateRange[] = [];
  const re = /(^|[^.\w])h`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const hOffset = m.index + m[1].length;
    const end = findTemplateEnd(text, hOffset);
    if (end < 0) {
      // Unterminated template (user is still typing) — treat end of
      // text as the template end so completion / auto-insert work.
      ranges.push({ start: hOffset + 2, end: text.length });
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
 */
export function findInnermostTemplateRange(
  text: string,
  offset: number
): TemplateRange | undefined {
  const all = findTemplateRanges(text);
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
 * Collect the top-level `${...}` interpolation ranges inside a template
 * literal. Nested interpolations (inside another `${}`) are not returned —
 * the outer one already covers them.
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
 * `findTemplateRanges`.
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

