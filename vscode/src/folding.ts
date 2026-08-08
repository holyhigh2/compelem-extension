import * as vscode from "vscode";
import { getConfig } from "./config";
import { findTemplateRanges, matchTagPairs, tokenizeTags } from "./htmlParser";

/**
 * Provides code folding for paired tags inside `h\`\`` templates. The folding
 * range covers the whole open tag line through the closing tag line.
 */
export function getFoldingProvider(): vscode.FoldingRangeProvider {
  return {
    provideFoldingRanges(document: vscode.TextDocument): vscode.FoldingRange[] {
      const cfg = getConfig();
      if (!cfg.folding.enabled) return [];
      const text = document.getText();
      const out: vscode.FoldingRange[] = [];
      for (const range of findTemplateRanges(text)) {
        const pairs = matchTagPairs(tokenizeTags(text, range));
        for (const p of pairs) {
          if (p.open.start === p.close.tagEnd) continue;
          const start = document.positionAt(p.open.start).line;
          const end = document.positionAt(p.close.tagEnd).line;
          if (end > start) {
            out.push(new vscode.FoldingRange(start, end));
          }
        }
      }
      return out;
    },
  };
}
