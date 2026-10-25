/**
 * Resolve the module specifiers written in a `.ce` `<script>` body into
 * **absolute disk paths**, so that the forwarded TypeScript request can still
 * find them.
 *
 * ## Why this is necessary (measured, not assumed)
 *
 * The built-in TypeScript extension hands tsserver a *synthetic* file name for
 * our virtual documents — `toTsFilePath()` in
 * `typescript-language-features/dist/extension.js` (deobfuscated, `Ld = "^"`,
 * `NP = "ts-nul-authority"`):
 *
 *     "^" + "/" + uri.scheme + "/" + (uri.authority || "ts-nul-authority")
 *         + (uri.path.startsWith("/") ? uri.path : "/" + uri.path)
 *         + (uri.fragment ? "#" + uri.fragment : "")
 *
 * Two consequences worth spelling out:
 *
 *  - the **query is dropped, the fragment is kept** — which is why the slice id
 *    of a virtual document lives in the fragment (`embedded.ts`);
 *  - the result is **not** an absolute path (`ts.getRootLength()` returns 0 for
 *    a leading `^`), so TypeScript resolves it against **tsserver's current
 *    directory** — the extension host process' CWD, not the workspace root.
 *
 * Module resolution then walks up from `<cwd>/^/compelem-embedded/ts-nul-authority/F:/x/src`,
 * and that walk-up list contains the **ancestors of the CWD itself**. So a bare
 * specifier only resolves when the CWD sits *inside* the project (then the walk
 * passes through the real `<project>/node_modules`); a CWD above it or
 * unrelated to it never does. Probed against the real tsserver, asking for the
 * definition of `state` in `@state` of the demo's `MyCounter.ce`:
 *
 *   | tsserver CWD                 | `<cwd>` inside the project? | `@state` lands on           |
 *   |------------------------------|-----------------------------|-----------------------------|
 *   | `F:/github/compelem-demo`    | yes (the root)              | `…/decorators/state.d.ts` ✅ |
 *   | `F:/github/compelem-demo/src`| yes (below the root)        | `…/decorators/state.d.ts` ✅ |
 *   | `F:/github`                  | no (above it)               | the `state` in the import ❌ |
 *   | `C:/`                        | no                          | the `state` in the import ❌ |
 *   | `C:/Users/kenyu`             | no                          | the `state` in the import ❌ |
 *   | `…/Programs/Microsoft VS Code` | no                        | the `state` in the import ❌ |
 *
 * The extension host's CWD is the last kind of directory, so in practice the
 * import never resolves. With an unresolved import the imported symbol degrades
 * to an *unresolved alias*, and that is exactly the reported misbehaviour: a
 * Go to Definition on `@state` answers with the `state` of the import statement
 * instead of `decorators/state.d.ts`.
 *
 * Rewriting the specifier to an absolute path removes the CWD dependency
 * completely. Re-probed against the real tsserver with the hostile CWD `C:/`:
 *
 *     from 'compelem'                       → import state            (broken)
 *     from 'F:/…/node_modules/compelem'     → import state            (no good)
 *     from 'F:/…/node_modules/compelem/dist/index'  → state.d.ts       ✅
 *     from 'F:/…/node_modules/compelem/dist/index.d.ts' → state.d.ts   ✅
 *
 * ## Failure policy
 *
 * Anything that cannot be resolved confidently — bundler-only aliases (`@/x`),
 * `?raw` imports, non-script extensions, missing packages — is left **exactly
 * as written**, so the forwarded request behaves as it did before. Rewriting is
 * an improvement, never a precondition.
 */

import * as fs from "fs";
import * as path from "path";

/** Maps a written specifier to an absolute path, or `undefined` to leave it. */
export type SpecifierResolver = (specifier: string) => string | undefined;

/**
 * Extensions TypeScript can find from an extension-less specifier, in the
 * order it tries them. The resolved value is deliberately returned *without*
 * an extension where possible, so TypeScript keeps owning the "which file
 * exactly" decision (`.ts` before `.d.ts`, `index.*` last, …).
 */
const SCRIPT_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
];

/** `package.json` contents by absolute path (`null` = unreadable). */
const packageJsonCache = new Map<string, Record<string, unknown> | null>();

/** One resolver per source file — the resolution result never changes while
 * the file lives, and `specifier -> path` lookups happen on every keystroke. */
const resolverCache = new Map<string, SpecifierResolver>();

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function readPackageJson(file: string): Record<string, unknown> | null {
  if (packageJsonCache.has(file)) return packageJsonCache.get(file)!;
  let value: Record<string, unknown> | null = null;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    value = null;
  }
  packageJsonCache.set(file, value);
  return value;
}

/**
 * `<base>.ts` / `<base>/index.d.ts` → the extension-less absolute path
 * TypeScript should be asked to resolve, so *it* keeps the "which file
 * exactly" decision (`.ts` before `.d.ts`, `index.*` last, …).
 *
 * A specifier that already ends in a script extension is handed over as it is;
 * anything else (`.css`, `.svg`, `./Foo.ce`, …) is not rewritten at all —
 * TypeScript could not resolve it before either, and rewriting it would only
 * move offsets around for nothing.
 */
function probeModulePath(base: string): string | undefined {
  const lower = base.toLowerCase();
  if (SCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    return isFile(base) ? base : undefined;
  }
  for (const ext of SCRIPT_EXTENSIONS) {
    if (isFile(base + ext)) return base;
  }
  for (const ext of SCRIPT_EXTENSIONS) {
    const index = path.join(base, "index" + ext);
    if (isFile(index)) return path.join(base, "index");
  }
  return undefined;
}

/** Declaration files are handed over extension-less (see `probeModulePath`). */
function stripDeclarationExtension(file: string): string {
  return file.replace(/\.d\.(ts|mts|cts)$/i, "");
}

/**
 * Windows separators must never reach the virtual document: the path is
 * written into a **string literal**, and `…\compelem-demo\node_modules\…`
 * contains a `\n` escape — the specifier would silently become a different
 * string (with a newline in it) and stop resolving. Forward slashes are
 * accepted by TypeScript on every platform we run on, and the paths fed back
 * are matched by `Uri.file()`/`path` again on the way out.
 */
function toPosixPath(file: string): string {
  return file.replace(/\\/g, "/");
}

/**
 * First `types` string reachable from an `exports` value, preferring the
 * `types` key of a condition object (that is the whole point) over its runtime
 * target, and `import` over `require`.
 */
function pickTypes(node: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return undefined;
  const record = node as Record<string, unknown>;
  if (typeof record.types === "string") return record.types;
  for (const key of [
    "import",
    "default",
    "require",
    "node",
    "typescript",
    "development",
    "production",
    "browser",
  ]) {
    const picked = pickTypes(record[key], depth + 1);
    if (picked) return picked;
  }
  return undefined;
}

function splitPackage(specifier: string): { pkg: string; rest: string } {
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) {
    return { pkg: parts.slice(0, 2).join("/"), rest: parts.slice(2).join("/") };
  }
  return { pkg: parts[0], rest: parts.slice(1).join("/") };
}

/** `node_modules/<pkg>` nearest to `fromDir`, walking the way Node does. */
function findPackageDirectory(fromDir: string, pkg: string): string | undefined {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", pkg);
    if (isDirectory(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function resolveBareSpecifier(fromDir: string, specifier: string): string | undefined {
  const { pkg, rest } = splitPackage(specifier);
  if (!pkg) return undefined;
  const pkgDir = findPackageDirectory(fromDir, pkg);
  if (!pkgDir) return undefined;

  if (rest) return probeModulePath(path.join(pkgDir, rest));

  const pj = readPackageJson(path.join(pkgDir, "package.json"));
  if (pj) {
    const exportsField = pj.exports as Record<string, unknown> | undefined;
    const mapped = pickTypes(exportsField?.["."] ?? exportsField);
    if (mapped) {
      const absolute = path.resolve(pkgDir, mapped);
      if (isFile(absolute)) return stripDeclarationExtension(absolute);
      const probed = probeModulePath(
        absolute.replace(/\.(d\.(ts|mts|cts)|tsx?|jsx?|mjs|cjs)$/i, "")
      );
      if (probed) return probed;
    }
    for (const field of ["types", "typings"]) {
      const value = pj[field];
      if (typeof value !== "string") continue;
      const absolute = path.resolve(pkgDir, value);
      if (isFile(absolute)) return stripDeclarationExtension(absolute);
      const probed = probeModulePath(
        absolute.replace(/\.(d\.(ts|mts|cts)|tsx?|jsx?|mjs|cjs)$/i, "")
      );
      if (probed) return probed;
    }
    if (typeof pj.main === "string") {
      const main = path.resolve(pkgDir, pj.main);
      const probed = probeModulePath(main.replace(/\.(jsx?|mjs|cjs)$/i, ""));
      if (probed) return probed;
    }
  }
  return probeModulePath(path.join(pkgDir, "index"));
}

function resolveSpecifier(fromDir: string, specifier: string): string | undefined {
  const spec = specifier.trim();
  if (!spec) return undefined;
  // `foo.css?raw`, `foo.svg#icon` — bundler syntax, not a TypeScript module.
  if (/[?#]/.test(spec)) return undefined;
  // `node:fs`, `data:…` — never a file on disk.
  if (/^[a-z]+:/i.test(spec)) return undefined;

  if (spec.startsWith(".")) return probeModulePath(path.resolve(fromDir, spec));
  if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) {
    return probeModulePath(spec);
  }
  return resolveBareSpecifier(fromDir, spec);
}

/**
 * A resolver for specifiers written in `sourcePath` (an absolute `.ce` path).
 *
 * Bundler-only aliases (`@/components/x`, `~/x`) are intentionally *not*
 * guessed at: they need the project's own `tsconfig`/bundler config, and a
 * wrong absolute path would be worse than leaving the specifier alone.
 */
export function createSpecifierResolver(sourcePath: string): SpecifierResolver {
  // Documents without a file path (untitled buffers, test doubles) get the
  // identity resolver rather than an exception.
  if (typeof sourcePath !== "string" || !sourcePath) return () => undefined;

  const cached = resolverCache.get(sourcePath);
  if (cached) return cached;

  const fromDir = path.dirname(sourcePath);
  const results = new Map<string, string | undefined>();
  const resolver: SpecifierResolver = (specifier) => {
    if (results.has(specifier)) return results.get(specifier);
    let resolved: string | undefined;
    try {
      const absolute = resolveSpecifier(fromDir, specifier);
      resolved = absolute ? toPosixPath(absolute) : undefined;
    } catch {
      resolved = undefined;
    }
    results.set(specifier, resolved);
    return resolved;
  };

  resolverCache.set(sourcePath, resolver);
  return resolver;
}
