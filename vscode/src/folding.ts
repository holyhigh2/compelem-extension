import * as vscode from "vscode";
import { getConfig } from "./config";
import { computeFoldingRanges } from "./foldingRanges";

/**
 * Provides code folding for compelem sources.
 *
 * Ranges come from two places (see `foldingRanges.ts`):
 *
 *  - **paired HTML tags inside a template** — `h\`\`` templates in
 *    `.ts` / `.tsx` and the `<template>` body of a `.ce` SFC;
 *  - **`.ce` structural ranges** — the top-level section tags
 *    (`<template>` / `<script>` / `<style>` / `<cssvar>`) and every
 *    multi-line `{ ... }` block inside `<script>` / `<style>`.
 *
 * The second group is not optional: VS Code only uses indentation-based
 * folding when a language has *no* folding range provider. We register one
 * for `compelem-ce`, so any range we do not emit here is simply unfolded.
 *
 * All offset→line maths and the brace/string/comment scanning live in the
 * `vscode`-free `foldingRanges` module so they can be probed from plain Node.
 */
export function getFoldingProvider(): vscode.FoldingRangeProvider {
  return {
    provideFoldingRanges(document: vscode.TextDocument): vscode.FoldingRange[] {
      const cfg = getConfig();
      if (!cfg.folding.enabled) return [];
      const isCe = document.languageId === "compelem-ce";
      return computeFoldingRanges(document.getText(), isCe).map(
        (r) => new vscode.FoldingRange(r.startLine, r.endLine)
      );
    },
  };
}
