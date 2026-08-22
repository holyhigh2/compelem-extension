import * as vscode from "vscode";
import { getConfig } from "./config";
import { TS_LANGUAGES } from "./utils";
import {
  findTemplateRanges,
  isInsideHtmlComment,
  tokenizeTags,
  VOID_TAGS,
} from "./htmlParser";

/** Debug output channel for tracing auto-close / auto-insert behavior. */
const debugChannel = vscode.window.createOutputChannel("Compelem Debug");
function debug(msg: string): void {
  debugChannel.appendLine(`[autoClose] ${msg}`);
}

/**
 * Automatically insert the closing tag as soon as an opening tag's `>` is
 * typed inside an `h\`\`` template, then move the cursor right after the
 * opening tag.
 */
function handleAutoCloseTag(
  doc: vscode.TextDocument,
  offset: number
): void {
  const cfg = getConfig();
  if (!cfg.completion.autoCloseTags) return;

  const text = doc.getText();

  const ranges = findTemplateRanges(text);
  if (!ranges.some((r) => offset >= r.start && offset <= r.end + 1)) return;

  const openTags = ranges.flatMap((r) => tokenizeTags(text, r));
  const tag = openTags.find(
    (t) =>
      t.kind === "open" &&
      t.tagEnd === offset + 1 &&
      !t.selfClosing &&
      !VOID_TAGS.has(t.name.toLowerCase())
  );
  if (!tag) return;

  // Do not double-insert when the closing tag already follows.
  const after = doc.positionAt(offset + 1);
  const next6 = doc.getText(
    new vscode.Range(
      after,
      new vscode.Position(after.line, after.character + 6)
    )
  );
  const closeLower = `</${tag.name}`.toLowerCase();
  if (next6.toLowerCase().startsWith(closeLower)) return;

  const edit = new vscode.WorkspaceEdit();
  edit.insert(doc.uri, after, `</${tag.name}>`);
  void vscode.workspace.applyEdit(edit).then((applied) => {
    if (!applied) return;
    const active = vscode.window.activeTextEditor;
    if (
      active &&
      active.document.uri.toString() === doc.uri.toString()
    ) {
      const pos = active.document.positionAt(offset + 1);
      active.selection = new vscode.Selection(pos, pos);
    }
  });
}

/**
 * Automatically insert `"${this.value}"` after the `=` sign when the user
 * types `=` on a `.xx` prop attribute inside an `h\`\`` template.
 * The `value` placeholder is selected so the user can immediately type
 * the actual property name.
 */
function handleAutoInsertPropValue(
  doc: vscode.TextDocument,
  offset: number
): void {
  const cfg = getConfig();
  if (!cfg.completion.autoInsertPropValue) {
    debug("autoInsertPropValue disabled by config");
    return;
  }

  const active = vscode.window.activeTextEditor;
  if (!active || active.document.uri.toString() !== doc.uri.toString()) {
    debug("no active editor or document mismatch");
    return;
  }

  const text = doc.getText();

  // Must be inside an h`` template.
  const ranges = findTemplateRanges(text);
  const range = ranges.find(
    (r) => offset >= r.start && offset <= r.end + 1
  );
  if (!range) {
    debug(`offset ${offset} not in any h\`\` template (ranges: ${ranges.length})`);
    return;
  }

  // No auto-insert inside HTML comments (comment content is "dead").
  if (isInsideHtmlComment(text, range, offset)) {
    debug("= inside an HTML comment — skipped");
    return;
  }

  // Tokenize tags to find the tag that contains the `=`.
  const tags = tokenizeTags(text, range);
  const tag = tags.find(
    (t) =>
      t.kind === "open" &&
      offset >= t.nameEnd &&
      offset <= t.tagEnd
  );
  if (!tag) {
    debug(`offset ${offset} not inside any open tag (tags found: ${tags.length})`);
    return;
  }

  // Find the `.xx` attribute whose `=` was just typed.
  const attr = tag.attrs.find(
    (a) =>
      a.prefix === "." &&
      offset >= a.keyEnd &&
      offset <= a.end &&
      text[offset] === "="
  );
  if (!attr) {
    debug(`no .xx attribute with = found at offset ${offset} (attrs: ${tag.attrs.map(a => a.full).join(", ")})`);
    return;
  }

  // Only trigger when the `=` immediately follows the key (whitespace ok).
  const between = text.slice(attr.keyEnd, offset);
  if (!/^\s*$/.test(between)) {
    debug(`non-whitespace between key and =: ${JSON.stringify(between)}`);
    return;
  }

  // Determine whether `=` already has a value after it by inspecting the
  // text directly (NOT attr.value — the parser may have consumed the next
  // attribute as an unquoted value when `=` was just typed).
  const afterEquals = text.slice(offset + 1);
  if (afterEquals.length > 0) {
    const firstChar = afterEquals[0];
    if (!/\s/.test(firstChar) && firstChar !== ">") {
      // `=` immediately followed by a non-whitespace, non-> char →
      // unquoted value, quoted value, or ${} expression already present.
      debug(`= already followed by value char "${firstChar}"`);
      return;
    }
    // `=` followed by whitespace — check if a quoted/${} value follows.
    if (/^\s*["']/.test(afterEquals) || /^\s*\$\{/.test(afterEquals)) {
      debug(`= already followed by quote or \${`);
      return;
    }
  }

  const insertText = '"${this.value}"';
  debug(`all checks passed, inserting "${insertText}" at offset ${offset + 1}`);

  // Use editor.edit() — it applies directly to the editor, which is more
  // reliable than workspace.applyEdit() in onDidChangeTextDocument handlers.
  const insertPos = doc.positionAt(offset + 1);
  void active.edit(
    (builder) => {
      builder.insert(insertPos, insertText);
    },
    { undoStopBefore: false, undoStopAfter: false }
  ).then((applied) => {
    debug(`edit applied: ${applied}`);
    if (!applied) return;
    // The inserted text is: "${this.value}"
    // Select "value" so the user can immediately type to replace it.
    // Positions: " at offset+1, ${this. at +2..8, value at +9..13, " at +14
    const valueStart = offset + 9;
    const valueEnd = valueStart + 5;
    const startPos = active.document.positionAt(valueStart);
    const endPos = active.document.positionAt(valueEnd);
    active.selection = new vscode.Selection(startPos, endPos);
  });
}

/**
 * Automatically insert `""` after the `=` sign when the user types `=` on a
 * plain attribute (no prefix, or `@`/`?`/`*` prefixed — anything that is NOT
 * a `.xx` prop) inside an `h\`\`` template. The cursor lands between the two
 * quotes so the user can type the value directly.
 */
function handleAutoInsertAttrQuotes(
  doc: vscode.TextDocument,
  offset: number
): void {
  const cfg = getConfig();
  if (!cfg.completion.autoInsertAttrQuotes) {
    debug("autoInsertAttrQuotes disabled by config");
    return;
  }

  const active = vscode.window.activeTextEditor;
  if (!active || active.document.uri.toString() !== doc.uri.toString()) {
    debug("no active editor or document mismatch");
    return;
  }

  const text = doc.getText();

  // Must be inside an h`` template.
  const ranges = findTemplateRanges(text);
  const range = ranges.find((r) => offset >= r.start && offset <= r.end + 1);
  if (!range) {
    debug(`offset ${offset} not in any h\`\` template (ranges: ${ranges.length})`);
    return;
  }

  // No auto-insert inside HTML comments (comment content is "dead").
  if (isInsideHtmlComment(text, range, offset)) {
    debug("= inside an HTML comment — skipped");
    return;
  }

  // Tokenize tags to find the tag that contains the `=`.
  const tags = tokenizeTags(text, range);
  const tag = tags.find(
    (t) =>
      t.kind === "open" &&
      offset >= t.nameEnd &&
      offset <= t.tagEnd
  );
  if (!tag) return;

  // Find the plain (non-`.xx`) attribute whose `=` was just typed.
  const attr = tag.attrs.find(
    (a) =>
      a.prefix !== "." &&
      offset >= a.keyEnd &&
      offset <= a.end &&
      text[offset] === "="
  );
  if (!attr) return;

  // Only trigger when the `=` immediately follows the key (whitespace ok).
  const between = text.slice(attr.keyEnd, offset);
  if (!/^\s*$/.test(between)) return;

  // Inspect the text right after `=` — do not double-insert when a value
  // (unquoted, quoted or ${...}) is already present.
  const afterEquals = text.slice(offset + 1);
  if (afterEquals.length > 0) {
    const firstChar = afterEquals[0];
    if (!/\s/.test(firstChar) && firstChar !== ">") return;
    if (/^\s*["']/.test(afterEquals) || /^\s*\$\{/.test(afterEquals)) return;
  }

  // `@` event bindings get a function-reference interpolation
  // (`@click=` → `@click="${this.onClick}"`); any other attr gets `""`.
  if (attr.prefix === "@") {
    // The handler name derives from the EVENT only — strip every modifier
    // (`@click.stop.self` → `click` → `onClick`), not just `.native`.
    const base = attr.key.split(".")[0];
    const methodName = "on" + base.charAt(0).toUpperCase() + base.slice(1);
    const insertText = '"${this.' + methodName + '}"';
    debug(`inserting event handler "${insertText}" at offset ${offset + 1}`);
    const insertPos = doc.positionAt(offset + 1);
    void active
      .edit(
        (builder) => {
          builder.insert(insertPos, insertText);
        },
        { undoStopBefore: false, undoStopAfter: false }
      )
      .then((applied) => {
        if (!applied) return;
        // `"${this.` is 9 chars (offset+1..+8), the method name starts at
        // offset+9 — select it so the user can type a different handler.
        const startPos = active.document.positionAt(offset + 9);
        const endPos = active.document.positionAt(
          offset + 9 + methodName.length
        );
        active.selection = new vscode.Selection(startPos, endPos);
      });
    return;
  }

  const insertText = '""';
  debug(`inserting "${insertText}" at offset ${offset + 1}`);
  const insertPos = doc.positionAt(offset + 1);
  void active.edit(
    (builder) => {
      builder.insert(insertPos, insertText);
    },
    { undoStopBefore: false, undoStopAfter: false }
  ).then((applied) => {
    if (!applied) return;
    // `""` inserted at offset+1..offset+2 — cursor goes between the quotes.
    const cursorPos = active.document.positionAt(offset + 2);
    active.selection = new vscode.Selection(cursorPos, cursorPos);
  });
}

export function registerAutoClose(
  context: vscode.ExtensionContext
): void {
  context.subscriptions.push(debugChannel);
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      // Apply to both `.ts` and `.tsx` (h`` templates live in either).
      if (!TS_LANGUAGES.includes(e.document.languageId)) return;
      if (e.contentChanges.length === 0) return;

      const doc = e.document;

      // Check ALL content changes, not just the last one. VSCode may
      // send multiple changes (e.g. auto-format) and the `=` or `>`
      // might not be the final change.
      for (const change of e.contentChanges) {
        if (change.rangeLength !== 0) continue;

        const offset = change.rangeOffset;

        if (change.text === ">") {
          handleAutoCloseTag(doc, offset);
        } else if (change.text === "=") {
          debug(`"=" typed at offset ${offset} in ${doc.fileName}`);
          // `.xx` prop attrs get "${this.value}"; any other attr gets "".
          handleAutoInsertPropValue(doc, offset);
          handleAutoInsertAttrQuotes(doc, offset);
        }
      }
    })
  );
}
