import * as vscode from "vscode";
import { TS_LANGUAGES } from "./utils";
import { findTemplateRanges, TemplateRange } from "./htmlParser";

/**
 * HTML comment toggling inside `h\`\`` templates, wired up as *new* commands
 * (`compelem.toggleComment` for Ctrl+/, `compelem.toggleBlockComment` for
 * Ctrl+Shift+/) — the built-in `editor.action.commentLine` /
 * `editor.action.blockComment` are left untouched, so non-template code keeps
 * 100% native behavior. When a handler returns `false` the caller forwards to
 * the corresponding built-in command.
 *
 * Line comment (Ctrl+/ — `toggleHtmlComment`):
 *  - caret on a line: wrap the whole line's content (keeping indentation), or
 *    unwrap when the line is already a single HTML comment;
 *  - selection: comment EVERY line the selection covers, from each line's
 *    content start to its content end (indentation kept), or unwrap lines
 *    that are already single HTML comments;
 *  - empty lines become `<!--  -->` so toggling stays reversible;
 *  - everything outside an `h\`\`` template returns false (fall through).
 *
 * Block comment (Ctrl+Shift+/ — `toggleBlockComment`):
 *  - selection: wrap the whole selection as `<!-- ... -->` /
 *    `<!--\n...\n-->`, or unwrap when it already is an HTML comment block;
 *  - caret (no selection): insert an empty `<!--  -->` with the caret in the
 *    middle (mirrors the built-in block comment behavior).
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

/** A pending replace: range + new text. */
interface PendingEdit {
  range: vscode.Range;
  text: string;
}

/**
 * Apply several replaces in one editor.edit (single undo stop), then place
 * the caret at `cursorOffset` (absolute) when provided.
 */
function applyEdits(
  editor: vscode.TextEditor,
  doc: vscode.TextDocument,
  edits: PendingEdit[],
  cursorOffset?: number
): void {
  if (!edits.length) return;
  void editor
    .edit(
      (builder) => {
        for (const e of edits) builder.replace(e.range, e.text);
      },
      { undoStopBefore: false, undoStopAfter: false }
    )
    .then((applied) => {
      if (applied && cursorOffset !== undefined) {
        const pos = doc.positionAt(cursorOffset);
        editor.selection = new vscode.Selection(pos, pos);
      }
    });
}

/** Line comment: whole line (caret) or every selected line, one per line. */
export function toggleHtmlComment(editor: vscode.TextEditor): boolean {
  const doc = editor.document;
  if (!TS_LANGUAGES.includes(doc.languageId)) return false;

  const text = doc.getText();
  const ranges = findTemplateRanges(text);
  if (!ranges.length) return false;

  const sel = editor.selection;
  const selStart = doc.offsetAt(sel.start);
  const selEnd = doc.offsetAt(sel.end);

  // --- selection: comment each covered line -------------------------------
  if (!sel.isEmpty) {
    const range = innermostRangeContaining(ranges, selStart, selEnd);
    if (!range) return false;
    const edits: PendingEdit[] = [];
    for (let line = sel.start.line; line <= sel.end.line; line++) {
      const ln = doc.lineAt(line);
      const lineText = ln.text;
      const trimmed = lineText.trim();
      const indent = lineText.slice(0, lineText.length - trimmed.length);
      if (!trimmed) {
        edits.push({ range: ln.range, text: indent + "<!--  -->" });
      } else if (isHtmlCommentBlock(trimmed)) {
        edits.push({ range: ln.range, text: indent + stripComment(trimmed) });
      } else {
        edits.push({ range: ln.range, text: indent + "<!-- " + trimmed + " -->" });
      }
    }
    applyEdits(editor, doc, edits);
    return true;
  }

  // --- caret on a line: wrap / unwrap the whole line ----------------------
  const offset = selStart;
  if (!isInsideAnyTemplate(ranges, offset)) return false;

  const line = doc.lineAt(sel.active.line);
  const lineText = line.text;
  const trimmed = lineText.trim();
  const indent = lineText.slice(0, lineText.length - trimmed.length);

  if (!trimmed) {
    applyEdits(editor, doc, [{ range: line.range, text: indent + "<!--  -->" }]);
    return true;
  }
  if (isHtmlCommentBlock(trimmed)) {
    applyEdits(editor, doc, [{ range: line.range, text: indent + stripComment(trimmed) }]);
    return true;
  }
  applyEdits(editor, doc, [{ range: line.range, text: indent + "<!-- " + trimmed + " -->" }]);
  return true;
}

/**
 * Block comment: wrap/unwrap the selection as a multi-line `<!-- ... -->`
 * block (Ctrl+Shift+/). With no selection, inserts `<!--  -->` and puts the
 * caret between the markers.
 */
export function toggleBlockComment(editor: vscode.TextEditor): boolean {
  const doc = editor.document;
  if (!TS_LANGUAGES.includes(doc.languageId)) return false;

  const text = doc.getText();
  const ranges = findTemplateRanges(text);
  if (!ranges.length) return false;

  const sel = editor.selection;
  const selStart = doc.offsetAt(sel.start);
  const selEnd = doc.offsetAt(sel.end);

  if (!sel.isEmpty) {
    const range = innermostRangeContaining(ranges, selStart, selEnd);
    if (!range) return false;
    const selected = text.slice(selStart, selEnd);
    const rangeToEdit = new vscode.Range(sel.start, sel.end);
    if (isHtmlCommentBlock(selected)) {
      applyEdits(editor, doc, [{ range: rangeToEdit, text: stripComment(selected) }]);
      return true;
    }
    const wrapped = selected.includes("\n")
      ? "<!--\n" + selected + "\n-->"
      : "<!-- " + selected + " -->";
    applyEdits(editor, doc, [{ range: rangeToEdit, text: wrapped }]);
    return true;
  }

  // No selection: insert an empty block comment with the caret in the middle.
  const offset = selStart;
  if (!isInsideAnyTemplate(ranges, offset)) return false;
  const insertPos = doc.positionAt(offset);
  // `<!--  -->` — caret goes after `<!-- ` (offset + 5).
  void editor
    .edit(
      (builder) => builder.insert(insertPos, "<!--  -->"),
      { undoStopBefore: false, undoStopAfter: false }
    )
    .then((applied) => {
      if (applied) {
        const pos = doc.positionAt(offset + 5);
        editor.selection = new vscode.Selection(pos, pos);
      }
    });
  return true;
}
