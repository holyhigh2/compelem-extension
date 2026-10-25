/**
 * Structural rules for the `<script>` section of a `.ce` file.
 *
 * ## The invariant
 *
 * One `.ce` has exactly one `<template>`, so exactly one class can own it. The
 * code generator used to pick the injection target with
 * `script.lastIndexOf('}')` — i.e. "the last closing brace in the file" — which
 * is only the component class when the component happens to be the last thing
 * declared. Everything else failed *silently*:
 *
 *   | <script> shape                        | what happened                        |
 *   |---------------------------------------|--------------------------------------|
 *   | component, then a helper class         | `render()` landed inside the helper; |
 *   |                                        | component got `noView: true`          |
 *   | two component classes                  | only the last one got `render()`      |
 *   | component, then `if` / `function`      | injection landed inside the block →   |
 *   |                                        | esbuild `Expected ";" but found "{"`  |
 *
 * So the shape is not merely "recommended": it is the only one the generator
 * can serve, and every deviation used to be a blank component with a clean
 * console. This module turns that into a build error.
 *
 * ## What is checked
 *
 *  1. `<script>` declares **exactly one** top-level class (only when the file
 *     has a `<template>` — a script-only `.ce` is a plain module).
 *  2. That class is `export`ed, so the `.ce` can be imported as a module.
 *  3. Its `extends` clause resolves to `CompElem` — directly, through an alias
 *     imported from `compelem`, or through a local base class chain.
 *
 * Point 3 is the one nothing else covers: `@tag('x') class X extends
 * HTMLElement {}` compiles fine and produces `__ce_static__`, but the whole
 * reactivity layer is inert at runtime, with no error at all.
 *
 * ## Why a hand-written scanner and not TypeScript's parser
 *
 * `vite-plugin-compelem-sfc` deliberately ships without `@babel/*` (sfc 0.3.0
 * removed the JSX path), and `typescript` is not a runtime dependency either —
 * pulling it in for one check would add megabytes to a Vite plugin. All this
 * needs is "top-level class declarations and their `extends` name", which is a
 * brace count plus keyword recognition.
 */

/** One rule violation, positioned in `<script>`-relative offsets. */
export interface ScriptIssue {
  code:
    | "E-CE-CLASS-COUNT"
    | "E-CE-CLASS-EXPORT"
    | "E-CE-CLASS-BASE"
    | "W-CE-CLASS-BASE-UNRESOLVED";
  /**
   * `error` blocks the build; `warning` is reported and the build continues.
   *
   * Only the `unknown` verdict from {@link checkScriptClasses} produces a
   * warning: the base could not be resolved to *or away from* `CompElem`
   * (alias imports, packages, dynamically built bases). Blocking there used to
   * reject perfectly valid components — `extends AppearanceElem` from a shared
   * base module — which is exactly the shape every real project has.
   */
  severity: "error" | "warning";
  message: string;
  /** 0-based offset into the `<script>` body. */
  offset: number;
}

/** A top-level class declaration found in `<script>`. */
export interface ScriptClass {
  name: string;
  /** 0-based offset of the `class` keyword inside `<script>`. */
  offset: number;
  exported: boolean;
  /** Last segment of the `extends` expression (`extends a.b.C` → `C`), or null. */
  base: string | null;
  /**
   * `extends withGreet(CompElem)` — a mixin call. The base is computed at
   * runtime, so the *call* cannot be followed statically — but its **first
   * argument** usually is the real base, and that identifier can be resolved.
   */
  baseCall?: boolean;
  /**
   * First identifier of every top-level argument of a mixin call:
   * `extends Virtualized(AppearanceElem)` → `["AppearanceElem"]`.
   * Empty for plain `extends X`.
   */
  baseArgs?: string[];
}

const isIdentChar = (c: string | undefined): boolean =>
  c !== undefined && /[A-Za-z0-9_$]/.test(c);

/**
 * Split a call's top-level arguments, returning each argument's raw text.
 *
 * `openAt` points at the `(` in `text`. Nested brackets and string literals
 * are skipped so `Mix(a(b, c), d)` yields `["a(b, c)", " d"]`.
 */
function splitArgs(text: string, openAt: number): string[] {
  if (openAt < 0) return [];

  // Pair the parentheses so the argument list is isolated from whatever
  // follows (`implements ICloseable`, `{`, end of file …).
  let depth = 0;
  let end = -1;
  for (let i = openAt; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return [];

  const inner = text.slice(openAt + 1, end);
  const parts: string[] = [];
  let d = 0;
  let last = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < inner.length && inner[i] !== c) {
        if (inner[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (c === "(" || c === "[" || c === "{") d++;
    else if (c === ")" || c === "]" || c === "}") d--;
    else if (c === "," && d === 0) {
      parts.push(inner.slice(last, i));
      last = i + 1;
    }
  }
  parts.push(inner.slice(last));
  return parts;
}

/** Guard against pathological `A(A(A(…)))` nesting. */
const MAX_ARG_DEPTH = 32;

/**
 * The class name a mixin argument ultimately stands for.
 *
 * A mixin stack nests calls, so the real base is at the *bottom* of the
 * argument chain, not at its top:
 *
 * ```
 * extends TableExtensionFillColor(TableExtensionFx(…(Virtualized(AppearanceElem))…))
 *                                                                  ^^^^^^^^^^^^^^ this
 * ```
 *
 * Each level is followed through its **first** argument, which is the
 * convention every compelem mixin factory uses (`(spuerClass) => class …`).
 * `CompElem<HTMLElement>` yields `CompElem` (the generic stops the scan).
 * Returns `""` when the chain ends in a bare call with no argument — the base
 * really is unknowable there.
 */
function innerBaseName(arg: string, depth = 0): string {
  if (depth > MAX_ARG_DEPTH) return "";
  const s = arg.trim();
  if (!s) return "";

  const ident = /^([A-Za-z_$][\w$]*)/.exec(s);
  if (!ident) return "";
  const name = ident[1];
  const rest = s.slice(ident[0].length).trimStart();
  if (!rest.startsWith("(")) return name;

  const args = splitArgs(s, s.indexOf("("));
  return args.length ? innerBaseName(args[0], depth + 1) : "";
}

/**
 * First argument of every top-level parameter, resolved to its base name.
 *
 * `extends Virtualized(AppearanceElem)` → `["AppearanceElem"]`;
 * `extends A(B(C(D)))` → `["D"]`; `extends Mix()` → `[]`.
 */
function parseBaseArgs(callAt: string): string[] {
  const openAt = callAt.indexOf("(");
  if (openAt < 0) return [];
  return splitArgs(callAt, openAt)
    .map((a) => innerBaseName(a))
    .filter(Boolean);
}

/** Keywords after which a `/` starts a regex literal, not a division. */
const REGEX_PRECEDING_WORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
  "throw", "case", "do", "else", "yield", "await",
]);

/**
 * Is the `/` at `at` the start of a regex literal?
 *
 * Needed because a regex can legally contain quotes and braces —
 * `s.replace(/[&<>"]/g, …)` inside a `.ce` used to desynchronise the scanner:
 * the `"` was read as the start of a string, which swallowed the rest of the
 * file and hid the component class. Heuristic is the standard one: look at the
 * previous significant character (or keyword) and decide between
 * "expression position" (regex) and "after a value" (division).
 */
function isRegexStart(text: string, at: number): boolean {
  let j = at - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  if (j < 0) return true;
  const ch = text[j];
  if (/[A-Za-z0-9_$)\]]/.test(ch)) {
    // After an identifier / `)` / `]` it is division … unless that identifier
    // is a keyword that expects an expression next.
    if (!isIdentChar(ch)) return false;
    let k = j;
    while (k >= 0 && isIdentChar(text[k])) k--;
    return REGEX_PRECEDING_WORDS.has(text.slice(k + 1, j + 1));
  }
  return "([{,;:=!&|?+-*%<>~^".includes(ch);
}

/**
 * Collect top-level class declarations.
 *
 * "Top-level" means brace depth 0, so `if (x) { class Y {} }` is not counted —
 * a local class inside a block is a different thing and must not trip the
 * single-component rule. Strings, comments, template literals (with `${…}`
 * nesting) are skipped so `class` in a message or a regex-free string can't be
 * mistaken for a declaration.
 */
export function scanTopLevelClasses(script: string): ScriptClass[] {
  const out: ScriptClass[] = [];
  /** [start, end) ranges that are string / comment / template text. */
  const masked: Array<[number, number]> = [];
  const n = script.length;
  let depth = 0;
  let i = 0;

  while (i < n) {
    const c = script[i];
    const c2 = script[i + 1];

    // --- comments -----------------------------------------------------------
    if (c === "/" && c2 === "/") {
      const s = i;
      const nl = script.indexOf("\n", i);
      i = nl < 0 ? n : nl;
      masked.push([s, i]);
      continue;
    }
    if (c === "/" && c2 === "*") {
      const s = i;
      const close = script.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
      masked.push([s, i]);
      continue;
    }

    // --- regex literals -----------------------------------------------------
    // Must come before the generic `/` handling: a regex such as /[&<>"]/ carries
    // quotes and braces that would otherwise derail the scanner.
    if (c === "/" && c2 !== "/" && c2 !== "*" && isRegexStart(script, i)) {
      const s = i;
      i++;
      let inClass = false;
      while (i < n) {
        const ch = script[i];
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) {
          i++;
          break;
        } else if (ch === "\n") {
          // Not a regex after all — bail out rather than eat the file.
          break;
        }
        i++;
      }
      while (i < n && /[a-z]/.test(script[i])) i++; // flags
      masked.push([s, Math.min(i, n)]);
      continue;
    }

    // --- strings ------------------------------------------------------------
    if (c === '"' || c === "'") {
      const s = i;
      i++;
      while (i < n && script[i] !== c) {
        if (script[i] === "\\") i++;
        i++;
      }
      i = Math.min(i + 1, n);
      masked.push([s, i]);
      continue;
    }

    // --- template literals --------------------------------------------------
    // `${ … }` may contain braces and nested templates; a naive skip would
    // leave `depth` wrong for the rest of the file.
    if (c === "`") {
      const s = i;
      i++;
      while (i < n && script[i] !== "`") {
        if (script[i] === "\\") {
          i += 2;
          continue;
        }
        if (script[i] === "$" && script[i + 1] === "{") {
          i += 2;
          let d = 1;
          while (i < n && d > 0) {
            const ch = script[i];
            if (ch === "`") {
              // Nested template: skip it whole (including its own ${}).
              i++;
              while (i < n && script[i] !== "`") {
                if (script[i] === "\\") i++;
                i++;
              }
              i++;
              continue;
            }
            if (ch === "{") d++;
            else if (ch === "}") d--;
            i++;
          }
          continue;
        }
        i++;
      }
      i = Math.min(i + 1, n);
      masked.push([s, i]);
      continue;
    }

    // --- brace depth --------------------------------------------------------
    if (c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }

    // --- `class` at depth 0 -------------------------------------------------
    if (
      depth === 0 &&
      script.startsWith("class", i) &&
      !isIdentChar(script[i - 1]) &&
      !isIdentChar(script[i + 5])
    ) {
      // Only a *named* declaration counts; `x = class {}` / `new class {}` are
      // expressions and have no name to match.
      const after = script.slice(i + 5);
      const nameMatch = /^\s+([A-Za-z_$][\w$]*)/.exec(after);
      // `class extends Base {}` — an anonymous class expression. Without this
      // guard the `extends` keyword itself was taken as the class name, so a
      // phantom class called `extends` appeared and tripped
      // E-CE-CLASS-COUNT on the very common
      // `export const Mix = (Base) => class extends Base {}` mixin shorthand.
      if (nameMatch && nameMatch[1] !== "extends") {
        const rest = after.slice(nameMatch[0].length);
        const baseMatch = /^\s*extends\s+([A-Za-z_$][\w$.[\]]*)/.exec(rest);
        // `extends withGreet(CompElem)` — a call, not a plain identifier.
        const callAt = baseMatch ? rest.slice(baseMatch[0].length) : "";
        const baseCall = !!baseMatch && /^\s*\(/.test(callAt);
        out.push({
          name: nameMatch[1],
          offset: i,
          exported: isExportedBefore(script, i, masked),
          base: baseMatch ? baseMatch[1].split(".").pop()! : null,
          baseCall,
          baseArgs: baseCall ? parseBaseArgs(callAt) : [],
        });
        i += 5 + nameMatch[0].length;
        continue;
      }
    }

    i++;
  }

  return out;
}

/**
 * `true` when the declaration starting at `at` is preceded by `export`
 * (optionally `export default`), ignoring decorators.
 *
 * Decorators sit between `export` and `class` when written
 * `export @tag('x') class X`; compelem's own style is
 * `@tag('x')` + newline + `export class X`, so the check looks at the last
 * significant token before the class keyword rather than at the line start.
 */
function isExportedBefore(
  script: string,
  at: number,
  masked: ReadonlyArray<[number, number]>
): boolean {
  // A window big enough for a few decorator calls, small enough not to reach
  // into a previous statement.
  const from = Math.max(0, at - 400);
  let head = script.slice(from, at);
  for (const [s, e] of masked) {
    if (e <= from || s >= at) continue;
    const a = Math.max(s, from) - from;
    const b = Math.min(e, at) - from;
    head = head.slice(0, a) + " ".repeat(b - a) + head.slice(b);
  }
  // Decorator calls may follow `export`; drop them so the tail is just the
  // modifier list. `@name(...)` / `@name` at the very end are what we expect.
  head = head.replace(/@[\w$.]+(\s*\([^()]*\))?/g, " ");
  return /(?:^|[;}\n]|\b)(\s*)export\s+(default\s+)?$/.test(head);
}

/**
 * Local names bound to `compelem`'s exports, so `import { CompElem as Base }`
 * is understood as a `CompElem` subclass.
 */
export function compelemBindings(script: string): Set<string> {
  const names = new Set<string>();
  const named = /import\s*\{([^}]*)\}\s*from\s*['"]compelem['"]/g;
  let m: RegExpExecArray | null;
  while ((m = named.exec(script))) {
    for (const part of m[1].split(",")) {
      const spec = part.trim();
      if (!spec) continue;
      const asMatch = /^(\S+)\s+as\s+(\S+)$/.exec(spec);
      names.add(asMatch ? asMatch[2] : spec);
    }
  }
  const def = /import\s+([A-Za-z_$][\w$]*)\s*(?:,|from)\s*['"]compelem['"]/g;
  while ((m = def.exec(script))) names.add(m[1]);
  return names;
}

/**
 * Verdict for "does this base reach `CompElem`?".
 *
 * `unknown` is a first-class outcome, not a failure: alias imports, bare
 * package specifiers, bases built at runtime. It must not block the build —
 * see the warning branch in {@link checkScriptClasses}.
 */
export type BaseStatus = "ok" | "fail" | "unknown";

/**
 * Classes that are definitely *not* `CompElem` subclasses.
 *
 * Needed because "not found" and "found to be wrong" are different verdicts:
 * `extends HTMLElement` compiles cleanly and produces a completely inert
 * component, which is the exact failure this module exists to prevent. Only
 * when the whole chain bottoms out in one of these can we say `fail`.
 */
export const NON_COMPELEM_BASES = new Set([
  "HTMLElement", "Element", "Node", "EventTarget", "DocumentFragment",
  "ShadowRoot", "SVGElement", "Window", "Document", "Object", "Function",
  "Array", "Map", "Set", "WeakMap", "WeakSet", "Error", "Promise",
]);

/**
 * Resolve a base name that is not declared in this file.
 *
 * Supplied by `base-resolver.ts`, which owns the filesystem: this module stays
 * a pure function over the script text so it can be unit-tested without IO.
 */
export type ExternalBaseResolver = (name: string) => BaseStatus;

/**
 * Walk a base expression towards `CompElem`.
 *
 * Local classes are followed through the file; mixin calls are followed
 * through their **first argument** (`extends Virtualized(AppearanceElem)` →
 * `AppearanceElem`) instead of being waved through — waving them through is
 * what made `extends Mix(HTMLElement)` compile into an inert component.
 * Anything else goes to `resolveExternal`.
 */
function resolveBase(
  name: string | null | undefined,
  byName: Map<string, ScriptClass>,
  compelem: Set<string>,
  resolveExternal: ExternalBaseResolver,
  seen: Set<string>
): BaseStatus {
  if (!name) return "unknown";
  // A cycle means the chain revisits a class we are already walking; it can
  // never bottom out at CompElem, but reporting `fail` risks a false alarm on
  // pathological generated code — `unknown` keeps it a warning.
  if (seen.has(name)) return "unknown";
  if (name === "CompElem" || compelem.has(name)) return "ok";
  if (NON_COMPELEM_BASES.has(name)) return "fail";

  const local = byName.get(name);
  if (local) {
    seen.add(name);
    if (local.baseCall) {
      const arg = local.baseArgs?.[0];
      return arg
        ? resolveBase(arg, byName, compelem, resolveExternal, seen)
        : "unknown";
    }
    // `class X {}` — declared here, no base at all.
    if (!local.base) return "fail";
    return resolveBase(local.base, byName, compelem, resolveExternal, seen);
  }

  return resolveExternal(name);
}

/**
 * Validate the `<script>` section of a `.ce`.
 *
 * `hasTemplate` gates the whole check: a `.ce` without `<template>` is a plain
 * module (helpers only) and is allowed to declare nothing at all.
 */
export function checkScriptClasses(
  script: string,
  opts: { hasTemplate: boolean; resolveExternal?: ExternalBaseResolver }
): ScriptIssue[] {
  if (!opts.hasTemplate) return [];

  const resolveExternal: ExternalBaseResolver = opts.resolveExternal ?? (() => "unknown");

  const classes = scanTopLevelClasses(script);
  const issues: ScriptIssue[] = [];

  if (classes.length !== 1) {
    const names = classes.map((c) => `'${c.name}'`).join(", ");
    issues.push({
      code: "E-CE-CLASS-COUNT",
      severity: "error",
      offset: classes.length ? classes[1].offset : 0,
      message:
        classes.length === 0
          ? `含 <template> 的 .ce 必须在 <script> 里声明恰好一个组件类（class X extends CompElem），当前一个也没有。`
      : `含 <template> 的 .ce 只能在 <script> 里声明一个组件类，当前声明了 ${classes.length} 个：${names}。`,
    });
    // Every further rule is phrased for "the one component class"; with 0 or 2+
    // it would only add noise.
    return issues;
  }

  const cls = classes[0];

  if (!cls.exported) {
    issues.push({
      code: "E-CE-CLASS-EXPORT",
      severity: "error",
      offset: cls.offset,
      message: `组件类 '${cls.name}' 必须导出（export class ${cls.name} …）—— .ce 作为模块被 import 时，组件类需要是它的导出成员。`,
    });
  }

  const byName = new Map(classes.map((c) => [c.name, c]));
  const compelem = compelemBindings(script);

  if (!cls.base && !cls.baseCall) {
    issues.push({
      code: "E-CE-CLASS-BASE",
      severity: "error",
      offset: cls.offset,
      message: `组件类 '${cls.name}' 必须继承 CompElem（export class ${cls.name} extends CompElem { … }）。`,
    });
    return issues;
  }

  const seen = new Set<string>([cls.name]);
  const status: BaseStatus = cls.baseCall
    ? (cls.baseArgs?.length
        ? resolveBase(cls.baseArgs[0], byName, compelem, resolveExternal, seen)
        : "unknown")
    : resolveBase(cls.base, byName, compelem, resolveExternal, seen);

  // For a mixin stack the *written* expression is not what decided the
  // verdict (the innermost argument was), so name the factory and stop.
  const shown = cls.baseCall ? `${cls.base}(…)` : cls.base;

  if (status === "fail") {
    issues.push({
      code: "E-CE-CLASS-BASE",
      severity: "error",
      offset: cls.offset,
      message:
        `'${cls.name}' 的基类 ${shown} 最终不是 CompElem（继承链到底了却没到 CompElem）。` +
        `继承自 HTMLElement 的类能编译通过，但 compelem 的响应式层不会生效（静默失效）。`,
    });
  } else if (status === "unknown") {
    issues.push({
      code: "W-CE-CLASS-BASE-UNRESOLVED",
      severity: "warning",
      offset: cls.offset,
      message:
        `无法静态确认 '${cls.name}' 的基类 ${shown} 是否最终继承 CompElem（跨文件/别名/运行时构造）。不阻断构建。` +
        `若该组件运行时没有任何响应式行为，先查这里；确属 CompElem 子类可忽略本提示。`,
    });
  }

  return issues;
}
