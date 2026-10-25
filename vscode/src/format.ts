import * as vscode from "vscode";
import { getConfig } from "./config";
import {
  findCeSections,
  findCeTemplateSection,
  findInterpolations,
  findTemplateRanges,
  tokenizeTags,
  TagInfo,
  TemplateRange,
  VOID_TAGS,
  type CeSection,
} from "./htmlParser";
import { formatSectionBody, forwardRangeFormat } from "./embedded";
import { effectiveIndent, indentOverrideConflict } from "./indent";

/** A tag is broken across several lines once its single-line form exceeds this. */
const MAX_LINE = 110;

/**
 * 已经提示过的「`compelem.format.indentSize` 压住编辑器缩进」组合，键是
 * `uri#configured/editorTabSize` —— 同一文档同一对数字只提示一次，改设置后
 * 组合变了会重新提示。
 */
const warnedIndentConflicts = new Set<string>();

/**
 * 状态栏的 `Spaces: N` 被 `compelem.format.indentSize` 覆盖时提示一次。
 *
 * 覆盖是允许的，但**不能是隐形的**：用户看到状态栏写的 4，去改状态栏又没有
 * 任何反应，会以为扩展坏了（实测发生过）。提示只走状态栏，不弹模态。
 */
function warnIndentOverride(doc: vscode.TextDocument): void {
  const conflict = indentOverrideConflict(doc);
  if (!conflict) return;
  const key = `${doc.uri.toString()}#${conflict.configured}/${conflict.editorTabSize}`;
  if (warnedIndentConflicts.has(key)) return;
  warnedIndentConflicts.add(key);
  vscode.window.setStatusBarMessage(
    `CompElem: 缩进按 compelem.format.indentSize=${conflict.configured}，未使用编辑器的 Spaces:${conflict.editorTabSize}；把它设为 0 即跟随编辑器。`,
    6000
  );
}

/**
 * A piece of a `h\`\`` template.
 *
 *  - `tag`  — an HTML open/close tag (its attribute area, including any
 *             `${...}` directive injections, is kept verbatim)
 *  - `expr` — a top-level `${ ... }` interpolation between tags; it is a
 *             *TypeScript expression*, never HTML, so it is never collapsed
 *             like text and nested `h\`\`` inside it are formatted recursively
 *  - `text` — plain HTML text
 */
type Node =
  | { kind: "tag"; tag: TagInfo }
  | { kind: "expr"; start: number; end: number }
  | { kind: "text"; start: number; end: number };

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Remove the common leading indentation of every line but the first. */
function dedent(s: string): string {
  const lines = s.split("\n");
  if (lines.length < 2) return s;
  let min = Infinity;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const lead = /^[ \t]*/.exec(lines[i])![0].length;
    if (lead < min) min = lead;
  }
  if (!isFinite(min) || min === 0) return s;
  return [lines[0], ...lines.slice(1).map((l) => l.slice(min))].join("\n");
}

/**
 * `dedent` for an interpolation's source text, where the lines that belong to a
 * nested template literal do not vote on the common prefix.
 *
 * The expression is re-rendered as a whole and its template bodies are
 * regenerated from scratch, so their current indentation carries no information
 * — but it would still drag `min` down on every pass, and `min` decides how far
 * the *expression's own* lines get dedented before the caller re-indents them.
 * Excluding the bodies keeps that baseline pinned to the code we actually keep,
 * which is what makes the second save a no-op.
 *
 * Each remaining line is still cut by at most its own indent, so an excluded
 * line can never lose characters to a larger `min`.
 */
function dedentExpr(s: string): string {
  const lines = s.split("\n");
  if (lines.length < 2) return s;

  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const inside = new Array<boolean>(lines.length).fill(false);
  for (const r of topLevelTemplateRanges(s, false)) {
    for (let i = 1; i < lines.length; i++) {
      // A line *starting* strictly inside the literal is body — including the
      // one that carries the closing backtick. The opening line stays a voter:
      // it is where the depth we are measuring comes from.
      if (starts[i] > r.start && starts[i] < r.end) inside[i] = true;
    }
  }

  let min = Infinity;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim() || inside[i]) continue;
    const lead = /^[ \t]*/.exec(lines[i])![0].length;
    if (lead < min) min = lead;
  }
  if (!isFinite(min) || min === 0) return s;
  return [
    lines[0],
    ...lines.slice(1).map((l) => {
      const lead = /^[ \t]*/.exec(l)![0].length;
      return l.slice(Math.min(min, lead));
    }),
  ].join("\n");
}

/** How many indent units the given leading whitespace represents. */
function indentDepth(lead: string, indentUnit: string): number {
  if (indentUnit === "\t") return (lead.match(/\t/g) || []).length;
  const width = lead.replace(/\t/g, " ".repeat(indentUnit.length)).length;
  return Math.round(width / indentUnit.length);
}

/** Leading whitespace of the line that `offset` belongs to. */
function lineLead(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  return /^[ \t]*/.exec(text.slice(start))![0];
}

/**
 * Every line ending as a single `\n`.
 *
 * A section body is formatted *as a standalone document*, and a document has
 * exactly one EOL: the editor's text model normalises a lone `\n` inside a CRLF
 * buffer to `\r\n`. That silently changes the text length, so a formatter answer
 * whose ranges were computed on the normalised document no longer lines up with
 * the body we splat it into — the defect was one character eaten per save (see
 * `formatSectionBody`). Feeding the foreign formatter LF text and converting the
 * result back to the document's EOL keeps both sides identical by construction.
 */
function toLf(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

/** {@link toLf} in reverse: emit `\n` as the document's own line ending. */
function toEol(s: string, eol: string): string {
  return toLf(s).replace(/\n/g, eol);
}

/** The line ending of `doc`, spelled as a string. */
function docEol(doc: vscode.TextDocument): string {
  return doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
}

/**
 * `h\`\`` templates that are *not* nested inside another `h\`\``. Nested ones
 * are reached through recursion, so formatting each top-level template once
 * keeps every offset valid.
 */
function topLevelTemplateRanges(text: string, isCe: boolean): TemplateRange[] {
  const all = findTemplateRanges(text, isCe);
  return all.filter(
    (r) => !all.some((o) => o.start < r.start && r.end <= o.end)
  );
}

// ---------------------------------------------------------------------------
// node building
// ---------------------------------------------------------------------------

function nodeStart(n: Node): number {
  return n.kind === "tag" ? n.tag.start : n.start;
}

function nodeEnd(n: Node): number {
  return n.kind === "tag" ? n.tag.tagEnd : n.end;
}

function buildNodes(text: string, range: TemplateRange): Node[] {
  const tags = tokenizeTags(text, range);
  // Interpolations that live *inside* a tag (directive injections, attribute
  // values) belong to that tag and must not be treated as separate nodes.
  const exprs = findInterpolations(text, range).filter(
    (e) => !tags.some((t) => e.start >= t.start && e.end <= t.tagEnd)
  );

  const marks: Node[] = [
    ...tags.map((t): Node => ({ kind: "tag", tag: t })),
    ...exprs.map((e): Node => ({ kind: "expr", start: e.start, end: e.end })),
  ].sort((a, b) => nodeStart(a) - nodeStart(b));

  const out: Node[] = [];
  let cursor = range.start;
  for (const n of marks) {
    if (nodeStart(n) > cursor) {
      out.push({ kind: "text", start: cursor, end: nodeStart(n) });
    }
    out.push(n);
    cursor = nodeEnd(n);
  }
  if (cursor < range.end) {
    out.push({ kind: "text", start: cursor, end: range.end });
  }
  return out;
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function closeTagText(text: string, t: TagInfo): string {
  return text.slice(t.start, t.tagEnd).replace(/\s+/g, "");
}

/**
 * Attribute sort order: plain → boolean → component → event → directive.
 * Lower number = appears first.
 */
function attrSortOrder(a: { prefix?: string; kind?: string }): number {
  if (a.kind === "directive") return 4;
  switch (a.prefix) {
    case "":  return 0; // plain: ref, class, id, …
    case "?": return 1; // boolean: ?multiple, ?readonly, …
    case ".": return 2; // component prop: .data, .value, …
    case "@": return 3; // event: @click, @change, …
    default:  return 0; // unknown prefix (e.g. *) → plain group
  }
}

/**
 * Rebuild an opening tag from its parsed parts. Attributes and `${...}`
 * directive injections are re-emitted verbatim, separated by a single space,
 * so multi-line noise between attributes disappears while the expressions
 * themselves stay untouched.
 *
 * Attributes are sorted by category:
 *   1. Plain attributes (ref, class, …)
 *   2. Boolean attributes (?multiple, ?readonly, …)
 *   3. Component props (.data, .value, …)
 *   4. Events (@click, @change, …)
 *   5. Directive injections (${styles(…)}, ${classes(…)}, …)
 */
function renderOpenTag(
  text: string,
  t: TagInfo,
  indentUnit: string
): string[] {
  const name = text.slice(t.nameStart, t.nameEnd);
  const tokens: { start: number; end: number; order: number }[] = [
    ...t.attrs.map((a) => ({
      start: a.start,
      end: a.end,
      order: attrSortOrder({ prefix: a.prefix }),
    })),
    ...t.directiveExprs.map((d) => ({
      start: d.start,
      end: d.end,
      order: attrSortOrder({ kind: "directive" }),
    })),
  ];
  const sorted = tokens
    .sort((a, b) => a.order - b.order || a.start - b.start)
    // trimEnd() guards against any trailing whitespace sneaking into a token
    // (e.g. boolean attrs before the parser fix). Without it, a token like
    // `required\n  ` is split into ["required", "  "], and the pure-whitespace
    // continuation line becomes a blank line that accumulates every pass.
    .map((p) => dedent(text.slice(p.start, p.end)).trimEnd());

  const tail = t.selfClosing ? " />" : ">";
  const single = `<${name}${sorted.length ? " " + sorted.join(" ") : ""}${tail}`;
  if (!single.includes("\n") && single.length <= MAX_LINE) return [single];

  // Too long (or an attribute spans lines) → one attribute per line.
  const lines = [`<${name}`];
  for (const tok of sorted) {
    const parts = tok.split("\n");
    lines.push(indentUnit + parts[0]);
    for (const p of parts.slice(1)) {
      // Trim each continuation line so the only indentation is the one we
      // add below — this keeps the output idempotent regardless of whatever
      // leading whitespace the source happened to use.
      const cont = p.trim();
      lines.push(cont ? indentUnit + cont : "");
    }
  }
  lines.push(t.selfClosing ? "/>" : ">");
  return lines;
}

/**
 * Render an interpolation / expression node. The expression text is preserved
 * as written (it is TypeScript, not HTML) — only its indentation is normalised
 * and any nested `h\`\`` template inside it is formatted recursively.
 *
 * 表达式内部嵌套的 `` h`…` `` 恒为 HTML 语法（见下面的注释），与它被哪个
 * `<template>` 包着无关 —— `.ce` 只有一种模板语法。
 */
function renderExpr(
  text: string,
  start: number,
  end: number,
  indentUnit: string
): string {
  let raw = dedentExpr(text.slice(start, end));
  // A nested `h\`\`` is always the HTML flavour, whatever the outer body is.
  const nested = topLevelTemplateRanges(raw, false).sort(
    (a, b) => b.start - a.start
  );
  for (const r of nested) {
    if (raw[r.end] !== "`") continue; // unterminated — leave alone
    // Depth 0, never "the column the backtick happens to sit at".
    //
    // The whole of `raw` is indented wholesale by the caller (`push` adds the
    // node's depth, `formatTemplateContent` adds its pad), so any *absolute*
    // column read back here is one level deeper on the next pass — the source
    // already carries this pass's indentation. `List.ce` walked 16 → 20 → 24
    // spaces that way. A template's content is generated from scratch, so
    // anchoring it at the interpolation itself is both correct and stable.
    const content = formatTemplateContent(raw, r, 0, indentUnit);
    raw = raw.slice(0, r.start) + content + raw.slice(r.end);
  }
  return raw;
}

/** Render the children of a template as indentation-relative lines. */
function renderLines(
  text: string,
  range: TemplateRange,
  indentUnit: string
): string[] {
  const nodes = buildNodes(text, range);
  const lines: string[] = [];
  const ind = (d: number): string => indentUnit.repeat(Math.max(0, d));
  let depth = 0;
  /** Set when an inline whitespace text node must glue the next chunk on. */
  let glue = false;

  const push = (block: string, d: number): void => {
    const parts = block.split("\n");
    if (glue && lines.length && parts.length === 1) {
      lines[lines.length - 1] += parts[0];
      glue = false;
      return;
    }
    glue = false;
    for (const p of parts) lines.push(p.trim() ? ind(d) + p : "");
  };

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];

    if (n.kind === "text") {
      const raw = text.slice(n.start, n.end);
      const t = collapse(raw);
      if (t) {
        push(t, depth);
      } else if (raw.length && !raw.includes("\n") && lines.length) {
        // Significant inline whitespace between two tags — keep it.
        lines[lines.length - 1] += " ";
        glue = true;
      }
      continue;
    }

    if (n.kind === "expr") {
      push(renderExpr(text, n.start, n.end, indentUnit), depth);
      continue;
    }

    const tag = n.tag;
    if (tag.kind === "close") {
      depth = Math.max(0, depth - 1);
      push(closeTagText(text, tag), depth);
      continue;
    }

    const rendered = renderOpenTag(text, tag, indentUnit);
    const isVoid = tag.selfClosing || VOID_TAGS.has(tag.name.toLowerCase());

    if (!isVoid && rendered.length === 1) {
      const inline = tryInline(text, nodes, i, rendered[0], indentUnit);
      if (inline) {
        push(inline.line, depth);
        i = inline.next;
        continue;
      }
    }

    push(rendered.join("\n"), depth);
    if (!isVoid) depth++;
  }

  return lines;
}

/**
 * Collapse `<tag>short content</tag>` onto a single line when the content is
 * a single short text / expression node (or empty).
 */
function tryInline(
  text: string,
  nodes: Node[],
  i: number,
  openLine: string,
  indentUnit: string
): { line: string; next: number } | null {
  const open = nodes[i];
  if (open.kind !== "tag") return null;
  const next = nodes[i + 1];
  if (!next) return null;

  const isMatchingClose = (n: Node | undefined): boolean =>
    !!n &&
    n.kind === "tag" &&
    n.tag.kind === "close" &&
    n.tag.name.toLowerCase() === open.tag.name.toLowerCase();

  if (isMatchingClose(next)) {
    const close = next as { kind: "tag"; tag: TagInfo };
    return { line: openLine + closeTagText(text, close.tag), next: i + 1 };
  }

  const after = nodes[i + 2];
  if (!isMatchingClose(after)) return null;

  let mid: string;
  if (next.kind === "text") mid = collapse(text.slice(next.start, next.end));
  else if (next.kind === "expr")
    mid = renderExpr(text, next.start, next.end, indentUnit);
  else return null;
  if (mid.includes("\n")) return null;

  const close = after as { kind: "tag"; tag: TagInfo };
  const line = openLine + mid + closeTagText(text, close.tag);
  if (line.length > MAX_LINE) return null;
  return { line, next: i + 2 };
}

/**
 * The formatted replacement for the *content* of a template (everything
 * between the two backticks, or between `<template>` and `</template>`),
 * indented relative to `baseDepth` — the depth of the line the opening
 * `` h` `` sits on. Interpolations always pass `0`: see `renderExpr`.
 */
function formatTemplateContent(
  text: string,
  range: TemplateRange,
  baseDepth: number,
  indentUnit: string
): string {
  const lines = renderLines(text, range, indentUnit);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  while (lines.length && !lines[0].trim()) lines.shift();
  if (!lines.length) return "";
  // A short one-liner stays inline: h`<p>ok</p>`
  if (
    lines.length === 1 &&
    indentUnit.length * baseDepth + lines[0].length + 4 <= MAX_LINE
  ) {
    return lines[0];
  }
  const pad = indentUnit.repeat(baseDepth + 1);
  const body = lines
    .map((l) => (l.trim() ? pad + l.replace(/\s+$/, "") : ""))
    .join("\n");
  return "\n" + body + "\n" + indentUnit.repeat(baseDepth);
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/**
 * The indent unit used to re-lay-out **our own** skeleton (the `<template>`
 * levels and the pad in front of each embedded section).
 *
 * Always `effectiveIndent(doc).unit` — never a second opinion. `embedded.ts`
 * feeds the same object's `tabSize` / `insertSpaces` to VS Code's CSS and
 * TypeScript formatters, which is what keeps a `<style>` block from using one
 * width for its pad and another for its contents.
 */
function indentUnitFor(doc?: vscode.TextDocument): string {
  return effectiveIndent(doc).unit;
}

/**
 * One `TextEdit` per top-level `h\`\`` template. Everything outside the
 * templates is left untouched, so this can safely coexist with the built-in
 * TypeScript formatter.
 */
function computeTagTemplateEdits(
  doc: vscode.TextDocument,
  text: string,
  indentUnit: string
): vscode.TextEdit[] {
  const edits: vscode.TextEdit[] = [];
  const eol = docEol(doc);
  for (const r of topLevelTemplateRanges(text, false)) {
    if (text[r.end] !== "`") continue; // unterminated template
    const baseDepth = indentDepth(lineLead(text, r.start), indentUnit);
    let content: string;
    try {
      content = formatTemplateContent(text, r, baseDepth, indentUnit);
    } catch {
      continue; // never break formatting because of one bad template
    }
    // Compared (and emitted) in the document's EOL — a CRLF document would
    // otherwise look "unformatted" on every pass and be rewritten forever.
    content = toEol(content, eol);
    if (content === text.slice(r.start, r.end)) continue;
    edits.push(
      vscode.TextEdit.replace(
        new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end)),
        content
      )
    );
  }
  return edits;
}

/**
 * The `<template>` body of a `.ce` file.
 *
 * This used to be a silent no-op. `computeTemplateEdits` guarded every range
 * with `` if (text[r.end] !== "`") continue `` — meant to skip *unterminated*
 * `h\`\`` templates — but a `.ce` template range is followed by `</template>`,
 * so the guard rejected **every** range and formatting did nothing at all.
 *
 * A `.ce` template is always HTML with `${…}` interpolations — the same
 * grammar the `h`\`\` literals use, so one tokenizer serves both.
 */
function computeCeTemplateEdits(
  doc: vscode.TextDocument,
  text: string,
  indentUnit: string
): vscode.TextEdit[] {
  const section = findCeTemplateSection(text);
  if (!section || section.contentEnd <= section.contentStart) return [];
  const baseDepth = indentDepth(
    lineLead(text, section.contentStart),
    indentUnit
  );
  let content: string;
  try {
    content = formatTemplateContent(
      text,
      { start: section.contentStart, end: section.contentEnd },
      baseDepth,
      indentUnit
    );
  } catch {
    return [];
  }
  content = toEol(content, docEol(doc));
  if (content === text.slice(section.contentStart, section.contentEnd)) {
    return [];
  }
  return [
    vscode.TextEdit.replace(
      new vscode.Range(
        doc.positionAt(section.contentStart),
        doc.positionAt(section.contentEnd)
      ),
      content
    ),
  ];
}

/**
 * One `TextEdit` per formatted piece: the `h\`\`` templates of a `.ts(x)`
 * file, or the `<template>` body of a `.ce` file. The `<script>` / `<style>`
 * bodies are handled separately by `computeEmbeddedSectionEdits`.
 */
export function computeTemplateEdits(
  doc: vscode.TextDocument,
  indentUnit = indentUnitFor(doc)
): vscode.TextEdit[] {
  const text = doc.getText();
  return doc.languageId === "compelem-ce"
    ? computeCeTemplateEdits(doc, text, indentUnit)
    : computeTagTemplateEdits(doc, text, indentUnit);
}

/**
 * Sections whose body is a foreign language and is formatted by VS Code's own
 * formatter (through the forwarding bridge in `embedded.ts`).
 */
const EMBEDDED_SECTION_NAMES = new Set(["script", "style", "cssvar"]);

/**
 * Re-indent an already formatted block so that its first level sits at `pad`.
 *
 * The embedded formatters always answer with **column-0 based** code: the
 * virtual document carries the section body verbatim, and a `.ce` body is
 * written flush with its section tag, so TypeScript / CSS see column 0 and
 * answer in column 0. Without this pass `<script>` and `<style>` would stay
 * flush while `<template>` gets a level — exactly the inconsistency reported.
 *
 * `dedent` runs first, which makes the pass **idempotent**: formatting an
 * already padded body strips the pad and puts the same one back.
 */
export function reindentBlock(text: string, pad: string): string {
  if (!pad) return text;
  const lines = text.split("\n");
  let min = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const lead = /^[ \t]*/.exec(line)![0].length;
    if (lead < min) min = lead;
  }
  if (!Number.isFinite(min)) return text;
  return lines
    .map((line) => (line.trim() ? pad + line.slice(min) : ""))
    .join("\n");
}

/**
 * Overlay `edits` (already in source coordinates) onto `base`, a slice of the
 * document that starts at `baseStart`. Edits that fall outside the slice are
 * dropped rather than shifted — a formatter answer for a different range means
 * we cannot trust the offsets.
 *
 * The implementation lives in `embedded.ts` next to the body-only formatter,
 * which needs the same overlay against a virtual document.
 */

/** `lang` of a `<style>` opening tag, lowercased (`css` when absent). */
function styleLang(openTag: string): string {
  const m = /\blang\s*=\s*["']?([\w-]+)/i.exec(openTag);
  return (m?.[1] ?? "css").toLowerCase();
}

/**
 * Remove the common leading indentation of **every** line, including the first.
 *
 * `dedent` above deliberately skips line 0 (a `h\`\`` body starts on the
 * template's first line), but a section body is a complete snippet: its first
 * line is real CSS / TS and must be dedented too, or the foreign formatter
 * copies that one indent onto all the others.
 */
function dedentAll(s: string): string {
  const lines = s.split("\n");
  let min = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const lead = /^[ \t]*/.exec(line)![0].length;
    if (lead < min) min = lead;
  }
  if (!Number.isFinite(min) || min === 0) return s;
  return lines.map((line) => (line.trim() ? line.slice(min) : "")).join("\n");
}

/**
 * Body text with the newlines that hug the tags stripped and every line at
 * column 0 — the shape a foreign formatter expects.
 *
 * LF first, always: `dedentAll` splits on `\n` and re-joins with `\n`, so a CRLF
 * input would come back **mixed** (`\r\n` inside the lines, `\n` at the joins)
 * and the standalone document built from it would normalise that lone `\n` back
 * to `\r\n`, growing by one character per join. See {@link toLf}.
 */
function bodySnippet(body: string): string {
  return dedentAll(toLf(body).replace(/^\n+/, "").replace(/\s+$/, ""));
}

/**
 * Put the formatted body back between its tags: exactly one newline on each
 * side.
 *
 * This is the shape a `.ce` is supposed to have — `<style scope="inner">` alone
 * on its line, body below, `</style>` alone on its line. The SFC parser tolerates
 * a body that starts on the tag line, but only as a rescue: the canonical shape
 * is what every other tool (the plugin's own error positions, diffing, the
 * grammar) assumes.
 *
 * So the two newlines are written here rather than copied from the input — a
 * replacement that begins with the first CSS rule instead of a newline is
 * spliced **onto the opening tag** (`<style scope="inner">  :host(…) {`), which
 * is the damage a range-mapped formatter answer used to cause. Writing the shape
 * unconditionally also *repairs* a file that was already mangled.
 */
function ensureBodyShape(formatted: string): string {
  return "\n" + formatted.replace(/^\n+/, "").replace(/\s+$/, "") + "\n";
}

/**
 * The formatted text of one section body.
 *
 * Every body that has a language service goes through a **body-only** document
 * (`formatSectionBody`), never through a range of the source file.
 *
 * ## Why `<script>` had to stop using the range path
 *
 * `forwardRangeFormat` formats a **synthetic** document built by
 * `buildScriptVirtual`: the source is wrapped in a class body and padded so that
 * completion / hover see `this` and the injected members. That injected nesting
 * is one level deeper than the source, and the TypeScript formatter faithfully
 * indents every **template literal body** (`css\`…\``, plain `` `…` ``) relative
 * to the statement it sits in. Each pass therefore came back one level deeper
 * than it went in; mapped back to the source and re-padded, `Board.ce` grew by
 * 2 spaces per line **per save, forever** (measured: 21913 → 24370 → 24418 →
 * 24466 → 24514). The map itself was lossy too — `Table.ce` lost the `i` of
 * `import` on the second pass.
 *
 * Formatting needs no type information, so the body is handed over verbatim:
 * identical text in, identical text out, and the anchor mapping disappears
 * along with the whole class of off-by-N defects.
 *
 * Two cases do **not** get a language service:
 *  - a non-CSS `<style>` (`lang="scss"`) — the CSS formatter would rewrite its
 *    nesting — so it only gets the local dedent;
 *  - `<cssvar>`, which no formatter claims.
 */
async function formatSectionBodyText(
  doc: vscode.TextDocument,
  section: CeSection,
  base: string
): Promise<string> {
  const snippet = bodySnippet(base);
  if (section.name === "style") {
    if (styleLang(section.openTag) !== "css") return snippet;
    return (await formatSectionBody(doc, "style", snippet)) ?? snippet;
  }
  if (section.name === "script") {
    return (await formatSectionBody(doc, "script", snippet)) ?? snippet;
  }
  return base;
}

/**
 * Format the `<script>` / `<style>` / `<cssvar>` bodies of a `.ce` file.
 *
 * Two things this fixes over the previous `forwardRangeFormat(doc, wholeDoc)`:
 *
 *  - **The section is chosen per section, not from one offset.** Document
 *    formatting hands us a range starting at offset 0, which belongs to no
 *    section at all, so `forwardRangeFormat` answered `undefined` for the
 *    whole file and `<script>` / `<style>` were never formatted — the
 *    `compelem.format.embeddedSections` setting was dead.
 *  - **The body gets the same one-level indent `<template>` gets.** Applied to
 *    the *result*, including when the formatter reports "already tidy" (an
 *    empty edit list), which is the common case for a body that is already
 *    column-0 clean.
 *
 * Every edit replaces **exactly** `[contentStart, contentEnd)` — the tags are
 * never part of a replacement, so no formatter answer can eat a section.
 */
export async function computeEmbeddedSectionEdits(
  doc: vscode.TextDocument,
  indentUnit: string
): Promise<vscode.TextEdit[]> {
  const cfg = getConfig().format;
  if (!cfg.embeddedSections) return [];

  const text = doc.getText();
  const out: vscode.TextEdit[] = [];
  const eol = docEol(doc);

  for (const section of findCeSections(text)) {
    if (!EMBEDDED_SECTION_NAMES.has(section.name)) continue;
    if (section.contentEnd <= section.contentStart) continue;

    const base = text.slice(section.contentStart, section.contentEnd);
    const formatted = await formatSectionBodyText(doc, section, base);

    const pad =
      cfg.embeddedIndent === "flush"
        ? ""
        : indentUnit.repeat(indentDepth(lineLead(text, section.contentStart), indentUnit) + 1);
    // Emitted in the document's own EOL: `base` has it, so the "already tidy"
    // comparison below is exact. A LF-only answer against a CRLF document would
    // otherwise differ on every save and rewrite the section forever.
    const finalText = toEol(ensureBodyShape(reindentBlock(formatted, pad)), eol);
    if (finalText !== base) {
      out.push(
        vscode.TextEdit.replace(
          new vscode.Range(
            doc.positionAt(section.contentStart),
            doc.positionAt(section.contentEnd)
          ),
          finalText
        )
      );
    }
  }
  return out;
}

/**
 * Format whatever this extension owns.
 *
 *  - `.ts` / `.tsx` / `.js` / `.jsx` → the `h\`\`` templates only, so this
 *    coexists with the built-in TypeScript formatter (and still works when
 *    that one is absent);
 *  - `.ce` → the `<template>` body here, plus the `<script>` / `<style>` /
 *    `<cssvar>` bodies borrowed from the real TypeScript / CSS formatters
 *    through the forwarding bridge in `embedded.ts`.
 *
 * *Nothing* is returned for a `.ce` file whose sections are all already
 * tidy — that keeps the provider out of the way of any other formatter.
 */
export function getFormatProvider(): vscode.DocumentFormattingEditProvider &
  vscode.DocumentRangeFormattingEditProvider {
  const format = async (
    doc: vscode.TextDocument,
    range?: vscode.Range
  ): Promise<vscode.TextEdit[]> => {
    if (!getConfig().format.enabled) return [];
    warnIndentOverride(doc);
    const indentUnit = indentUnitFor(doc);
    const edits = computeTemplateEdits(doc, indentUnit);
    if (doc.languageId !== "compelem-ce") return edits;

    if (range) {
      // A selection is a *partial* request: forward it as-is (no indent pass —
      // the selection may start mid-line) so Ctrl+K Ctrl+F inside <script>
      // behaves like the real TypeScript formatter.
      const forwarded = await forwardRangeFormat(doc, range);
      if (forwarded) edits.push(...forwarded);
      return edits;
    }

    edits.push(...(await computeEmbeddedSectionEdits(doc, indentUnit)));
    return edits;
  };

  return {
    provideDocumentFormattingEdits: (doc) => format(doc),
    provideDocumentRangeFormattingEdits: (doc, range) => format(doc, range),
  };
}
