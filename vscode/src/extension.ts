import * as vscode from "vscode";
import { TS_SELECTOR, TS_LANGUAGES, debounce } from "./utils";
import { componentIndex } from "./componentIndex";
import {
  applyHighlight,
  applyTagMatch,
  refreshHighlightStyles,
} from "./highlight";
import { getFoldingProvider } from "./folding";
import { getFormatProvider, computeTemplateEdits } from "./format";
import { toggleHtmlComment, toggleBlockComment } from "./htmlComment";
import { getCompletionProvider } from "./completion";
import { getDefinitionProvider } from "./definition";
import { getHoverProvider } from "./hover";
import {
  EMBEDDED_SCHEME,
  embeddedContentProvider,
  isEmbeddedUri,
} from "./embedded";
import { registerAutoClose } from "./autoClose";
import { resetTailwindInstalledCache } from "./tailwind";
import {
  initDiagnostics,
  scheduleDiagnostics,
  revalidateOpenDocuments,
} from "./diagnostics";

/**
 * Treat hyphenated class names (e.g. `ce-form-select`) as a *single* word so
 * that holding Ctrl over them underlines the WHOLE string, not just the
 * sub-token `select`.
 *
 * Why this is needed: VS Code draws the Ctrl+click / Ctrl+hover "go to
 * definition" link underline from the language `wordPattern` (via
 * `getWordAtPosition`). For `typescript` the default pattern splits on `-`,
 * so only `select` was underlined. Our `DefinitionProvider` decides where the
 * click jumps, but it cannot change the underlined range — that is the
 * word-pattern's job.
 *
 * Safety: `setLanguageConfiguration` MERGES with the existing language config,
 * so only `wordPattern` is replaced; the built-in TypeScript brackets /
 * comments / onEnterRules are preserved. The practical effect is confined to
 * hyphenated string literals (class names), which is exactly what we want.
 */
function applyClassWordPattern(): void {
  const pattern = /[#]?[\w$]+[\w$-]*/g;
  for (const id of [
    "typescript",
    "typescriptreact",
    "javascript",
    "javascriptreact",
  ]) {
    vscode.languages.setLanguageConfiguration(id, { wordPattern: pattern });
  }
}

export function activate(context: vscode.ExtensionContext): void {
  // Make `ce-form-select` a single word so the whole class string underlines
  // on Ctrl, instead of just the `select` sub-token.
  applyClassWordPattern();

  // Must be registered before anything can open a synthetic document, which is
  // why it comes first: `embedded.ts` serves the `.ce` TypeScript / CSS
  // virtual documents through this provider.
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      EMBEDDED_SCHEME,
      embeddedContentProvider
    )
  );

  // Decoration styles (rebuilt whenever settings change).
  refreshHighlightStyles();
  initDiagnostics(context);
  void componentIndex.startWatching();

  // Build the component index once the workspace is ready.
  if (vscode.workspace.workspaceFolders?.length) {
    void componentIndex.scan(vscode.workspace.workspaceFolders);
  }

  // On-demand indexing: when a TypeScript document is opened (or is already
  // open) we parse it immediately. This keeps component completion working
  // even for single-file workspaces and for components the workspace scan
  // may have missed. No workspace folder is required.
  const indexTsDoc = (doc: vscode.TextDocument): void => {
    // Synthetic documents are `typescript` too (that is the whole point of the
    // bridge) — indexing them would invent components that do not exist.
    if (isEmbeddedUri(doc.uri)) return;
    if (TS_LANGUAGES.includes(doc.languageId)) {
      void componentIndex.parseFile(doc.uri);
    }
  };
  if (vscode.window.activeTextEditor) {
    indexTsDoc(vscode.window.activeTextEditor.document);
  }

  // --- providers -----------------------------------------------------------
  // Trigger characters include all letters so that — even after the suggestion
  // widget is dismissed (e.g. clicking elsewhere) — typing a letter such as
  // `p` inside class="..." re-triggers the Tailwind class completions.
  // Outside h`` templates the provider returns undefined, so this never
  // produces stray suggestions in plain TS/JS code.
  //
  // 🔴 The quote characters are NOT optional. VS Code's *default*
  // `editor.quickSuggestions` is `{ other: "offWhenInlineCompletions",
  // comments: "off", strings: "off" }`, i.e. **no completion is requested
  // while typing inside a string**. Every attribute *value* lives inside
  // quotes (`<style lang="scss">`, `class="px-4"`), so without a trigger on
  // the opening quote the value list never appears — attribute *names* work
  // because they sit outside a string. This is exactly why the built-in HTML
  // extension and Tailwind IntelliSense trigger on `"`. (`" "` was already in
  // the list for attribute names; the quotes close the value half.)
  const letterTriggers = Array.from({ length: 26 }, (_, i) =>
    String.fromCharCode(97 + i)
  ).concat(Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)));
  context.subscriptions.push(
    vscode.languages.registerFoldingRangeProvider(TS_SELECTOR, getFoldingProvider()),
    vscode.languages.registerDocumentFormattingEditProvider(TS_SELECTOR, getFormatProvider()),
    // Range formatting matters in `.ce`: the forwarded TypeScript / CSS
    // formatter only implements the *range* entry point, so a selection inside
    // <script> / <style> can only be served through it.
    vscode.languages.registerDocumentRangeFormattingEditProvider(
      TS_SELECTOR,
      getFormatProvider()
    ),
    vscode.languages.registerCompletionItemProvider(
      TS_SELECTOR,
      getCompletionProvider(),
      ...["-", "<", ".", " ", "$", "{", "@", "/", "[", "]", ":", '"', "'"],
      ...letterTriggers
    ),
    vscode.languages.registerDefinitionProvider(TS_SELECTOR, getDefinitionProvider()),
    // Hover was the one gap left: without it a `.ce` file showed no tooltip at
    // all, because the built-in TypeScript extension only answers for
    // `typescript` documents. See `hover.ts` / `forwardHover`.
    vscode.languages.registerHoverProvider(TS_SELECTOR, getHoverProvider())
  );

  registerAutoClose(context);

  // --- dynamic re-rendering ------------------------------------------------
  const refreshDeco = debounce((editor: vscode.TextEditor | undefined) => {
    if (editor) {
      applyHighlight(editor);
    }
  }, 150);

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        indexTsDoc(editor.document);
        applyHighlight(editor);
        applyTagMatch(editor);
      }
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      indexTsDoc(doc);
      // Opening a `.ce` is when a developer expects the squiggles to be there.
      // Without this the whole batch (shape rules + `<script>` type check) only
      // appeared after the first keystroke, which reads as "the extension does
      // not check anything". Restricted to `.ce`: a workspace restore can open
      // dozens of `.ts` files at once, and each one costs a real program.
      if (doc.languageId === "compelem-ce") scheduleDiagnostics(doc);
    }),
    vscode.window.onDidChangeTextEditorSelection((e) => {
      applyTagMatch(e.textEditor);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      // The bridge refreshes its virtual documents with a `WorkspaceEdit` on
      // every keystroke; those changes must not trigger diagnostics.
      if (isEmbeddedUri(e.document.uri)) return;
      if (!TS_LANGUAGES.includes(e.document.languageId)) return;
      scheduleDiagnostics(e.document);
      const active = vscode.window.activeTextEditor;
      if (active && active.document.uri.toString() === e.document.uri.toString()) {
        refreshDeco(active);
        applyTagMatch(active);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("compelem")) return;
      refreshHighlightStyles();
      revalidateOpenDocuments();
      // tailwindcss may have been installed/uninstalled — refresh the gate.
      resetTailwindInstalledCache();
      const active = vscode.window.activeTextEditor;
      if (active) {
        applyHighlight(active);
        applyTagMatch(active);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      resetTailwindInstalledCache();
    })
  );

  // The active editor should be decorated on activation too.
  const active = vscode.window.activeTextEditor;
  if (active) {
    applyHighlight(active);
    applyTagMatch(active);
    if (TS_LANGUAGES.includes(active.document.languageId)) {
      scheduleDiagnostics(active.document);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("compelem.formatTemplates", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const edits = computeTemplateEdits(editor.document);
      if (!edits.length) return;
      const we = new vscode.WorkspaceEdit();
      we.set(editor.document.uri, edits);
      await vscode.workspace.applyEdit(we);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerTextEditorCommand(
      "compelem.toggleComment",
      (editor) => {
        // HTML line-comment toggle inside h`` templates. Anything outside a
        // template falls through to the built-in line comment (Ctrl+/),
        // so non-template code keeps native behavior.
        if (!toggleHtmlComment(editor)) {
          void vscode.commands.executeCommand("editor.action.commentLine");
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerTextEditorCommand(
      "compelem.toggleBlockComment",
      (editor) => {
        // HTML block-comment toggle inside h`` templates (Ctrl+Shift+/).
        // Outside templates, fall through to the built-in block comment.
        if (!toggleBlockComment(editor)) {
          void vscode.commands.executeCommand("editor.action.blockComment");
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("compelem.refreshComponentIndex", async () => {
      if (vscode.workspace.workspaceFolders) {
        await componentIndex.scan(vscode.workspace.workspaceFolders);
      }
      await componentIndex.startWatching();
      void vscode.window.showInformationMessage(
        "Compelem component index refreshed."
      );
    })
  );
}

export function deactivate(): void {
  componentIndex.disposeWatching();
}
