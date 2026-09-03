import * as vscode from "vscode";
import { createRequire } from "node:module";
import * as path from "node:path";
import { TAILWIND_CLASSES } from "./tailwindData";

let classSet: Set<string> | undefined;

/** Lazily build the Set of bundled Tailwind default classes. */
function getClassSet(): Set<string> {
  if (!classSet) classSet = new Set(TAILWIND_CLASSES);
  return classSet;
}

/**
 * Filter the bundled Tailwind classes by a case-sensitive prefix. `custom`
 * classes from the `compelem.completion.tailwind.customClasses` setting are
 * merged in before filtering (so they are also prefix-searchable).
 */
export function filterTailwindClasses(
  prefix: string,
  custom: string[] = []
): string[] {
  const set = new Set(getClassSet());
  for (const c of custom) set.add(c);
  if (!prefix) return [...set].sort();
  return [...set].filter((c) => c.startsWith(prefix)).sort();
}

// ---------------------------------------------------------------------------
// Gate: the workspace must have `tailwindcss` installed for class completion
// to be offered (per project requirement — no tailwindcss, no suggestions).
// ---------------------------------------------------------------------------

let installedCache: boolean | undefined;

/**
 * True when the first workspace folder has `tailwindcss` resolvable from its
 * package.json (works for npm and pnpm layouts). The result is cached and can
 * be cleared via `resetTailwindInstalledCache()` (e.g. on config/workspace
 * change) so a fresh install is picked up without restarting VS Code.
 */
export function isTailwindInstalled(): boolean {
  if (installedCache !== undefined) return installedCache;
  installedCache = false;
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return installedCache;
  try {
    const pkgJson = path.join(folder.uri.fsPath, "package.json");
    const req = createRequire(pkgJson);
    req.resolve("tailwindcss");
    installedCache = true;
  } catch {
    installedCache = false;
  }
  return installedCache;
}

/** Drop the cached install check (called when workspace/config changes). */
export function resetTailwindInstalledCache(): void {
  installedCache = undefined;
}
