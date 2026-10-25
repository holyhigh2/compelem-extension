/**
 * Request forwarding: give `.ce` files the *real* TypeScript / CSS language
 * services.
 *
 * The problem this solves: `.ce` is a custom VS Code language
 * (`compelem-ce`), so the built-in TypeScript extension never runs on it —
 * `<script>` had no completions at all, and `<template>` only ever got the
 * regex-based `this.` list from `completion.ts`.
 *
 * The mechanism is VS Code's documented "request forwarding" pattern
 * (`api/references/embedded-languages` → *Request Forwarding*, the same trick
 * the built-in HTML extension uses for embedded `<script>` / `<style>`):
 *
 *  1. build a synthetic document in `ceSource.ts` whose language is
 *     `typescript` / `typescriptreact` / `css`, containing the interesting
 *     slice of the SFC plus the class body;
 *  2. serve it through a `TextDocumentContentProvider` under its own URI
 *     scheme (so our own providers, which are pinned to `scheme: "file"`, can
 *     never fire on it — the recursion guard);
 *  3. `openTextDocument` + `setTextDocumentLanguage`, then call
 *     `vscode.executeCompletionItemProvider` / `…FormatRangeProvider` on it;
 *  4. map every returned range back through the anchors from (1).
 *
 * Three deliberate choices:
 *
 *  - The virtual URI keeps the source document's **path** and carries its
 *    slice in the **fragment**, never in the query. The built-in TypeScript
 *    extension's `toTsFilePath()` ends with
 *    `… + (uri.fragment ? "#" + uri.fragment : "")` and never looks at
 *    `uri.query` (verified in the deobfuscated `extension.js`), so
 *    `?k=script` vs `?k=style` collided on one tsserver file name — whichever
 *    slice was synced last answered for all four (measured: right after the
 *    `<style>` slice was opened under the same name, a definition request on
 *    `@state` came back **empty**).
 *  - What the language service sees is *not* the real directory: its file name
 *    is `^/<scheme>/<authority>/<path>`, which TypeScript treats as **relative
 *    to the extension host's CWD**, not to the project. Import resolution
 *    therefore cannot be relied on, so `virtualFor` hands the builders a
 *    resolver that makes module specifiers absolute (`moduleResolver.ts`).
 *  - The virtual document is refreshed with a `WorkspaceEdit` instead of
 *    being reopened under a fresh URI on every keystroke. A new URI per
 *    request would be simpler but leaks one TextDocument (and one language
 *    service buffer) per keystroke; one doc per (file, slice) does not.
 *
 * Everything degrades gracefully: when the language service is missing (e.g. a
 * VS Code build without the built-in TypeScript extension) or answers nothing,
 * the caller falls back to its local providers.
 */

import * as vscode from "vscode";
import {
  buildCssvarVirtual,
  buildScriptVirtual,
  buildStyleVirtual,
  buildTemplateVirtual,
  insideTemplateExpression,
  isSyntheticMember,
  mapFromVirtual,
  mapToVirtual,
  sectionAt,
  type Anchor,
  type VirtualDoc,
  type VirtualKind,
} from "./ceSource";
import { getConfig } from "./config";
import { effectiveIndent } from "./indent";
import { createSpecifierResolver } from "./moduleResolver";

/** URI scheme of the synthetic documents. */
export const EMBEDDED_SCHEME = "compelem-embedded";

/** True for documents produced by this module — the recursion guard. */
export function isEmbeddedUri(uri: vscode.Uri): boolean {
  return uri.scheme === EMBEDDED_SCHEME;
}

interface ServedContent {
  content: string;
  languageId: string;
}

/**
 * Contents of the synthetic documents, keyed by URI. `provideTextDocumentContent`
 * reads from here; it is consulted only when a document is opened, which is why
 * `ensureVirtualDoc` has to push later changes through an edit.
 */
const served = new Map<string, ServedContent>();

export const embeddedContentProvider: vscode.TextDocumentContentProvider = {
  provideTextDocumentContent(uri: vscode.Uri): string {
    return served.get(uri.toString())?.content ?? "";
  },
};

// ---------------------------------------------------------------------------
// document plumbing
// ---------------------------------------------------------------------------

async function openVirtualDoc(
  source: vscode.TextDocument,
  kind: VirtualKind,
  virtual: VirtualDoc
): Promise<vscode.TextDocument | undefined> {
  const uri = source.uri.with({
    scheme: EMBEDDED_SCHEME,
    // The slice id lives in the **fragment**: `toTsFilePath()` keeps the
    // fragment but drops the query, and a dropped slice id means the four
    // virtual documents share one tsserver file name. See the module comment.
    query: "",
    fragment: `k=${kind}`,
  });
  const key = uri.toString();
  served.set(key, { content: virtual.content, languageId: virtual.languageId });

  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(uri);
  } catch {
    return undefined;
  }
  if (!doc) return undefined;

  // Opening guesses the language from the file name (`.ce` → `compelem-ce`),
  // and `setTextDocumentLanguage` swaps the document instance for the same
  // URI, so the returned value is the one to keep using.
  if (doc.languageId !== virtual.languageId) {
    try {
      doc = await vscode.languages.setTextDocumentLanguage(
        doc,
        virtual.languageId
      );
    } catch {
      return undefined;
    }
  }

  // Keep the buffer in step with the (possibly edited) source. Without this an
  // already-open virtual document keeps serving the text from the previous
  // keystroke and every mapped offset would be wrong.
  const current = doc.getText();
  if (current !== virtual.content) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      uri,
      new vscode.Range(doc.positionAt(0), doc.positionAt(current.length)),
      virtual.content
    );
    try {
      await vscode.workspace.applyEdit(edit);
    } catch {
      return undefined;
    }
    doc =
      vscode.workspace.textDocuments.find(
        (d) => d.uri.toString() === key
      ) ?? doc;
  }
  return doc;
}

/**
 * Build the virtual document for one slice of `source`.
 *
 * Module specifiers written in the `<script>` body are rewritten to absolute
 * disk paths first — the language service cannot resolve them from its
 * synthetic file name (see `moduleResolver.ts`), and an unresolved import
 * quietly degrades every feature for the symbols it brings in.
 */
function virtualFor(
  source: vscode.TextDocument,
  text: string,
  kind: VirtualKind
): VirtualDoc | undefined {
  const path =
    kind === "style" || source.uri.scheme !== "file" ? undefined : source.uri.fsPath;
  const resolve = path ? createSpecifierResolver(path) : undefined;
  switch (kind) {
    case "script":
      return buildScriptVirtual(text, resolve);
    case "style":
      return buildStyleVirtual(text);
    case "cssvar":
      return buildCssvarVirtual(text, resolve);
    default:
      return buildTemplateVirtual(text, resolve);
  }
}

/**
 * Decide which slice of the document the request at `offset` belongs to, or
 * `undefined` when the request is not ours to forward.
 */
function targetKind(
  text: string,
  offset: number
): { kind: VirtualKind } | undefined {
  const section = sectionAt(text, offset);
  if (!section) return undefined;
  if (section.name === "script") return { kind: "script" };
  if (section.name === "style") return { kind: "style" };
  // `<cssvar>` bodies are JavaScript expressions (`accentColor: this.count > 2
  // ? … : …`), which is exactly what `buildCssvarVirtual` re-hosts as probe
  // functions — so `this.` inside the block gets real IntelliSense instead of
  // the regex fallback.
  if (section.name === "cssvar") return { kind: "cssvar" };
  if (section.name === "template") {
    // Markup is not TypeScript — only expressions are worth forwarding.
    return insideTemplateExpression(text, section, offset)
      ? { kind: "template" }
      : undefined;
  }
  return undefined;
}

function mapRange(
  anchors: readonly Anchor[],
  from: vscode.TextDocument,
  to: vscode.TextDocument,
  range: vscode.Range
): vscode.Range | undefined {
  const start = mapFromVirtual(anchors, from.offsetAt(range.start));
  const end = mapFromVirtual(anchors, from.offsetAt(range.end));
  if (start === undefined || end === undefined) return undefined;
  return new vscode.Range(to.positionAt(start), to.positionAt(end));
}

// ---------------------------------------------------------------------------
// completion
// ---------------------------------------------------------------------------

/**
 * Both `CompletionItem.range` and `TextEdit` may be expressed either as a plain
 * range or as an insert/replace pair (that is how VS Code models the "replace a
 * prefix vs. insert a suffix" behaviour). Normalise to a single range.
 */
type RangeSpec =
  | vscode.Range
  | { inserting: vscode.Range; replacing: vscode.Range };

function pickRange(spec: RangeSpec | undefined): vscode.Range | undefined {
  if (!spec) return undefined;
  if ("start" in spec) return spec as vscode.Range;
  const pair = spec as { inserting: vscode.Range; replacing: vscode.Range };
  return pair.replacing ?? pair.inserting;
}

/**
 * `CompletionItem.label` is either a plain string or a structured label.
 */
function labelText(label: vscode.CompletionItem["label"]): string {
  return typeof label === "string" ? label : label?.label ?? "";
}

/**
 * Rewrite one item so that it applies to the *source* document.
 *
 * `additionalTextEdits` (the "add import" edits TypeScript likes to attach)
 * are dropped on purpose: they point at the blanked-out head of the synthetic
 * document and have no meaningful counterpart in the SFC.
 */
function remapItem(
  item: vscode.CompletionItem,
  anchors: readonly Anchor[],
  from: vscode.TextDocument,
  to: vscode.TextDocument
): vscode.CompletionItem | undefined {
  // The synthetic bridge members (`__ce_expr_0__`, `__ce_template__`) are an
  // implementation detail of `buildTemplateVirtual`. Since the probe functions
  // are module-level `function f(this: C)` declarations rather than class
  // members they no longer show up on their own; this is the guard that keeps
  // that promise if the language service ever offers them through some other
  // channel (a symbol/file-scope completion, for instance).
  if (isSyntheticMember(labelText(item.label))) return undefined;

  let range: vscode.Range | undefined;
  let insertText: string | vscode.SnippetString | undefined = item.insertText;

  const edit = item.textEdit as unknown as
    | {
      newText: string;
      range?: RangeSpec;
      insert?: vscode.Range;
      replace?: vscode.Range;
    }
    | undefined;
  if (edit && typeof edit.newText === "string") {
    insertText = edit.newText;
    const spec = pickRange(edit.range) ?? edit.replace ?? edit.insert;
    if (!spec) return undefined;
    range = mapRange(anchors, from, to, spec);
  } else if (item.range) {
    const spec = pickRange(item.range);
    if (!spec) return undefined;
    range = mapRange(anchors, from, to, spec);
  }
  // A range that does not survive the mapping cannot be placed safely.
  if (!range && (edit || item.range)) return undefined;

  const out = new vscode.CompletionItem(item.label, item.kind);
  out.detail = item.detail;
  out.documentation = item.documentation;
  out.filterText = item.filterText;
  out.sortText = item.sortText;
  out.preselect = item.preselect;
  out.commitCharacters = item.commitCharacters;
  out.tags = item.tags;
  if (insertText !== undefined) out.insertText = insertText;
  if (range) out.range = range;
  return out;
}

/**
 * Ask the TypeScript / CSS language service for completions at `position`.
 *
 * Returns `undefined` when the position is not covered by a virtual document
 * (markup, top-level tags, other sections) or when the language service has
 * nothing to say — the caller then keeps its own answer.
 */
export async function forwardCompletion(
  source: vscode.TextDocument,
  position: vscode.Position,
  triggerCharacter?: string
): Promise<vscode.CompletionItem[] | undefined> {
  if (!getConfig().completion.embedded) return undefined;
  if (isEmbeddedUri(source.uri)) return undefined;

  const text = source.getText();
  const offset = source.offsetAt(position);
  const target = targetKind(text, offset);
  if (!target) return undefined;

  const virtual = virtualFor(source, text, target.kind);
  if (!virtual) return undefined;
  const virtOffset = mapToVirtual(virtual.anchors, offset);
  if (virtOffset === undefined) return undefined;

  const doc = await openVirtualDoc(source, target.kind, virtual);
  if (!doc) return undefined;

  let list: vscode.CompletionList | undefined;
  try {
    list = await vscode.commands.executeCommand<vscode.CompletionList>(
      "vscode.executeCompletionItemProvider",
      doc.uri,
      doc.positionAt(virtOffset),
      triggerCharacter
    );
  } catch {
    return undefined;
  }
  if (!list || !list.items.length) return undefined;

  const out: vscode.CompletionItem[] = [];
  for (const item of list.items) {
    const mapped = remapItem(item, virtual.anchors, doc, source);
    if (mapped) out.push(mapped);
  }
  return out.length ? out : undefined;
}

// ---------------------------------------------------------------------------
// definition
// ---------------------------------------------------------------------------

/** Normalise the two shapes the language service can answer with. */
function asLocation(
  entry: vscode.Location | vscode.LocationLink
): vscode.Location | undefined {
  const link = entry as vscode.LocationLink;
  if (link && link.targetUri) {
    const range = link.targetSelectionRange ?? link.targetRange;
    return range ? new vscode.Location(link.targetUri, range) : undefined;
  }
  const loc = entry as vscode.Location;
  return loc && loc.uri && loc.range ? loc : undefined;
}

/**
 * Bring a definition target back into source coordinates.
 *
 * A target *inside* the synthetic document (the class member behind
 * `this.count`, say) maps through the anchors. A target in a real file — the
 * declaration of an imported symbol, a stylesheet — is already meaningful to
 * the user and is passed through untouched.
 */
function remapLocation(
  location: vscode.Location,
  anchors: readonly Anchor[],
  from: vscode.TextDocument,
  to: vscode.TextDocument
): vscode.Location | undefined {
  if (!isEmbeddedUri(location.uri)) return location;
  const range = mapRange(anchors, from, to, location.range);
  return range ? new vscode.Location(to.uri, range) : undefined;
}

/**
 * Ask the TypeScript language service where the symbol at `position` is
 * declared.
 *
 * This is what makes Ctrl+click work in a `.ce` file at all. The built-in
 * TypeScript extension never runs on the `compelem-ce` language, so without the
 * bridge an import in `<script>` — or a `this.xxx` reference in a template
 * expression — had nowhere to jump to. Markup is not forwarded (`targetKind`
 * refuses it), which is why the CSS-class navigation in `definition.ts` still
 * runs for `class="..."`.
 *
 * Returns `undefined` when the position is not ours to forward or when the
 * language service knows nothing; the caller then keeps its own answer.
 */
export async function forwardDefinition(
  source: vscode.TextDocument,
  position: vscode.Position
): Promise<vscode.Location[] | undefined> {
  if (!getConfig().navigation.enabled) return undefined;
  if (isEmbeddedUri(source.uri)) return undefined;
  // Same gate as `forwardCompletion`'s caller: only a real SFC takes this path.
  if (source.languageId !== "compelem-ce") return undefined;

  const text = source.getText();
  const offset = source.offsetAt(position);
  const target = targetKind(text, offset);
  if (!target) return undefined;

  const virtual = virtualFor(source, text, target.kind);
  if (!virtual) return undefined;
  const virtOffset = mapToVirtual(virtual.anchors, offset);
  if (virtOffset === undefined) return undefined;

  const doc = await openVirtualDoc(source, target.kind, virtual);
  if (!doc) return undefined;

  let answer: vscode.Definition | undefined;
  try {
    answer = await vscode.commands.executeCommand<vscode.Definition>(
      "vscode.executeDefinitionProvider",
      doc.uri,
      doc.positionAt(virtOffset)
    );
  } catch {
    return undefined;
  }
  if (!answer) return undefined;

  const out: vscode.Location[] = [];
  for (const entry of Array.isArray(answer) ? answer : [answer]) {
    const loc = asLocation(entry);
    if (!loc) continue;
    const mapped = remapLocation(loc, virtual.anchors, doc, source);
    if (mapped) out.push(mapped);
  }
  return out.length ? out : undefined;
}

// ---------------------------------------------------------------------------
// hover
// ---------------------------------------------------------------------------

/**
 * Ask the TypeScript language service what the symbol at `position` is.
 *
 * This is what makes hovering work in a `.ce` file at all: the built-in
 * TypeScript extension answers for `typescript` documents only, and a `.ce`
 * document is `compelem-ce` — so the very same code showed a signature in a
 * `.ts` file and nothing at all in the SFC.
 *
 * The contents are forwarded as they are: they are the `MarkedString` /
 * `MarkdownString` values VS Code itself would render for that symbol.
 *
 * Returns `undefined` when the position is not ours to forward or when the
 * language service knows nothing. There is deliberately no local fallback —
 * an empty answer means "nothing to say here", which is the honest answer.
 */
export async function forwardHover(
  source: vscode.TextDocument,
  position: vscode.Position
): Promise<vscode.Hover | undefined> {
  if (!getConfig().navigation.enabled) return undefined;
  if (isEmbeddedUri(source.uri)) return undefined;
  if (source.languageId !== "compelem-ce") return undefined;

  const text = source.getText();
  const offset = source.offsetAt(position);
  const target = targetKind(text, offset);
  if (!target) return undefined;

  const virtual = virtualFor(source, text, target.kind);
  if (!virtual) return undefined;
  const virtOffset = mapToVirtual(virtual.anchors, offset);
  if (virtOffset === undefined) return undefined;

  const doc = await openVirtualDoc(source, target.kind, virtual);
  if (!doc) return undefined;

  let answer: vscode.Hover[] | undefined;
  try {
    answer = await vscode.commands.executeCommand<vscode.Hover[]>(
      "vscode.executeHoverProvider",
      doc.uri,
      doc.positionAt(virtOffset)
    );
  } catch {
    return undefined;
  }
  if (!answer || !answer.length) return undefined;

  const contents: vscode.MarkedString[] = [];
  for (const hover of answer) {
    for (const entry of hover.contents) {
      // `Hover.contents` mixes `MarkedString` and `MarkdownString`; the
      // constructor renders either shape, the typings just cannot spell the
      // union.
      contents.push(entry as vscode.MarkedString);
    }
  }
  if (!contents.length) return undefined;

  const first = answer[0];
  const range = first.range
    ? mapRange(virtual.anchors, doc, source, first.range)
    : undefined;
  return new vscode.Hover(contents, range);
}

// ---------------------------------------------------------------------------
// range formatting
// ---------------------------------------------------------------------------

/**
 * Overlay `edits` onto `base`, a slice of `doc` that starts at `baseStart`.
 *
 * Edits that fall outside the slice are dropped rather than clamped — an answer
 * computed for a different range means we cannot trust its offsets.
 */
export function applyTextEdits(
  doc: vscode.TextDocument,
  base: string,
  edits: readonly vscode.TextEdit[],
  baseStart = 0
): string {
  const spans = edits
    .map((e) => ({
      start: doc.offsetAt(e.range.start) - baseStart,
      end: doc.offsetAt(e.range.end) - baseStart,
      text: e.newText,
    }))
    .filter((s) => s.start >= 0 && s.end <= base.length && s.start <= s.end)
    .sort((a, b) => a.start - b.start);

  let out = "";
  let cursor = 0;
  for (const s of spans) {
    if (s.start < cursor) continue; // overlapping edit — keep the first
    out += base.slice(cursor, s.start) + s.text;
    cursor = s.end;
  }
  return out + base.slice(cursor);
}

/**
 * Format one section body **as a standalone file** and return the new text.
 *
 * Why a dedicated document instead of forwarding a range of the source file
 * (which is what `<script>` still does): the CSS formatter answers a range
 * request with a single edit that spans **whole lines** — measured, for
 * `<style scope="inner">\n:host(…) {…}\n</style>` it returns
 * `Range(line 216, col 0) … Range(line 218, col 8)`, i.e. it owns the
 * `<style>` and `</style>` lines too. Two consequences, both bad:
 *
 *  - every such edit starts *before* the body, so `applyEdits` drops it and
 *    `<style>` was in fact never formatted (only re-indented);
 *  - any path that applies it verbatim (the *selection* formatter does) eats
 *    the section tags, which is how `<style scope="inner">  :host(…) {` with a
 *    lost `}` — CSS silently gone from the build — gets produced.
 *
 * Formatting a document that *contains only the body* makes both impossible:
 * the answer can only describe the body, and it is applied to the body.
 *
 * The caller passes an already **dedented** body (column 0), because the CSS
 * formatter copies the first line's indentation onto every line it emits — a
 * body indented by the SFC layout comes back with that indent baked in.
 */
export async function formatSectionBody(
  source: vscode.TextDocument,
  kind: "script" | "style",
  body: string
): Promise<string | undefined> {
  if (!getConfig().format.embeddedSections) return undefined;
  if (isEmbeddedUri(source.uri)) return undefined;

  const virtual: VirtualDoc = {
    content: body,
    languageId: kind === "script" ? "typescript" : "css",
    // No mapping back: the answer replaces the body wholesale.
    anchors: [{ origStart: 0, virtStart: 0, length: body.length }],
  };

  const doc = await openVirtualDoc(
    source,
    kind === "script" ? "fmt-script" : "fmt-style",
    virtual
  );
  if (!doc) return undefined;

  // Same source as the skeleton's indent — see `indent.ts`. Reading
  // `editor.tabSize` here used to disagree with `compelem.format.indentSize`
  // (a user-set 2 against the default 4), so a `<style>` block got a 2-space
  // pad and 4-space contents in the same file.
  const editorCfg = effectiveIndent(source);
  const options: vscode.FormattingOptions = {
    tabSize: editorCfg.tabSize,
    insertSpaces: editorCfg.insertSpaces,
  };

  let edits: vscode.TextEdit[] | undefined;
  try {
    edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
      "vscode.executeFormatDocumentProvider",
      doc.uri,
      options
    );
  } catch {
    return undefined;
  }
  // An empty answer means "already tidy" — hand back the input so the caller's
  // indent pass still runs (that is what keeps `formatOnSave` idempotent).
  if (!edits || !edits.length) return body;
  if (doc.getText() !== body) return body;
  return applyTextEdits(doc, body, edits);
}

/**
 * Ask the TypeScript / CSS formatter to format the `<script>` / `<style>`
 * section that contains `range`. Returns edits already expressed in source
 * coordinates, or `undefined` when the range is not in one of those sections.
 */
export async function forwardRangeFormat(
  source: vscode.TextDocument,
  range: vscode.Range
): Promise<vscode.TextEdit[] | undefined> {
  if (!getConfig().format.embeddedSections) return undefined;
  if (isEmbeddedUri(source.uri)) return undefined;

  const text = source.getText();
  const offset = source.offsetAt(range.start);
  const section = sectionAt(text, offset);
  if (!section) return undefined;
  if (section.name !== "script" && section.name !== "style") return undefined;

  const kind: VirtualKind = section.name === "script" ? "script" : "style";
  const virtual = virtualFor(source, text, kind);
  if (!virtual) return undefined;
  const virtStart = mapToVirtual(virtual.anchors, source.offsetAt(range.start));
  const virtEnd = mapToVirtual(virtual.anchors, source.offsetAt(range.end));
  if (virtStart === undefined || virtEnd === undefined) return undefined;

  // `openTextDocument` is typed as always resolving, but a failing content
  // provider can still hand back nothing — never dereference it.
  const doc = await openVirtualDoc(source, kind, virtual);
  if (!doc) return undefined;

  // Same source as the skeleton's indent — see `indent.ts`. Reading
  // `editor.tabSize` here used to disagree with `compelem.format.indentSize`
  // (a user-set 2 against the default 4), so a `<style>` block got a 2-space
  // pad and 4-space contents in the same file.
  const editorCfg = effectiveIndent(source);
  const options: vscode.FormattingOptions = {
    tabSize: editorCfg.tabSize,
    insertSpaces: editorCfg.insertSpaces,
  };

  let edits: vscode.TextEdit[] | undefined;
  try {
    edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
      "vscode.executeFormatRangeProvider",
      doc.uri,
      new vscode.Range(doc.positionAt(virtStart), doc.positionAt(virtEnd)),
      options
    );
  } catch {
    return undefined;
  }
  if (!edits || !edits.length) return undefined;

  const out: vscode.TextEdit[] = [];
  for (const edit of edits) {
    const mapped = mapRange(virtual.anchors, doc, source, edit.range);
    if (mapped) out.push(new vscode.TextEdit(mapped, edit.newText));
  }
  return out.length ? out : undefined;
}
