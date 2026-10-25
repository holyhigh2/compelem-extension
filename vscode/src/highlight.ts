import * as vscode from "vscode";
import { getConfig } from "./config";
import {
  findHtmlCommentRanges,
  findMarkupRanges,
  findTagMatchRanges,
  isInsideHtmlComment,
  TemplateRange,
} from "./htmlParser";
import { docRangeAt, escapeRegExp } from "./utils";

let tagMatchDeco: vscode.TextEditorDecorationType | null = null;
let directiveDeco: vscode.TextEditorDecorationType | null = null;
let commentDeco: vscode.TextEditorDecorationType | null = null;

function makeDeco(color: string): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({ color });
}

/** Convert a #rrggbb / #rgb color into an rgba() string with the given alpha. */
function hexToRgba(hex: string, alpha: number): string {
  let h = hex.replace("#", "").trim();
  if (h.length === 3) {
    h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  }
  const n = parseInt(h, 16);
  if (isNaN(n) || h.length !== 6) return hex;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function refreshHighlightStyles(): void {
  disposeDecorationTypes();
  const cfg = getConfig();
  // Paired-tag highlight covers the whole open/close tag incl. attributes.
  //
  // Deliberately does NOT set `color`: the default `tagMatch` colour is a light
  // tan (#e5c07b) picked for dark themes, and overriding the foreground with it
  // made matched tags almost unreadable on a light theme (the very symptom
  // "tag match highlighting does nothing"). A border plus a 12% wash carries
  // the signal and keeps the syntax colour intact.
  tagMatchDeco = vscode.window.createTextEditorDecorationType({
    border: `1px solid ${cfg.colors.tagMatch}`,
    backgroundColor: hexToRgba(cfg.colors.tagMatch, 0.12),
  });
  directiveDeco = makeDeco(cfg.colors.directiveFunction);
  // HTML comments are re-colored (forced to the comment color) because the
  // TypeScript language server emits semantic tokens for the ${...} inside
  // them, which would otherwise override the grammar's comment color.
  commentDeco = makeDeco(cfg.colors.htmlComment);
}

function disposeDecorationTypes(): void {
  if (tagMatchDeco) tagMatchDeco.dispose();
  if (directiveDeco) directiveDeco.dispose();
  if (commentDeco) commentDeco.dispose();
  tagMatchDeco = directiveDeco = commentDeco = null;
}

/** Matches a directive function call, e.g. `forEach(`, `show(`, `ifTrue(`. */
export function collectDirectiveRanges(
  doc: vscode.TextDocument,
  range: TemplateRange,
  names: string[]
): vscode.Range[] {
  const text = doc.getText();
  const out: vscode.Range[] = [];
  const seg = text.slice(range.start, range.end);
  for (const name of names) {
    const re = new RegExp(
      "(^|[^\\w$.])(" + escapeRegExp(name) + ")\\s*\\(",
      "g"
    );
    let m: RegExpExecArray | null;
    while ((m = re.exec(seg)) !== null) {
      const abs = range.start + m.index + m[1].length;
      // Never recolor directive names inside HTML comments — the grammar
      // renders everything between `<!-- ... -->` as comment (gray), and the
      // decoration must not override that.
      if (isInsideHtmlComment(text, range, abs)) continue;
      out.push(docRangeAt(doc, abs, name.length));
    }
  }
  return out;
}

export function applyHighlight(editor: vscode.TextEditor): void {
  if (!directiveDeco || !tagMatchDeco || !commentDeco) {
    refreshHighlightStyles();
  }
  const doc = editor.document;
  const cfg = getConfig();
  const text = doc.getText();

  const clear = (): void => {
    directiveDeco && editor.setDecorations(directiveDeco, []);
    commentDeco && editor.setDecorations(commentDeco, []);
  };
  clear();

  if (!cfg.highlight.enabled) return;

  // Only compelem-specific directive function calls (forEach/show/ifTrue/...)
  // keep a custom color. Tags, attributes and attribute values now inherit
  // VSCode's default HTML theme colors through the grammar (text.html.derivative).
  const directiveRanges: vscode.Range[] = [];
  const commentRanges: vscode.Range[] = [];

  for (const range of findMarkupRanges(text)) {
    directiveRanges.push(
      ...collectDirectiveRanges(doc, range, cfg.directives.functions)
    );
    // Force every HTML comment to the comment color (semantic tokens from the
    // TS language server would otherwise recolor identifiers inside it).
    for (const c of findHtmlCommentRanges(text, range)) {
      commentRanges.push(docRangeAt(doc, c.start, c.end - c.start));
    }
  }

  if (directiveDeco) editor.setDecorations(directiveDeco, directiveRanges);
  if (commentDeco) editor.setDecorations(commentDeco, commentRanges);
}

/** Highlight only the matching tag pair (tag names) for the current cursor. */
export function applyTagMatch(editor: vscode.TextEditor): void {
  if (!tagMatchDeco) refreshHighlightStyles();
  const doc = editor.document;
  const text = doc.getText();
  const offset = doc.offsetAt(editor.selection.active);

  const cfg = getConfig();
  if (!cfg.highlight.enabled) {
    if (tagMatchDeco) editor.setDecorations(tagMatchDeco, []);
    return;
  }

  let ranges: vscode.Range[] = [];

  // `findTagMatchRanges` resolves the innermost markup range containing the
  // cursor, which is what makes a tag inside a directive branch
  // (`${ifElse(…, () => h`<div>…</div>`)}`) match its own close tag instead of
  // resolving to whatever the outer `<template>` body happens to contain.
  for (const r of findTagMatchRanges(text, offset)) {
    ranges.push(docRangeAt(doc, r.start, r.end - r.start));
  }

  if (tagMatchDeco) editor.setDecorations(tagMatchDeco, ranges);
}
