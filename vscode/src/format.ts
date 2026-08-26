import * as vscode from "vscode";
import { getConfig } from "./config";
import {
  findInterpolations,
  findTemplateRanges,
  tokenizeTags,
  TagInfo,
  TemplateRange,
  VOID_TAGS,
} from "./htmlParser";

/** A tag is broken across several lines once its single-line form exceeds this. */
const MAX_LINE = 110;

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
 * `h\`\`` templates that are *not* nested inside another `h\`\``. Nested ones
 * are reached through recursion, so formatting each top-level template once
 * keeps every offset valid.
 */
function topLevelTemplateRanges(text: string): TemplateRange[] {
  const all = findTemplateRanges(text);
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
  // `${...}` that live *inside* a tag (directive injections, attribute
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
 * Render a `${ ... }` interpolation. The expression text is preserved as
 * written (it is TypeScript, not HTML) — only its indentation is normalised
 * and any nested `h\`\`` template inside it is formatted recursively.
 */
function renderExpr(
  text: string,
  start: number,
  end: number,
  indentUnit: string
): string {
  let raw = dedent(text.slice(start, end));
  const nested = topLevelTemplateRanges(raw).sort((a, b) => b.start - a.start);
  for (const r of nested) {
    if (raw[r.end] !== "`") continue; // unterminated — leave alone
    const depth = indentDepth(lineLead(raw, r.start), indentUnit);
    const content = formatTemplateContent(raw, r, depth, indentUnit);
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
 * between the two backticks), indented relative to `baseDepth` — the depth of
 * the line the opening `` h` `` sits on.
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

function currentIndentUnit(): string {
  // An explicit `compelem.format.indentSize` (> 0) always wins; otherwise we
  // fall back to the editor's tabSize / insertSpaces so the formatter blends
  // in with the surrounding TypeScript by default.
  const cfg = getConfig();
  if (cfg.format.indentSize > 0) {
    return " ".repeat(cfg.format.indentSize);
  }
  const editorCfg = vscode.workspace.getConfiguration("editor");
  const insertSpaces = editorCfg.get<boolean>("insertSpaces", true);
  const tabSize = editorCfg.get<number>("tabSize", 2);
  return insertSpaces ? " ".repeat(tabSize) : "\t";
}

/**
 * One `TextEdit` per top-level `h\`\`` template. Everything outside the
 * templates is left untouched, so this can safely coexist with the built-in
 * TypeScript formatter.
 */
export function computeTemplateEdits(
  doc: vscode.TextDocument,
  indentUnit = currentIndentUnit()
): vscode.TextEdit[] {
  const text = doc.getText();
  const edits: vscode.TextEdit[] = [];
  for (const r of topLevelTemplateRanges(text)) {
    if (text[r.end] !== "`") continue; // unterminated template
    const baseDepth = indentDepth(lineLead(text, r.start), indentUnit);
    let content: string;
    try {
      content = formatTemplateContent(text, r, baseDepth, indentUnit);
    } catch {
      continue; // never break formatting because of one bad template
    }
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

/** Document formatting provider for `.ts` files — formats h`` HTML only. */
export function getFormatProvider(): vscode.DocumentFormattingEditProvider {
  return {
    provideDocumentFormattingEdits(doc: vscode.TextDocument): vscode.TextEdit[] {
      if (!getConfig().format.enabled) return [];
      return computeTemplateEdits(doc);
    },
  };
}
