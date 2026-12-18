import * as vscode from "vscode";

/**
 * Auto-import support for compelem symbols inserted by completions / snippets
 * (directives like `show`, `bind` and decorators like `@computed`, `@watch`).
 *
 * The heavy lifting lives in `computeImportEdits`, a pure function that works
 * on plain text so it can be unit-tested without a VS Code runtime. The VS
 * Code glue (`buildImportEdits`) only converts the offsets into `TextEdit`s.
 *
 * Rules:
 *  - a symbol already imported from *any* module (e.g. `import { computed }
 *    from "vue"`) is left alone — re-importing it from compelem would shadow
 *    or conflict with the existing one;
 *  - a symbol with a local module-level definition (`function computed() {}`,
 *    `const computed = ...`, ...) is left alone;
 *  - an existing `import { ... } from "compelem"` is extended in place;
 *  - otherwise a fresh import statement is inserted before the first import
 *    (or at the very top of the file when the file has no imports).
 */

export const DEFAULT_IMPORT_SOURCE = "compelem";

/** Module name used when auto-importing compelem symbols. */
export function getImportSource(): string {
  return vscode.workspace
    .getConfiguration("compelem")
    .get<string>("import.source", DEFAULT_IMPORT_SOURCE);
}

export interface ImportStmt {
  /** Offset of the `import` keyword. */
  start: number;
  /** Offset just after the statement (incl. optional `;`). */
  end: number;
  /** Module specifier (from '...'). */
  source: string;
  /** Named imports (aliases resolved to the original name, `type` stripped). */
  names: string[];
  /** Raw import specifiers as written (`type` prefixes / `as` aliases kept). */
  raws: string[];
  /** Whether the statement ends with a semicolon. */
  hasSemi: boolean;
}

/** Matches `import { a, b as c, type D } from "mod";`. */
const IMPORT_RE =
  /import\s+(?:[\w$]+\s*,\s*)?(?:type\s+)?\{\s*([^}]*?)\s*\}\s*from\s*['"]([^'"]+)['"][ \t]*;?/g;

/**
 * Collect every named-import statement in `text`. Default / namespace
 * imports (`import X from ...`, `import * as X from ...`) are ignored.
 */
export function collectImports(text: string): ImportStmt[] {
  const out: ImportStmt[] = [];
  let m: RegExpExecArray | null;
  while ((m = IMPORT_RE.exec(text)) !== null) {
    const raws = m[1]
      ? m[1]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const names = raws.map((s) => {
      let t = s.replace(/^type\s+/, "");
      return t.split(/\s+as\s+/)[0].trim();
    });
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      source: m[2],
      names,
      raws,
      hasSemi: m[0].trimEnd().endsWith(";"),
    });
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when the symbol has a module-level definition in the same file. */
export function hasLocalDefinition(text: string, symbol: string): boolean {
  const re = new RegExp(
    "\\b(?:export\\s+)?(?:function|const|let|var|class)\\s+" +
      escapeRegExp(symbol) +
      "\\b"
  );
  return re.test(text);
}

/** A pending import edit. When `replaceEnd` is set, replaces [offset, replaceEnd). */
export interface ImportEdit {
  offset: number;
  text: string;
  replaceEnd?: number;
}

/**
 * Pure version of the import logic — returns the raw insert offsets/texts so
 * it can be tested without a VS Code runtime.
 */
export function computeImportEdits(
  text: string,
  symbols: string[],
  source: string
): ImportEdit[] {
  const stmts = collectImports(text);
  const imported = new Set<string>();
  for (const s of stmts) for (const n of s.names) imported.add(n);

  // Entries may carry an inline `type` modifier (`"type ResourceView"`), which
  // keeps the generated import valid under `verbatimModuleSyntax`.
  const needed = [...new Set(symbols)]
    .map((s) => s.trim())
    .filter((s) => {
      if (!s) return false;
      const name = s.replace(/^type\s+/, "");
      return !imported.has(name) && !hasLocalDefinition(text, name);
    })
    .sort();

  if (!needed.length) return [];

  const same = stmts.find((s) => s.source === source);
  if (same) {
    // Rewrite the whole `import { ... } from "compelem";` statement so the
    // merged list is re-sorted and formatted cleanly. Existing raw specifiers
    // (aliases / `type` prefixes) are preserved.
    const merged = [...same.raws, ...needed].sort();
    const semi = same.hasSemi ? ";" : "";
    let stmt = `import { ${merged.join(", ")} } from '${source}'${semi}`;
    // Keep the line break that follows the statement (a bare rewrite would
    // glue the next line onto the import when the original had no `;`).
    let replaceEnd = same.end;
    let tail = "";
    if (text[replaceEnd] === "\r") {
      tail = "\r";
      replaceEnd++;
    }
    if (text[replaceEnd] === "\n") {
      tail += "\n";
      replaceEnd++;
    }
    return [{ offset: same.start, text: stmt + tail, replaceEnd }];
  }

  const insertAt = stmts.length ? stmts[0].start : 0;
  const stmt = `import { ${needed.join(", ")} } from '${source}';\n`;
  return [{ offset: insertAt, text: stmt }];
}

/**
 * Build `TextEdit`s that make `symbols` importable from the compelem module.
 * Returns an empty array when nothing needs importing.
 */
export function buildImportEdits(
  doc: vscode.TextDocument,
  symbols: string[]
): vscode.TextEdit[] {
  const text = doc.getText();
  const edits = computeImportEdits(text, symbols, getImportSource());
  return edits.map((e) => {
    const pos = doc.positionAt(e.offset);
    if (e.replaceEnd !== undefined) {
      return new vscode.TextEdit(
        new vscode.Range(pos, doc.positionAt(e.replaceEnd)),
        e.text
      );
    }
    return new vscode.TextEdit(new vscode.Range(pos, pos), e.text);
  });
}
