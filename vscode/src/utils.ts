import * as vscode from "vscode";

/**
 * Apply the compelem tooling to both `.ts` and `.tsx` files. Compelem
 * `h\`\`` templates live in either language, so all providers must cover both.
 */
export const TS_SELECTOR: vscode.DocumentSelector = [
  { language: "typescript", scheme: "file" },
  { language: "typescriptreact", scheme: "file" },
];

/** Language IDs the compelem tooling applies to. */
export const TS_LANGUAGES = ["typescript", "typescriptreact"];

/**
 * Build a `vscode.Range` from a document character offset and an optional length.
 */
export function docRangeAt(
  doc: vscode.TextDocument,
  offset: number,
  length = 0
): vscode.Range {
  const s = doc.positionAt(offset);
  const e = doc.positionAt(offset + length);
  return new vscode.Range(s, e);
}

/** Escape a string so it can be embedded into a RegExp. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Everything that can be read/written dynamically. Simple and debounce-friendly. */
export function debounce<A extends unknown[]>(
  fn: (...args: A) => void,
  ms: number
): (...args: A) => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  return (...args: A) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}
