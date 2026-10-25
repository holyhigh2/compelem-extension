import * as vscode from "vscode";
import { docRangeAt } from "./utils";
import { findCeSectionsColumn0 } from "./htmlParser";
import { checkScriptClasses, type ScriptIssue } from "./vendor/script-rules";
import { createBaseResolver } from "./vendor/base-resolver";

/**
 * Build-time shape rules for the `<script>` section, surfaced in the editor.
 *
 * ## Why this file is a thin shell
 *
 * The rules themselves live in `vite/sfc/src/script-rules.ts` and are **not**
 * re-implemented here. `npm run compile` compiles that one file straight into
 * `out/vendor/script-rules.js` (CommonJS), and `src/vendor/script-rules.d.ts`
 * forwards the types back to the same source. So editor and build can only ever
 * disagree about *where* to draw the squiggle — never about *whether* a shape is
 * legal. A copy would drift, and drift here means the editor blesses a file the
 * build rejects (or the reverse, which is worse: a blank component with a clean
 * console).
 *
 * ## Why column-0 sections
 *
 * {@link findCeSectionsColumn0} reproduces the parser's own anchoring, because
 * that is the only shape the build recognises. An indented `<script>` is simply
 * not a section to the build, and the file then fails with "必须在 `<script>`
 * 里声明恰好一个组件类" — an error that names the class while the real culprit
 * is the indentation. Reporting it from the class offset, like the build does,
 * keeps the two messages identical.
 */
export function ceScriptShapeDiagnostics(
  doc: vscode.TextDocument,
  text: string,
  sevError: vscode.DiagnosticSeverity | null
): vscode.Diagnostic[] {
  if (sevError === null) return [];

  const sections = findCeSectionsColumn0(text);
  const template = sections.find((s) => s.name === "template");
  const script = sections.find((s) => s.name === "script");

  // `parseSfc` trims the trailing whitespace of a section body and its TAG_RE
  // already consumed the newline after the opening tag, so `contentStart` is
  // exactly the offset the rule's `issue.offset` is relative to.
  const body = script
    ? text.slice(script.contentStart, script.contentEnd).trimEnd()
    : "";
  // With no `<script>` at all, anchor on the `<template>` tag: that is the thing
  // demanding a component class, and it is where a reader would add one.
  const base = script
    ? script.contentStart
    : template
      ? template.openStart
      : 0;

  // Cross-file base resolution is what the build does too (see
  // `vite/sfc/src/index.ts`), and skipping it here means *every* component
  // whose base comes from an import — i.e. every real component — gets a
  // `W-CE-CLASS-BASE-UNRESOLVED` warning in the editor that the build never
  // prints. Same resolver, same file system, same verdict.
  //
  // Only `file:` documents can be resolved: an untitled buffer has no
  // directory to resolve `./RangeInput` against.
  const resolveExternal =
    doc.uri.scheme === "file" && body
      ? createBaseResolver(doc.uri.fsPath, body)
      : undefined;

  return checkScriptClasses(body, {
    hasTemplate: !!template,
    resolveExternal,
  }).map((issue) => toDiagnostic(doc, text, base, issue, sevError));
}

function toDiagnostic(
  doc: vscode.TextDocument,
  text: string,
  base: number,
  issue: ScriptIssue,
  sevError: vscode.DiagnosticSeverity
): vscode.Diagnostic {
  const at = Math.min(base + issue.offset, Math.max(0, text.length));
  // `offset` points at a `class` keyword, or is 0 when there is no class to
  // point at. Highlight `class Name` when it is there, one character otherwise,
  // so the squiggle never spans a whole line.
  const m = /^class\s+[A-Za-z_$][\w$]*/.exec(text.slice(at));
  const len = m ? m[0].length : 1;

  const diagnostic = new vscode.Diagnostic(
    docRangeAt(doc, at, len),
    `${issue.code}: ${issue.message}`,
    sevError
  );
  // `compelem-sfc` (not `ts`) so the problem is attributable to the SFC shape
  // rule rather than to the TypeScript language service.
  diagnostic.source = "compelem-sfc";
  diagnostic.code = issue.code;
  return diagnostic;
}
