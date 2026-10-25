import * as vscode from "vscode";

/**
 * Apply the compelem tooling to `.ts`, `.tsx`, `.js`, `.jsx` and `.ce` files.
 * Compelem `h\`\`` templates live in `.ts`/`.tsx` (and may appear in plain
 * JavaScript too), SFC templates live in `.ce` files, so all providers must
 * cover all of them.
 *
 * `scheme: "file"` is deliberate and load-bearing: it is what stops our own
 * providers from firing on the synthetic `compelem-embedded` documents that
 * `embedded.ts` opens as `typescript` / `typescriptreact` / `css` — without it
 * request forwarding would recurse into itself.
 */
export const TS_SELECTOR: vscode.DocumentSelector = [
  { language: "typescript", scheme: "file" },
  { language: "typescriptreact", scheme: "file" },
  { language: "javascript", scheme: "file" },
  { language: "javascriptreact", scheme: "file" },
  { language: "compelem-ce", scheme: "file" },
];

/** Language IDs the compelem tooling applies to. */
export const TS_LANGUAGES = [
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "compelem-ce",
];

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
