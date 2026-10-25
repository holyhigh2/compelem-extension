/**
 * Real TypeScript checking for the `<script>` section of a `.ce` SFC.
 *
 * ## Why this exists
 *
 * VS Code can forward *requests* to the built-in TypeScript extension —
 * `vscode.executeHoverProvider`, `executeCompletionItemProvider`,
 * `executeDefinitionProvider` — and that is exactly how `embedded.ts` gives
 * `.ce` files real IntelliSense. There is **no** `executeDiagnosticProvider`
 * counterpart, so diagnostics cannot be borrowed. A private language service is
 * the only way to get a TS2322 in a `.ce` file.
 *
 * ## Why the virtual file looks like a real path
 *
 * The `<script>` body is re-hosted as `<abs path of the .ce>.ce.ts`. That name
 * does three jobs at once:
 *
 *  - it ends in `.ts`, so TypeScript picks the TS `ScriptKind`;
 *  - it sits *inside the project directory*, so `import … from 'compelem'`
 *    resolves through ordinary node resolution instead of through the CWD —
 *    the trap that made the previous `^/compelem-embedded/…` name work only
 *    when the extension host happened to start inside the project;
 *  - `import './Other.ce'` resolves too: TypeScript appends `.ts`, lands on
 *    `<Other.ce>.ts`, and finds the *other* virtual document — provided it has
 *    been registered as well.
 *
 * ## Why the ts module is a parameter
 *
 * `ceSource.ts` set the precedent: the analysis lives in a module that imports
 * nothing from `vscode` so `scripts/probe-*.mjs` can assert it from plain Node.
 * `typescript` is injected for the same reason — the extension does not bundle
 * it at runtime (it borrows VS Code's copy), but the probe has one locally.
 */

import * as path from "path";
import type * as TS from "typescript";
import {
  buildScriptVirtual,
  mapFromVirtual,
  type Anchor,
  type SpecResolver,
} from "./ceSource";

/** A TypeScript module instance (either the local one or VS Code's copy). */
export type TypeScriptApi = typeof TS;

/** One diagnostic, already translated into `.ce` source offsets. */
export interface CeDiagnostic {
  code: number;
  message: string;
  /** `ts.DiagnosticCategory` value: 0 Warning, 1 Error, 2 Suggestion, 3 Message. */
  category: number;
  /** Start offset in the `.ce` document. */
  start: number;
  /** End offset in the `.ce` document (always `>= start`). */
  end: number;
}

export interface CeTypeCheckerConfig {
  /** Directory used for relative module resolution (workspace folder is a good choice). */
  rootDir: string;
  /** Compiler options — normally `readCompilerOptions(ts, dir)`. */
  options: TS.CompilerOptions;
  /** Rewrites bare module specifiers to absolute paths (see `moduleResolver.ts`). */
  resolve?: SpecResolver;
  /**
   * Declaration files to load as *root* files — normally
   * `readAmbientRoots(ts, dir)`.
   *
   * Without them the program has exactly one root (the virtual `<script>`) and
   * therefore no ambient module declarations at all: `declare module
   * '*.scss?tmpl'` in `vite-env.d.ts` is invisible, and every bundler-only
   * import in a `.ce` reports a bogus TS2307. Root files are the only way a
   * `.d.ts` participates without being imported by something.
   */
  extraRoots?: readonly string[];
}

export interface CeTypeChecker {
  /** Register (or refresh) the `<script>` view of one `.ce` file. */
  upsert(sourcePath: string, text: string): void;
  /** Forget one file. */
  remove(sourcePath: string): void;
  /** Diagnostics for one file, mapped back onto the `.ce` source. */
  diagnosticsFor(sourcePath: string): CeDiagnostic[];
  dispose(): void;
}

const norm = (p: string): string => p.replace(/\\/g, "/");

/**
 * The virtual TypeScript file name for a `.ce` source file.
 *
 * Normalised to forward slashes on purpose. `doc.uri.fsPath` is
 * `c:\…\X.ce` on win32, while every key this module stores is looked up
 * through {@link norm} — keeping the backslashes here meant the language
 * service host could never find the snapshot it had just been given
 * (`Could not find source file: 'c:\…\X.ce.ce.ts'`, swallowed by
 * `ceTypeDiagnostics`' try/catch), so *every* `<script>` diagnostic silently
 * disappeared on Windows.
 */
export function virtualPathOf(sourcePath: string): string {
  return `${norm(sourcePath)}.ce.ts`;
}

/**
 * Parsed contents of the closest `tsconfig.json` above `dir`, or `undefined`
 * when there is none (or it cannot be parsed).
 */
function parseProjectConfig(
  ts: TypeScriptApi,
  dir: string
): { options: TS.CompilerOptions; fileNames: string[] } | undefined {
  const found = ts.findConfigFile(dir, ts.sys.fileExists, "tsconfig.json");
  if (!found) return undefined;
  const read = ts.readConfigFile(found, ts.sys.readFile);
  if (read.error) return undefined;
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    // `ts.getDirectoryPath` is no longer in TS 5.9's public typings —
    // `path.dirname` is the exact same thing for an absolute config path.
    path.dirname(found)
  );
  return { options: parsed.options, fileNames: parsed.fileNames };
}

/**
 * Compiler options of the closest `tsconfig.json` above `dir`, or a default set
 * when the workspace has none.
 */
export function readCompilerOptions(
  ts: TypeScriptApi,
  dir: string
): TS.CompilerOptions {
  const parsed = parseProjectConfig(ts, dir);
  if (parsed) {
    return { ...parsed.options, noEmit: true, allowNonTsExtensions: true };
  }
  return {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    experimentalDecorators: true,
    useDefineForClassFields: false,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    allowNonTsExtensions: true,
  };
}

/**
 * The project's own *ambient* declaration files (`tsconfig` `include` ∩
 * `*.d.ts`, minus `node_modules`), to be registered as root files of the
 * private program.
 *
 * This is what makes ambient declarations reachable. `.ce` scripts routinely
 * import bundler-only modules — `import s from './style.scss?tmpl'`,
 * `import raw from './x.txt?raw'` — which TypeScript cannot resolve on its own;
 * the project declares them in a hand-written `vite-env.d.ts` / `env.d.ts`, and
 * a `.d.ts` only joins a program when something imports it **or** when it is a
 * root file. The virtual `<script>` imports nothing of the sort, so without
 * this list the declarations are silently absent and every such import reports
 * `TS2307`.
 *
 * ## Why declaration files that shadow a real source are excluded
 *
 * `<dir>/Foo.d.ts` next to `<dir>/Foo.ce` is the *generated* declaration of
 * that component (`scripts/gen-ce-types.mjs`). Registering it as a root hands
 * the program a second identity for the class the virtual `<script>` already
 * declares, and the two carry distinct `#private` brands. The ambient shims we
 * actually want are exactly the `.d.ts` files that shadow nothing.
 *
 * (The twin can still reach the program through a real `.ts` that imports it —
 * `CheckboxGroup.ts` does `import { Checkbox } from './Checkbox'`, which lands
 * on `Checkbox.d.ts`. That residual case is handled by
 * {@link isGeneratedTwinMismatch}.)
 */
export function readAmbientRoots(ts: TypeScriptApi, dir: string): string[] {
  const parsed = parseProjectConfig(ts, dir);
  if (!parsed) return [];
  /** Source extensions whose `.d.ts` twin is a generated declaration, not a shim. */
  const shadowed = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "ce"];
  return parsed.fileNames
    .map(norm)
    .filter(
      (file) =>
        /\.d\.[mc]?ts$/i.test(file) &&
        !file.includes("/node_modules/") &&
        !shadowed.some((ext) =>
          ts.sys.fileExists(`${file.replace(/\.d\.[mc]?ts$/i, "")}.${ext}`)
        )
    );
}

/**
 * `Argument of type 'this' is not assignable to parameter of type 'Foo'` where
 * `Foo` is the generated twin of a `.ce` file next to the one being checked.
 *
 * The generated `Foo.d.ts` is derived from `Foo.ce`, so the *code* cannot be
 * wrong here: the two `Foo` classes are the same class seen twice, once as the
 * virtual `<script>` module and once as the declaration file. TypeScript still
 * rejects the handover because each copy has its own `#private` brand / its own
 * inferred `render()` return, and that surfaces the moment a `.ce` passes
 * `this` to a `.ts` helper typed by the declaration file
 * (`CheckboxGroup.ts`'s `_addChild(checkbox: Checkbox)`).
 *
 * Kept deliberately narrow — only 2345 (argument not assignable), only when the
 * left side is literally `this`, and only when `<dir>/<Type>.ce` exists beside
 * the checked file. A stale generated declaration then also cannot raise alarm,
 * which is right: the `.d.ts` is what would need regenerating.
 */
function isGeneratedTwinMismatch(
  ts: TypeScriptApi,
  diag: TS.Diagnostic,
  sourcePath: string
): boolean {
  if (diag.code !== 2345) return false;
  const message =
    typeof diag.messageText === "string"
      ? diag.messageText
      : diag.messageText.messageText;
  const matched = /Argument of type 'this' is not assignable to parameter of type '([^']+)'/.exec(
    message
  );
  if (!matched) return false;
  const dir = path.dirname(sourcePath);
  return (
    ts.sys.fileExists(path.join(dir, `${matched[1]}.ce`)) &&
    ts.sys.fileExists(path.join(dir, `${matched[1]}.d.ts`))
  );
}

/**
 * `Cannot find module './X.ce'` would be a lie: the file exists, TypeScript just
 * cannot read anything but `.ts`. Cross-component imports therefore never
 * produce a diagnostic here — the imported member simply stops being typed.
 */
function isUnresolvableCeImport(diag: TS.Diagnostic): boolean {
  if (diag.code !== 2307) return false;
  const message =
    typeof diag.messageText === "string"
      ? diag.messageText
      : diag.messageText.messageText;
  const quoted = /'([^']+)'/.exec(message);
  return !!quoted && quoted[1].endsWith(".ce");
}

export function createCeTypeChecker(
  ts: TypeScriptApi,
  config: CeTypeCheckerConfig
): CeTypeChecker {
  interface View {
    content: string;
    anchors: readonly Anchor[];
    version: number;
  }
  const views = new Map<string, View>();
  /**
   * Monotonic version source, shared by every view.
   *
   * Per-view counters are not enough: `remove()` drops the view, so the next
   * `upsert()` of the same file restarts at 1 — and the language service, whose
   * version bookkeeping outlives the removal, sees an unchanged version and
   * keeps serving the *previous* text. The symptom is diagnostics that lag one
   * edit behind (close then reopen a `.ce` and you get the stale ones back).
   */
  let versionSeq = 0;
  const snapshots = new Map<string, TS.IScriptSnapshot>();
  /**
   * Disk-backed snapshots, tagged with the mtime they were read at.
   *
   * They cannot be cached unconditionally like the view snapshots: the extra
   * roots (`vite-env.d.ts` and friends) are files the user edits *while the
   * checker lives*, adding a declaration for a new asset query. With a constant
   * version the language service would never re-read them and the freshly
   * declared module would stay "missing" until the window reloads.
   */
  const diskSnapshots = new Map<
    string,
    { mtime: number; snap: TS.IScriptSnapshot }
  >();

  const modifiedTime = (fileName: string): number | undefined => {
    const time = ts.sys.getModifiedTime?.(fileName);
    return time ? time.getTime() : undefined;
  };

  /** Root files that actually exist right now (a stale `tsconfig` may list none). */
  const extraRoots = (config.extraRoots ?? []).map(norm).filter((file) =>
    ts.sys.fileExists(file)
  );
  const extraRootSet = new Set(extraRoots);

  const host: TS.LanguageServiceHost = {
    getScriptFileNames: () => [...extraRoots, ...views.keys()],
    getScriptVersion: (fileName) => {
      const key = norm(fileName);
      const v = views.get(key);
      if (v) return String(v.version);
      // Only the declaration roots are re-stat'ed: they are the files the user
      // edits under our feet (see `diskSnapshots`). Statting every library file
      // on each keystroke would be pure waste — they keep version "0".
      if (extraRootSet.has(key)) {
        const mtime = modifiedTime(fileName);
        return mtime === undefined ? "0" : `d${mtime}`;
      }
      return "0";
    },
    getScriptSnapshot: (fileName) => {
      const key = norm(fileName);
      const view = views.get(key);
      if (view) {
        const hit = snapshots.get(key);
        if (hit) return hit;
        const snap = ts.ScriptSnapshot.fromString(view.content);
        snapshots.set(key, snap);
        return snap;
      }
      if (extraRootSet.has(key)) {
        const mtime = modifiedTime(fileName);
        if (mtime === undefined) return undefined;
        const cached = diskSnapshots.get(key);
        if (cached && cached.mtime === mtime) return cached.snap;
        const text = ts.sys.readFile(fileName);
        if (text === undefined) return undefined;
        const snap = ts.ScriptSnapshot.fromString(text);
        diskSnapshots.set(key, { mtime, snap });
        return snap;
      }
      // Libraries and imported project sources: read once, keep for the
      // lifetime of the checker (the pre-existing behaviour).
      const hit = snapshots.get(key);
      if (hit) return hit;
      if (!ts.sys.fileExists(fileName)) return undefined;
      const snap = ts.ScriptSnapshot.fromString(ts.sys.readFile(fileName) ?? "");
      snapshots.set(key, snap);
      return snap;
    },
    getCurrentDirectory: () => config.rootDir,
    getCompilationSettings: () => config.options,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (fileName) =>
      views.has(norm(fileName)) || ts.sys.fileExists(fileName),
    readFile: (fileName) => {
      const view = views.get(norm(fileName));
      return view ? view.content : ts.sys.readFile(fileName);
    },
    readDirectory: (path, extensions, exclude, include, depth) =>
      ts.sys.readDirectory(path, extensions, exclude, include, depth),
    directoryExists: (directoryName) => ts.sys.directoryExists(directoryName),
    getDirectories: (directoryName) => ts.sys.getDirectories(directoryName),
  };

  const service = ts.createLanguageService(host, ts.createDocumentRegistry());

  return {
    upsert(sourcePath: string, text: string): void {
      const virtual = buildScriptVirtual(text, config.resolve);
      if (!virtual) {
        views.delete(virtualPathOf(sourcePath));
        snapshots.delete(virtualPathOf(sourcePath));
        return;
      }
      const key = virtualPathOf(sourcePath);
      views.set(key, {
        content: virtual.content,
        anchors: virtual.anchors,
        version: ++versionSeq,
      });
      snapshots.delete(key);
    },
    remove(sourcePath: string): void {
      const key = virtualPathOf(sourcePath);
      views.delete(key);
      snapshots.delete(key);
    },
    diagnosticsFor(sourcePath: string): CeDiagnostic[] {
      const key = virtualPathOf(sourcePath);
      const view = views.get(key);
      if (!view) return [];
      const output: CeDiagnostic[] = [];
      for (const diag of [
        ...service.getSyntacticDiagnostics(key),
        ...service.getSemanticDiagnostics(key),
      ]) {
        // Diagnostics without a position cannot be placed in an editor.
        if (diag.start === undefined || diag.length === undefined) continue;
        // Anything reported in a *different* file belongs to that file, which
        // already has its own diagnostics from the built-in service.
        if (diag.file && norm(diag.file.fileName) !== key) continue;
        if (isUnresolvableCeImport(diag)) continue;
        if (isGeneratedTwinMismatch(ts, diag, sourcePath)) continue;
        const start = mapFromVirtual(view.anchors, diag.start);
        const end = mapFromVirtual(view.anchors, diag.start + diag.length);
        // Same rule as the forwarders: drop rather than misplace.
        if (start === undefined || end === undefined || end < start) continue;
        output.push({
          code: diag.code,
          message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
          category: diag.category,
          start,
          end,
        });
      }
      return output;
    },
    dispose(): void {
      service.dispose();
      views.clear();
      snapshots.clear();
      diskSnapshots.clear();
    },
  };
}
