"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.scanTopLevelClasses = scanTopLevelClasses;
exports.checkScriptClasses = checkScriptClasses;
const isIdentChar = (c) => c !== undefined && /[A-Za-z0-9_$]/.test(c);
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
function isRegexStart(text, at) {
    let j = at - 1;
    while (j >= 0 && /\s/.test(text[j]))
        j--;
    if (j < 0)
        return true;
    const ch = text[j];
    if (/[A-Za-z0-9_$)\]]/.test(ch)) {
        // After an identifier / `)` / `]` it is division … unless that identifier
        // is a keyword that expects an expression next.
        if (!isIdentChar(ch))
            return false;
        let k = j;
        while (k >= 0 && isIdentChar(text[k]))
            k--;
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
function scanTopLevelClasses(script) {
    const out = [];
    /** [start, end) ranges that are string / comment / template text. */
    const masked = [];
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
                if (ch === "[")
                    inClass = true;
                else if (ch === "]")
                    inClass = false;
                else if (ch === "/" && !inClass) {
                    i++;
                    break;
                }
                else if (ch === "\n") {
                    // Not a regex after all — bail out rather than eat the file.
                    break;
                }
                i++;
            }
            while (i < n && /[a-z]/.test(script[i]))
                i++; // flags
            masked.push([s, Math.min(i, n)]);
            continue;
        }
        // --- strings ------------------------------------------------------------
        if (c === '"' || c === "'") {
            const s = i;
            i++;
            while (i < n && script[i] !== c) {
                if (script[i] === "\\")
                    i++;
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
                                if (script[i] === "\\")
                                    i++;
                                i++;
                            }
                            i++;
                            continue;
                        }
                        if (ch === "{")
                            d++;
                        else if (ch === "}")
                            d--;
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
            if (depth > 0)
                depth--;
            i++;
            continue;
        }
        // --- `class` at depth 0 -------------------------------------------------
        if (depth === 0 &&
            script.startsWith("class", i) &&
            !isIdentChar(script[i - 1]) &&
            !isIdentChar(script[i + 5])) {
            // Only a *named* declaration counts; `x = class {}` / `new class {}` are
            // expressions and have no name to match.
            const after = script.slice(i + 5, i + 400);
            const nameMatch = /^\s+([A-Za-z_$][\w$]*)/.exec(after);
            if (nameMatch) {
                const rest = after.slice(nameMatch[0].length);
                const baseMatch = /^\s*extends\s+([A-Za-z_$][\w$.[\]]*)/.exec(rest);
                // `extends withGreet(CompElem)` — a call, not a plain identifier.
                const baseCall = !!baseMatch && /^\s*\(/.test(rest.slice(baseMatch[0].length));
                out.push({
                    name: nameMatch[1],
                    offset: i,
                    exported: isExportedBefore(script, i, masked),
                    base: baseMatch ? baseMatch[1].split(".").pop() : null,
                    baseCall,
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
function isExportedBefore(script, at, masked) {
    // A window big enough for a few decorator calls, small enough not to reach
    // into a previous statement.
    const from = Math.max(0, at - 400);
    let head = script.slice(from, at);
    for (const [s, e] of masked) {
        if (e <= from || s >= at)
            continue;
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
function compelemBindings(script) {
    const names = new Set();
    const named = /import\s*\{([^}]*)\}\s*from\s*['"]compelem['"]/g;
    let m;
    while ((m = named.exec(script))) {
        for (const part of m[1].split(",")) {
            const spec = part.trim();
            if (!spec)
                continue;
            const asMatch = /^(\S+)\s+as\s+(\S+)$/.exec(spec);
            names.add(asMatch ? asMatch[2] : spec);
        }
    }
    const def = /import\s+([A-Za-z_$][\w$]*)\s*(?:,|from)\s*['"]compelem['"]/g;
    while ((m = def.exec(script)))
        names.add(m[1]);
    return names;
}
/**
 * Does `name` reach `CompElem`?
 *
 * `unknown` means "not `CompElem`, not a compelem binding, not a class declared
 * in this file" — most often `extends HTMLElement`, which compiles happily and
 * then has no reactivity at all.
 */
function baseStatus(cls, byName, compelem) {
    // `extends withGreet(CompElem)` — the real base only exists at runtime.
    if (cls.baseCall)
        return "ok";
    const seen = new Set();
    let cur = cls.base;
    while (cur && !seen.has(cur)) {
        if (cur === "CompElem" || compelem.has(cur))
            return "ok";
        seen.add(cur);
        const local = byName.get(cur);
        if (!local)
            return "unknown";
        if (local.baseCall)
            return "ok";
        cur = local.base;
    }
    // Cyclic local bases do not reach CompElem either.
    return "unknown";
}
/**
 * Validate the `<script>` section of a `.ce`.
 *
 * `hasTemplate` gates the whole check: a `.ce` without `<template>` is a plain
 * module (helpers only) and is allowed to declare nothing at all.
 */
function checkScriptClasses(script, opts) {
    if (!opts.hasTemplate)
        return [];
    const classes = scanTopLevelClasses(script);
    const issues = [];
    if (classes.length !== 1) {
        const names = classes.map((c) => `'${c.name}'`).join(", ");
        issues.push({
            code: "E-CE-CLASS-COUNT",
            offset: classes.length ? classes[1].offset : 0,
            message: classes.length === 0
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
            offset: cls.offset,
            message: `组件类 '${cls.name}' 必须导出（export class ${cls.name} …）—— .ce 作为模块被 import 时，组件类需要是它的导出成员。`,
        });
    }
    if (cls.base === null) {
        issues.push({
            code: "E-CE-CLASS-BASE",
            offset: cls.offset,
            message: `组件类 '${cls.name}' 必须继承 CompElem（export class ${cls.name} extends CompElem { … }）。`,
        });
    }
    else if (baseStatus(cls, new Map(classes.map((c) => [c.name, c])), compelemBindings(script)) === "unknown") {
        issues.push({
            code: "E-CE-CLASS-BASE",
            offset: cls.offset,
            message: `无法确认 '${cls.name}' 的基类 '${cls.base}' 最终继承 CompElem。` +
                `请直接 extends CompElem，或在本文件内定义一个 extends CompElem 的基类再 extends 它 —— ` +
                `继承自 HTMLElement 的类能编译通过，但 compelem 的响应式层不会生效（静默失效）。`,
        });
    }
    return issues;
}
//# sourceMappingURL=script-rules.js.map