import * as vscode from "vscode";
import { TS_LANGUAGES } from "./utils";
import { findTemplateRanges, TemplateRange } from "./htmlParser";

/**
 * HTML comment toggling inside `h\`\`` templates, wired up as a *new* command
 * (`compelem.toggleComment`) — the built-in `editor.action.commentLine`
 * (Ctrl+/) is left untouched, so non-template code keeps 100% native comment
 * behavior. When this handler returns `false` the caller forwards to the
 * built-in command.
 *
 * Rules:
 *  - selection (non-empty): must lie fully inside one (innermost) template —
 *    wrap the selection in `<!-- ... -->` / `<!--\n...\n-->`, or unwrap it
 *    when it already is an HTML comment block;
 *  - caret on a line: wrap the whole line's content (keeping indentation),
 *    or unwrap when the line is already a single HTML comment;
 *  - empty lines become `<!--  -->` so toggling stays reversible;
 *  - everything outside an `h\`\`` template returns false (fall through).
 */

/** True when `s` is an HTML comment block (possibly spanning lines). */
function isHtmlCommentBlock(s: string): boolean {
  return /^\s*<!--[\s\S]*-->\s*$/.test(s);
}

/** Strip the outer `<!-- ... -->` markers and trim the inner content. */
function stripComment(s: string): string {
  return s.replace(/^\s*<!--/, "").replace(/-->\s*$/, "").trim();
}

/** The innermost template range containing [start, end], if any. */
function innermostRangeContaining(
  ranges: TemplateRange[],
  start: number,
  end: number
): TemplateRange | undefined {
  let best: TemplateRange | undefined;
  for (const r of ranges) {
    if (start < r.start || end > r.end) continue;
    if (!best || r.end - r.start < best.end - best.start) best = r;
  }
  return best;
}

/** True when `offset` lies inside any h`` template content range. */
function isInsideAnyTemplate(ranges: TemplateRange[], offset: number): boolean {
  return ranges.some((r) => offset >= r.start && offset <= r.end);
}

/**
 * Toggle an HTML comment around the current line / selection when the cursor
 * is inside an `h\`\`` template. Returns `true` when the command was handled
 * (an edit is being applied); `false` when the caller should fall back to
 * the built-in line-comment command.
 */
export function toggleHtmlComment(editor: vscode.TextEditor): boolean {
  const doc = editor.document;
  if (!TS_LANGUAGES.includes(doc.languageId)) return false;

  const text = doc.getText();
  const ranges = findTemplateRanges(text);
  if (!ranges.length) return false;

  const sel = editor.selection;
  const selStart = doc.offsetAt(sel.start);
  const selEnd = doc.offsetAt(sel.end);

  // --- selection present: wrap / unwrap the selection ---------------------
  if (!sel.isEmpty) {
    const range = innermostRangeContaining(ranges, selStart, selEnd);
    if (!range) return false;
    const selected = text.slice(selStart, selEnd);
    const rangeToEdit = new vscode.Range(sel.start, sel.end);
    if (isHtmlCommentBlock(selected)) {
      const inner = stripComment(selected);
      applyReplace(editor, doc, rangeToEdit, inner);
      return true;
    }
    const wrapped = selected.includes("\n")
      ? "<!--\n" + selected + "\n-->"
      : "<!-- " + selected + " -->";
    applyReplace(editor, doc, rangeToEdit, wrapped);
    return true;
  }

  // --- caret on a line: wrap / unwrap the whole line ----------------------
  const offset = selStart;
  if (!isInsideAnyTemplate(ranges, offset)) return false;

  const line = doc.lineAt(sel.active.line);
  const lineText = line.text;
  const trimmed = lineText.trim();
  const indent = lineText.slice(0, lineText.length - trimmed.length);
  const lineRange = line.range;

  if (!trimmed) {
    // Empty line inside a template → comment it as an empty HTML comment so
    // toggling stays reversible without ever emitting a JS `//`.
    applyReplace(editor, doc, lineRange, indent + "<!--  -->");
    return true;
  }

  if (isHtmlCommentBlock(trimmed)) {
    applyReplace(editor, doc, lineRange, indent + stripComment(trimmed));
    return true;
  }

  applyReplace(editor, doc, lineRange, indent + "<!-- " + trimmed + " -->");
  return true;
}

/** Replace `range` with `newText` via the editor (undo-merge disabled). */
function applyReplace(
  editor: vscode.TextEditor,
  doc: vscode.TextDocument,
  range: vscode.Range,
  newText: string
): void {
  void editor.edit(
    (builder) => {
      builder.replace(range, newText);
    },
    { undoStopBefore: false, undoStopAfter: false }
  );
}
