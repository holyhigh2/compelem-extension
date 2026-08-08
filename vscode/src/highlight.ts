import * as vscode from "vscode";
import { getConfig } from "./config";
import {
  findTemplateRanges,
  matchTagPairs,
  pairContainingTag,
  tokenizeTags,
  TemplateRange,
} from "./htmlParser";
import { docRangeAt, escapeRegExp } from "./utils";

let tagMatchDeco: vscode.TextEditorDecorationType | null = null;
let directiveDeco: vscode.TextEditorDecorationType | null = null;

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
  // paired-tag highlight covers the whole open/close tag incl. attributes
  tagMatchDeco = vscode.window.createTextEditorDecorationType({
    border: `1px solid ${cfg.colors.tagMatch}`,
    backgroundColor: hexToRgba(cfg.colors.tagMatch, 0.12),
    color: cfg.colors.tagMatch,
  });
  directiveDeco = makeDeco(cfg.colors.directiveFunction);
}

function disposeDecorationTypes(): void {
  if (tagMatchDeco) tagMatchDeco.dispose();
  if (directiveDeco) directiveDeco.dispose();
  tagMatchDeco = directiveDeco = null;
}

/** Matches a directive function call, e.g. `forEach(`, `show(`, `ifTrue(`. */
function collectDirectiveRanges(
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
      out.push(docRangeAt(doc, abs, name.length));
    }
  }
  return out;
}

export function applyHighlight(editor: vscode.TextEditor): void {
  if (!directiveDeco || !tagMatchDeco) {
    refreshHighlightStyles();
  }
  const doc = editor.document;
  const cfg = getConfig();
  const text = doc.getText();

  const clear = (): void => {
    directiveDeco && editor.setDecorations(directiveDeco, []);
  };
  clear();

  if (!cfg.highlight.enabled) return;

  // Only compelem-specific directive function calls (forEach/show/ifTrue/...)
  // keep a custom color. Tags, attributes and attribute values now inherit
  // VSCode's default HTML theme colors through the grammar (text.html.derivative).
  const directiveRanges: vscode.Range[] = [];

  for (const range of findTemplateRanges(text)) {
    directiveRanges.push(
      ...collectDirectiveRanges(doc, range, cfg.directives.functions)
    );
  }

  if (directiveDeco) editor.setDecorations(directiveDeco, directiveRanges);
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

  // Pick the innermost (smallest) template range containing the cursor so that
  // tags inside nested `h\`\`` (e.g. inside forEach/ifTrue/ifElse/when) are
  // matched correctly instead of always resolving to the outer template.
  let best: { start: number; end: number } | undefined;
  for (const tr of findTemplateRanges(text)) {
    if (offset < tr.start || offset > tr.end + 1) continue;
    const span = tr.end - tr.start;
    if (!best || span < best.end - best.start) best = tr;
  }

  if (best) {
    const tags = tokenizeTags(text, best);
    const pairs = matchTagPairs(tags);
    const pair = pairContainingTag(pairs, offset);
    if (pair) {
      // Highlight only the tag *name* characters (e.g. `<div ...>` -> "div"),
      // applied to both the opening and the closing tag.
      ranges = [
        docRangeAt(doc, pair.open.nameStart, pair.open.nameEnd - pair.open.nameStart),
        docRangeAt(doc, pair.close.nameStart, pair.close.nameEnd - pair.close.nameStart),
      ];
    }
  }

  if (tagMatchDeco) editor.setDecorations(tagMatchDeco, ranges);
}
