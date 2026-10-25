/**
 * How the extension gets hold of the TypeScript API.
 *
 * The extension ships with **no runtime dependencies**, so `require("typescript")`
 * only succeeds here by luck (a hoisted workspace install). What always works is
 * the copy VS Code itself ships — `resources/app/extensions/node_modules/typescript`
 * is a real installation complete with `lib.*.d.ts`, which is what
 * `ts.getDefaultLibFilePath()` needs. Reusing it costs nothing in package size
 * and has the nice side effect of checking your `.ce` with exactly the
 * TypeScript version that already powers your `.ts` files.
 *
 * When neither source is available the walkthrough stops here and every caller
 * falls back to whatever local behaviour it had before — no error surfaces, the
 * feature simply stays off.
 */

import * as vscode from "vscode";
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TypeScriptModule = any;

let resolved: TypeScriptModule | undefined;
let looked = false;

function tryRequire(id: string): TypeScriptModule | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(id);
  } catch {
    return undefined;
  }
}

/** TypeScript bundled with VS Code, if the installation ships one. */
function bundledPath(): string | undefined {
  const appRoot = vscode.env.appRoot;
  if (!appRoot) return undefined;
  return path.join(appRoot, "extensions", "node_modules", "typescript");
}

/**
 * The best available TypeScript, or `undefined` when there is none.
 *
 * The result is memoised: `require` of either candidate is expensive and the
 * answer cannot change while VS Code is running.
 */
export function loadTypeScript(): TypeScriptModule | undefined {
  if (looked) return resolved;
  looked = true;
  resolved = tryRequire("typescript");
  if (resolved) return resolved;
  const bundled = bundledPath();
  if (bundled) resolved = tryRequire(bundled);
  return resolved;
}

/** Forget the memo — exported for tests. */
export function resetTypeScriptCache(): void {
  resolved = undefined;
  looked = false;
}
