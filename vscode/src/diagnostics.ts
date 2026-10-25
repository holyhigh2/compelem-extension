import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { getConfig, isComponentTag } from "./config";
import { checkDecorators, scanCode } from "./decoratorChecks";
import {
  createCeTypeChecker,
  readAmbientRoots,
  readCompilerOptions,
  type CeDiagnostic,
  type CeTypeChecker,
} from "./ceTypeCheck";
import { createSpecifierResolver } from "./moduleResolver";
import { ceScriptShapeDiagnostics } from "./scriptShape";
import { loadTypeScript } from "./tsLibrary";
import {
  findInterpolations,
  findTemplateRanges,
  tokenizeTags,
} from "./htmlParser";
import { docRangeAt, escapeRegExp, TS_LANGUAGES } from "./utils";

let collection: vscode.DiagnosticCollection;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Tag-type directives: must be standalone directive attributes on tags. */
const TAG_DIRECTIVES = new Set(["show", "bind", "classes", "styles", "model", "html"]);
/** Text-type directives: must appear inside tag body, not as attributes. */
const TEXT_DIRECTIVES = new Set(["forEach", "when", "ifTrue", "ifElse", "slot", "html"]);
/** MutationObserver type modifiers required by `@mutate` (E-MUTATE-MODIFIER). */
const MUTATE_TYPE_MODS = new Set(["attr", "child", "char", "tree"]);

export function initDiagnostics(context: vscode.ExtensionContext): void {
  collection = vscode.languages.createDiagnosticCollection("compelem");
  context.subscriptions.push(collection);
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === "file") clearCeChecker(doc.uri.fsPath);
    })
  );
}

export function scheduleDiagnostics(doc: vscode.TextDocument): void {
  if (!collection) return;
  const cfg = getConfig();
  if (!cfg.diagnostics.enabled) {
    collection.delete(doc.uri);
    return;
  }
  const key = doc.uri.toString();
  const t = timers.get(key);
  if (t) clearTimeout(t);
  timers.set(key, setTimeout(() => runDiagnostics(doc), 300));
}

function push(
  diags: vscode.Diagnostic[],
  severity: vscode.DiagnosticSeverity | null,
  range: vscode.Range,
  message: string
): void {
  if (severity === null) return;
  diags.push(new vscode.Diagnostic(range, message, severity));
}

/** `local name → module specifier` for every value imported by this file. */
function importedFrom(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /import\s+([\s\S]*?)\s+from\s*["']([^"']+)["']/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const spec = m[2];
    const clause = m[1].replace(/^type\s+/, "");
    // `{ a, b as c }` / `* as ns` / default import — all become bare names.
    for (const raw of clause.replace(/[{}]/g, ",").split(",")) {
      const t = raw.trim();
      if (!t) continue;
      const name = (t.split(/\s+as\s+/).pop() ?? t).trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.set(name, spec);
    }
  }
  return out;
}

const sourceCache = new Map<string, { mtimeMs: number; text: string }>();

/** `createSpecifierResolver` hands back extension-less paths — probe them. */
function probeSourceFile(base: string): string | undefined {
  const isFile = (p: string) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (isFile(base)) return base;
  for (const ext of [".ts", ".tsx", ".d.ts", ".js", ".mjs", ".cjs"]) {
    if (isFile(base + ext)) return base + ext;
  }
  for (const ext of [".ts", ".tsx", ".js"]) {
    const index = path.join(base, "index" + ext);
    if (isFile(index)) return index;
  }
  return undefined;
}

/** Read a source file, cached by mtime so repeated diagnostics stay cheap. */
function readSourceFile(file: string): string | undefined {
  try {
    const st = fs.statSync(file);
    const hit = sourceCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.text;
    const text = fs.readFileSync(file, "utf8");
    sourceCache.set(file, { mtimeMs: st.mtimeMs, text });
    return text;
  } catch {
    return undefined;
  }
}

type RefLookup = "yes" | "no" | "unknown";

/** `member = createRef(...)` — the shape a ref target must have. */
function isCreateRefMember(text: string, member: string): boolean {
  return new RegExp("\\b" + escapeRegExp(member) + "\\s*=\\s*createRef").test(
    text
  );
}

/**
 * Walk the base-class chain looking for a `member = createRef(...)` field.
 *
 * A ref may target a field declared by a base class in another file
 * (`BoardBar extends BarActions`, where `fieldPane` lives in
 * `base/BarActions.ts`), so a same-file lookup alone is inconclusive.
 *
 *  - "yes"     — some base class declares it → not a problem;
 *  - "no"      — every base is known and none declares it → worth a hint;
 *  - "unknown" — a base came from an unresolvable specifier (bundler alias,
 *                dynamic base) → stay silent rather than guess.
 */
function refInBaseClasses(
  text: string,
  resolve: (spec: string) => string | undefined,
  member: string,
  depth = 0
): RefLookup {
  const bases = [
    ...text.matchAll(
      /\bclass\s+[A-Za-z_$][\w$]*(?:\s*<[^<>]*>)?\s+extends\s+([A-Za-z_$][\w$]*)/g
    ),
  ].map((m) => m[1]);
  if (!bases.length) return "no";

  const declaredHere = new Set(
    [...text.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1])
  );
  const imports = importedFrom(text);
  let unknown = false;

  for (const base of bases) {
    // Same-file base — its members were already covered by the file scan.
    if (declaredHere.has(base)) continue;
    const spec = imports.get(base);
    if (!spec) {
      unknown = true; // global / dynamically declared base
      continue;
    }
    const target = resolve(spec);
    if (!target) {
      // A bare package (`compelem`, `myfx`) never declares component-level
      // createRef members, but a bundler alias (`@/base/x`) might.
      if (/^[@~]/.test(spec)) unknown = true;
      continue;
    }
    const baseFile = probeSourceFile(target);
    if (!baseFile) {
      unknown = true;
      continue;
    }
    const baseText = readSourceFile(baseFile);
    if (baseText === undefined) {
      unknown = true;
      continue;
    }
    if (isCreateRefMember(baseText, member)) return "yes";
    if (depth < 3) {
      const sub = refInBaseClasses(baseText, resolve, member, depth + 1);
      if (sub === "yes") return "yes";
      if (sub === "unknown") unknown = true;
    }
  }
  return unknown ? "unknown" : "no";
}

/**
 * Whether a class member is a function reference: a method (`onClick(...)`),
 * an arrow-function field (`onClick = (...) => ...` / `onClick = fn => ...`)
 * or a `function` field (`onClick = function ...`).
 */
function isFunctionMember(text: string, member: string): boolean {
  const re = new RegExp(
    "\\b" +
    escapeRegExp(member) +
    "\\s*(?:\\(|=\\s*(?:\\([^)]*\\)|\\w+)\\s*=>|=\\s*(?:async\\s+)?function\\b)"
  );
  return re.test(text);
}

/**
 * Status of an event-handler reference `this.<member>`:
 *  - "ok" — the member exists and is a function;
 *  - "missing" — no such member declaration;
 *  - "not-function" — a member exists but is not a function.
 */
function handlerStatus(text: string, member: string): string {
  if (isFunctionMember(text, member)) return "ok";
  const id = escapeRegExp(member);
  // A field declaration: `name = ...`, `name: Type = ...` (typed fields),
  // `name: Type;` (type-only) or a `@prop`-decorated field.
  const fieldRe = new RegExp(
    "\\b" + id + "\\s*(?::\\s*[\\w$<>.\\[\\]|&]+\\s*)?="
  );
  const typedRe = new RegExp(
    "\\b" + id + "\\s*:\\s*[\\w$<>.\\[\\]|&]+\\s*(?:;|$)"
  );
  const propRe = new RegExp("@prop\\b[\\s\\S]{0,80}?\\b" + id + "\\b");
  if (fieldRe.test(text) || typedRe.test(text) || propRe.test(text)) {
    return "not-function";
  }
  // If the file has a class that extends another class, the member might be
  // inherited from the parent — don't report it as missing.
  if (/\bclass\s+\w+(?:\s*<[^{}]*?>)?\s+extends\s+\w+/.test(text)) {
    return "ok";
  }
  return "missing";
}

// ---------------------------------------------------------------------------
// .ce type checking
// ---------------------------------------------------------------------------

/**
 * One language service per workspace root. They are cached because building a
 * `ts.Program` is the expensive part: with a warm service a keystroke only
 * re-checks the one file that changed.
 */
const checkers = new Map<string, CeTypeChecker>();

/**
 * Cache key for the checker that should serve `doc`. It carries the workspace
 * root so two projects never share a program, and nothing about individual
 * files — the same service handles every `.ce` in the folder.
 */
function checkersKeyOf(doc: vscode.TextDocument): string | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  return folder ? folder.uri.fsPath : "/no-workspace";
}

/**
 * The checker for `doc`, creating it on first use.
 *
 * Returns `undefined` when no TypeScript is available — the extension ships
 * without one and falls back to the copy inside VS Code, which some builds
 * (web / remote environments) do not have. In that case this feature is simply
 * skipped; every other diagnostic keeps working.
 */
function checkerFor(doc: vscode.TextDocument): CeTypeChecker | undefined {
  const ts = loadTypeScript();
  if (!ts) return undefined;
  const key = checkersKeyOf(doc) ?? "/no-workspace";
  let checker = checkers.get(key);
  if (!checker) {
    const rootPath =
      vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ??
      "/no-workspace";
    checker = createCeTypeChecker(ts, {
      rootDir: rootPath,
      options: readCompilerOptions(ts, rootPath),
      resolve: createSpecifierResolver(doc.uri.fsPath),
      // Ambient declarations (`declare module '*.scss?tmpl'`, …) live in the
      // project's own `.d.ts` files and only join a program as *root* files —
      // see `readAmbientRoots`.
      extraRoots: readAmbientRoots(ts, rootPath),
    });
    checkers.set(key, checker);
  }
  return checker;
}

/** Drop one document from every cached program (closing an editor). */
export function clearCeChecker(fileName: string): void {
  for (const checker of checkers.values()) checker.remove(fileName);
}

/**
 * `<script>`-level diagnostics for a `.ce` document.
 *
 * Never throws — a failing diagnostics pass would silently disable decoration
 * and diagnostics for every other provider in this file.
 */
function ceTypeDiagnostics(
  doc: vscode.TextDocument,
  text: string
): vscode.Diagnostic[] {
  const checker = checkerFor(doc);
  if (!checker) return [];
  const fileName = doc.uri.fsPath;
  try {
    checker.upsert(fileName, text);
    const raw: CeDiagnostic[] = checker.diagnosticsFor(fileName);
    const found = selectCeDiagnostics(raw);
    const out: vscode.Diagnostic[] = [];
    for (const d of found) {
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(doc.positionAt(d.start), doc.positionAt(d.end)),
        d.message,
        severityFromCategory(d.category)
      );
      diagnostic.source = "ts";
      diagnostic.code = d.code;
      out.push(diagnostic);
    }
    return out;
  } catch (err) {
    lastCeTypeCheckError = `${(err as Error)?.message ?? err}`;
    return [];
  }
}

/** Last failure inside {@link ceTypeDiagnostics}, surfaced for probes. */
let lastCeTypeCheckError: string | undefined;

/** Read and clear the recorded failure. */
export function takeCeTypeCheckError(): string | undefined {
  const value = lastCeTypeCheckError;
  lastCeTypeCheckError = undefined;
  return value;
}

/** `ts.DiagnosticCategory` → VS Code severity. */
function severityFromCategory(category: number): vscode.DiagnosticSeverity {
  switch (category) {
    case 1:
      return vscode.DiagnosticSeverity.Error;
    case 2:
      return vscode.DiagnosticSeverity.Information;
    case 3:
      return vscode.DiagnosticSeverity.Hint;
    default:
      return vscode.DiagnosticSeverity.Warning;
  }
}

/**
 * Trim the language service's answer down to what is worth showing: de-duplicate
 * (syntactic and semantic passes overlap) and cap the list, because one broken
 * brace can otherwise produce thousands of cascading errors.
 */
function selectCeDiagnostics(raw: readonly CeDiagnostic[]): CeDiagnostic[] {
  const seen = new Set<string>();
  const out: CeDiagnostic[] = [];
  for (const d of raw) {
    const key = `${d.code}@${d.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
    if (out.length >= 100) break;
  }
  return out;
}

/** Run the diagnostics for a document (exported for testing). */
export function runDiagnostics(doc: vscode.TextDocument): void {
  const cfg = getConfig();
  if (!cfg.diagnostics.enabled) {
    collection.delete(doc.uri);
    return;
  }
  const text = doc.getText();
  const diags: vscode.Diagnostic[] = [];
  const sevError = cfg.diagnostics.severity.error;
  const sevWarn = cfg.diagnostics.severity.warning;

  const isCeFile = doc.uri.path.endsWith(".ce");
  // Shared by every ref check below: resolves import specifiers written in
  // this document to absolute paths (relative + node_modules; aliases stay
  // unresolved on purpose — see moduleResolver).
  const resolveSpec = createSpecifierResolver(doc.uri.fsPath);
  for (const range of findTemplateRanges(text, isCeFile)) {
    const tags = tokenizeTags(text, range);
    for (const tag of tags) {
      if (tag.kind !== "open") continue;
      const isComponent = isComponentTag(cfg, tag.name);

      for (const a of tag.attrs) {
        // D1: ref must be an interpolation of a createRef member.
        if (a.key === "ref" && cfg.diagnostics.rules.ref) {
          const m = /^\$\{\s*this\s*\.\s*([\w$]+)\s*\}$/.exec(a.value);
          const range = docRangeAt(doc, a.start, Math.max(0, a.end - a.start));
          if (!m) {
            push(
              diags,
              sevError,
              range,
              "ref must be an interpolation of a createRef member, e.g. ref=\"${this.xxRef}\""
            );
          } else {
            const ident = m[1];
            const re = new RegExp(
              "\\b" + escapeRegExp(ident) + "\\s*=\\s*createRef"
            );
            if (!re.test(text) && refInBaseClasses(text, resolveSpec, ident) === "no") {
              push(
                diags,
                sevWarn,
                range,
                `ref target '${ident}' was not detected as a createRef(...) member in this file`
              );
            }
          }
        }

        // D2: .xx attribute only on an l-xx / PascalCase component, or on
        // <slot> (slots may carry .prop bindings like components).
        if (
          a.prefix === "." &&
          cfg.diagnostics.rules.dotAttrs &&
          !isComponent &&
          tag.name.toLowerCase() !== "slot"
        ) {
          push(
            diags,
            sevError,
            docRangeAt(doc, a.start, a.keyStart - a.start + a.key.length),
            `"${a.prefix}${a.key}" directive attribute is only allowed on a component (l-xx / dashed name like ce-xx / PascalCase)`
          );
        }

        // E-MUTATE-MODIFIER: @mutate must carry attr/child/char/tree.
        if (
          a.prefix === "@" &&
          cfg.diagnostics.rules.mutateModifier &&
          a.key.startsWith("mutate")
        ) {
          const mods = a.key.split(".").slice(1);
          if (!mods.some((m) => MUTATE_TYPE_MODS.has(m))) {
            push(
              diags,
              sevError,
              docRangeAt(doc, a.start, a.keyEnd - a.start),
              `E-MUTATE-MODIFIER: "${a.full}" is missing a mutation type modifier — use @mutate.attr / .child / .char / .tree (bare @mutate cannot be observed at runtime)`
            );
          }
        }

        // D6: @event handler values must be function references
        // (`@click="${this.onClick}"`) — the referenced member must exist and
        // be a method / arrow-function / function field.
        if (
          a.prefix === "@" &&
          cfg.diagnostics.rules.eventHandler
        ) {
          const m = /^\$\{\s*this\.\s*([\w$]+)\s*\}$/.exec(a.value);
          if (m) {
            const member = m[1];
            const status = handlerStatus(text, member);
            if (status !== "ok") {
              const range = docRangeAt(doc, a.start, Math.max(0, a.end - a.start));
              push(
                diags,
                sevError,
                range,
                status === "missing"
                  ? `Event handler "this.${member}" was not found in this file`
                  : `Event handler "this.${member}" must be a function reference`
              );
            }
          }
        }
      }

      // D4: duplicate directive on the same element.
      // Each directive type (show, bind, classes, etc.) may only appear
      // once per HTML element.
      if (cfg.diagnostics.rules.duplicateDirective) {
        const directiveSet = new Set(cfg.directives.functions);
        const seen = new Map<string, number>(); // directiveName → first offset
        for (const expr of tag.directiveExprs) {
          // Extract the expression text (without ${ and }).
          const inner = text.slice(expr.start + 2, expr.end - 1);
          const m = /^\s*([\w$]+)\s*\(/.exec(inner);
          if (!m) continue;
          const fnName = m[1];
          if (!directiveSet.has(fnName)) continue;

          if (seen.has(fnName)) {
            push(
              diags,
              sevError,
              docRangeAt(doc, expr.start, expr.end - expr.start),
              `Duplicate directive "${fnName}" — each directive may only appear once per element`
            );
          } else {
            seen.set(fnName, expr.start);
          }
        }
      }

      // D7: tag-type directives in quoted attribute values
      if (cfg.diagnostics.rules.tagDirectivePlacement) {
        for (const a of tag.attrs) {
          if (!a.hasValue) continue;
          const val = a.value;
          for (const fn of TAG_DIRECTIVES) {
            const re = new RegExp("\\b" + fn + "\\s*\\(");
            if (re.test(val)) {
              push(
                diags,
                sevError,
                docRangeAt(doc, a.start, Math.max(0, a.end - a.start)),
                `"${fn}()" is a tag-type directive and must be a standalone attribute, not inside a quoted attribute value. Use \`\${${fn}(...)}\` on the tag instead.`
              );
            }
          }
        }
      }

      // D8: text-type directives as standalone directive attributes
      if (cfg.diagnostics.rules.textDirectivePlacement) {
        for (const expr of tag.directiveExprs) {
          const inner = text.slice(expr.start + 2, expr.end - 1);
          const m = /^\s*([\w$]+)\s*\(/.exec(inner);
          if (!m) continue;
          // `html()` is allowed in both TAG and TEXT/SLOT positions, so a
          // standalone `${html(...)}` attribute is valid.
          if (TEXT_DIRECTIVES.has(m[1]) && m[1] !== "html") {
            push(
              diags,
              sevError,
              docRangeAt(doc, expr.start, expr.end - expr.start),
              `"${m[1]}()" is a text-type directive and must appear inside the tag body, not as a standalone attribute.`
            );
          }
        }
        // D8: text-type directives inside quoted attribute values
        for (const a of tag.attrs) {
          if (!a.hasValue) continue;
          const val = a.value;
          for (const fn of TEXT_DIRECTIVES) {
            // `html()` inside a quoted value is already reported by the
            // tag-type rule above; skip it here to avoid a duplicate.
            if (fn === "html") continue;
            const re = new RegExp("\\b" + fn + "\\s*\\(");
            if (re.test(val)) {
              push(
                diags,
                sevError,
                docRangeAt(doc, a.start, Math.max(0, a.end - a.start)),
                `"${fn}()" is a text-type directive and must appear inside the tag body, not inside a quoted attribute value.`
              );
            }
          }
        }
      }
    }

    // D7: tag-type directives in tag body — runs once per template range,
    // NOT per tag, to avoid duplicate errors.
    if (cfg.diagnostics.rules.tagDirectivePlacement) {
      const allExprs = findInterpolations(text, range);
      for (const expr of allExprs) {
        const inTagArea = tags.some(
          (t) => t.kind === "open" && expr.start >= t.start && expr.end <= t.tagEnd
        );
        if (inTagArea) continue;
        const inner = text.slice(expr.start + 2, expr.end - 1);
        const m = /^\s*([\w$]+)\s*\(/.exec(inner);
        if (!m) continue;
        // `html()` is also valid in TEXT/SLOT position — only flag the
        // tag-only directives here.
        if (TAG_DIRECTIVES.has(m[1]) && m[1] !== "html") {
          push(
            diags,
            sevError,
            docRangeAt(doc, expr.start, expr.end - expr.start),
            `"${m[1]}()" is a tag-type directive and must be a standalone attribute on a tag, not in the tag body. Move it to the tag as \`\${${m[1]}(...)}\`.`
          );
        }
      }
    }

    // E-SUPER-IN-TEMPLATE: `super` inside a template interpolation is turned
    // into a literal by the compiler (or is a syntax error in the inlined
    // factory), so it must never appear there.
    if (cfg.diagnostics.rules.superInTemplate) {
      for (const expr of findInterpolations(text, range)) {
        const inner = text.slice(expr.start + 2, expr.end - 1);
        scanCode(inner, (k) => {
          if (!inner.startsWith("super", k)) return;
          if (k > 0 && /[\w$]/.test(inner[k - 1])) return;
          if (/[\w$]/.test(inner[k + 5] ?? "")) return;
          push(
            diags,
            sevError,
            docRangeAt(doc, expr.start + 2 + k, 5),
            "E-SUPER-IN-TEMPLATE: `super` is not supported inside render() templates — keep base classes to props/state/computed/@watch/styles and move the view to a leaf component (or reuse a module-level string with `${html(CONST)}`)."
          );
        });
      }
    }
  }

  // D5+: decorator usage checks (@csscope/@watch/@computed/@emits/@tag
  // placement and this.emit(...) vs @emits(...) declarations).
  diags.push(
    ...checkDecorators(doc, sevError, sevWarn, {
      decoratorUsage: cfg.diagnostics.rules.decoratorUsage,
      emitEvents: cfg.diagnostics.rules.emitEvents,
      stateArg: cfg.diagnostics.rules.stateArg,
      propArg: cfg.diagnostics.rules.propArg,
      propAssignment: cfg.diagnostics.rules.propAssignment,
    })
  );

  // Shape rules for the `<script>` section (E-CE-CLASS-*). Same function the
  // build runs, so the two answers cannot drift.
  if (isCeFile && cfg.diagnostics.rules.scriptShape) {
    diags.push(...ceScriptShapeDiagnostics(doc, text, sevError));
  }

  // Real TypeScript checking of the `<script>` section. Opt-in, because unlike
  // hover / completions VS Code has no `executeDiagnosticProvider` to forward
  // to, so this runs a private language service — a real program per change.
  if (isCeFile && cfg.diagnostics.rules.ceTypeCheck) {
    diags.push(...ceTypeDiagnostics(doc, text));
  }

  collection.set(doc.uri, diags);
}

/** Re-validate every open TS document (used after a settings change). */
export function revalidateOpenDocuments(): void {
  if (!collection) return;
  for (const doc of vscode.workspace.textDocuments) {
    // `compelem-ce` is included: toggling the `.ce` type check would otherwise
    // leave every already-open component showing the previous answer.
    if (TS_LANGUAGES.includes(doc.languageId)) scheduleDiagnostics(doc);
  }
}
