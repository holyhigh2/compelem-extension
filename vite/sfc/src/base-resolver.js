"use strict";
/**
 * Cross-file base-class resolution for `.ce` `<script>` sections.
 *
 * ## Why this exists
 *
 * `script-rules.ts` can only follow classes declared in the same `<script>`.
 * Every base name that comes from an `import` used to be an automatic
 * `E-CE-CLASS-BASE` — which rejects the shape *every* real project has:
 *
 *   ```ts
 *   import { AppearanceElem } from '../../base/Appearance';
 *   export class Button extends AppearanceElem {}
 *   ```
 *
 * Mixin calls were waved through unconditionally instead
 * (`if (cls.baseCall) return "ok"`), so `extends Mix(HTMLElement)` compiled
 * into a component with no reactivity at all and a clean console — the exact
 * silent failure the rule set exists to prevent.
 *
 * This module closes both ends: it follows `import` edges through the
 * filesystem and answers, for any external name, whether its chain reaches
 * `CompElem` (`ok`), provably does not (`fail`), or cannot be decided
 * (`unknown` — alias imports, bare packages, runtime-built bases).
 *
 * ## Deliberately not a type checker
 *
 * It is a lexical walk over `import` / `class` / `extends`, restricted to a
 * fixed depth. Resolution is only ever asked one question — "does this chain
 * bottom out at `CompElem`?" — so a boolean-ish walk is enough, and pulling in
 * `typescript` (megabytes, in a Vite plugin) to answer it would be wrong. The
 * cost of being lexical is `unknown`: unresolvable paths degrade to a warning
 * instead of a false build error.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseImports = parseImports;
exports.resolveSpecifier = resolveSpecifier;
exports.createBaseResolver = createBaseResolver;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const script_rules_js_1 = require("./script-rules.js");
const parser_js_1 = require("./parser.js");
/** Extension probes, in the order a bundler would try them. */
const CANDIDATE_SUFFIXES = [
    "",
    ".ts",
    ".tsx",
    ".ce",
    "/index.ts",
    "/index.tsx",
    "/index.ce",
];
/** Default chain depth. A class base chain plus a stack of mixins fits well inside. */
const DEFAULT_MAX_DEPTH = 16;
/**
 * Parse `import` clauses into a local-name → binding map.
 *
 * Handles the three shapes a base class can arrive through:
 * `import { A as B } from`, `import B from`, `import * as B from`.
 * Side-effect imports (`import './x'`) carry no binding and are skipped.
 */
function parseImports(code) {
    const out = new Map();
    const re = /\bimport\s+([^'";]*?)\s*from\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(code))) {
        const clause = m[1].trim();
        const source = m[2];
        if (!clause)
            continue;
        if (clause.startsWith("*")) {
            const ns = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(clause);
            if (ns)
                out.set(ns[1], { kind: "namespace", source });
            continue;
        }
        const braces = /\{([^}]*)\}/.exec(clause);
        if (braces) {
            for (const part of braces[1].split(",")) {
                const spec = part.trim();
                if (!spec)
                    continue;
                const as = /^([\w$]+)\s+as\s+([\w$]+)$/.exec(spec);
                if (as)
                    out.set(as[2], { kind: "named", source, imported: as[1] });
                else if (/^[A-Za-z_$][\w$]*$/.test(spec))
                    out.set(spec, { kind: "named", source, imported: spec });
            }
            // `import Def, { A } from` — the default binding sits before the braces.
            const def = clause.slice(0, braces.index).replace(/,\s*$/, "").trim();
            if (/^[A-Za-z_$][\w$]*$/.test(def))
                out.set(def, { kind: "default", source });
            continue;
        }
        const def = /^([A-Za-z_$][\w$]*)/.exec(clause);
        if (def)
            out.set(def[1], { kind: "default", source });
    }
    return out;
}
/**
 * Resolve a module specifier to a real file, relative to the importer.
 *
 * Only relative specifiers are followed. Alias (`@/…`) and bare package
 * specifiers need the bundler's resolver, which is not available synchronously
 * here — those yield `null` and degrade the verdict to `unknown`.
 */
function resolveSpecifier(fromDir, source) {
    if (!source.startsWith("."))
        return null;
    const base = (0, node_path_1.resolve)(fromDir, source);
    for (const suffix of CANDIDATE_SUFFIXES) {
        const candidate = base + suffix;
        try {
            if ((0, node_fs_1.existsSync)(candidate) && (0, node_fs_1.statSync)(candidate).isFile())
                return candidate;
        }
        catch {
            // Permission / race — treat as not found.
        }
    }
    return null;
}
const moduleCache = new Map();
/** Read and index one module (`.ce` scripts are indexed by their `<script>` body). */
function loadModule(file) {
    let mtimeMs;
    try {
        mtimeMs = (0, node_fs_1.statSync)(file).mtimeMs;
    }
    catch {
        return null;
    }
    const hit = moduleCache.get(file);
    if (hit && hit.mtimeMs === mtimeMs)
        return hit.info;
    let info = null;
    try {
        const raw = (0, node_fs_1.readFileSync)(file, "utf8");
        const code = file.endsWith(".ce") ? ((0, parser_js_1.parseSfc)(raw).script ?? "") : raw;
        info = {
            file,
            compelemNames: (0, script_rules_js_1.compelemBindings)(code),
            imports: parseImports(code),
            classes: new Map((0, script_rules_js_1.scanTopLevelClasses)(code).map((c) => [c.name, c])),
        };
    }
    catch {
        info = null;
    }
    moduleCache.set(file, { mtimeMs, info });
    return info;
}
/**
 * Walk `name` inside `mod` towards `CompElem`.
 *
 * `seen` is keyed by `file#name` so the same class name in two modules cannot
 * be mistaken for a cycle.
 */
function walk(mod, name, depth, maxDepth, seen) {
    if (depth > maxDepth)
        return "unknown";
    const key = `${mod.file}#${name}`;
    if (seen.has(key))
        return "unknown";
    seen.add(key);
    if (name === "CompElem" || mod.compelemNames.has(name))
        return "ok";
    if (script_rules_js_1.NON_COMPELEM_BASES.has(name))
        return "fail";
    const local = mod.classes.get(name);
    if (local) {
        if (local.baseCall) {
            const arg = local.baseArgs?.[0];
            return arg ? walk(mod, arg, depth + 1, maxDepth, seen) : "unknown";
        }
        if (!local.base)
            return "fail";
        return walk(mod, local.base, depth + 1, maxDepth, seen);
    }
    const binding = mod.imports.get(name);
    // Declared nowhere and imported nowhere. At the root that is a plain
    // undefined identifier (`tsc` reports it too, so no new error class is
    // invented). Deeper in the chain a name can legitimately be missing from the
    // lexical scan — a factory function export, a re-export — and calling that
    // `fail` would turn "not modelled" into a false build error.
    if (!binding)
        return depth === 0 ? "fail" : "unknown";
    // `extends M.Foo` — the scanner keeps the last segment (`Foo`) but the
    // binding we can follow is the namespace (`M`). Not worth modelling.
    if (binding.kind === "namespace")
        return "unknown";
    const target = resolveSpecifier((0, node_path_1.dirname)(mod.file), binding.source);
    if (!target)
        return "unknown";
    const next = loadModule(target);
    if (!next)
        return "unknown";
    if (binding.kind === "default") {
        // `export default class Foo` — the local name is unknown, but a module
        // with exactly one class makes the intent unambiguous.
        if (next.classes.has(name))
            return walk(next, name, depth + 1, maxDepth, seen);
        if (next.classes.size === 1) {
            const only = next.classes.values().next().value;
            return walk(next, only.name, depth + 1, maxDepth, seen);
        }
        return "unknown";
    }
    return walk(next, binding.imported, depth + 1, maxDepth, seen);
}
/**
 * Build the `resolveExternal` hook consumed by `checkScriptClasses`.
 *
 * @param file   Absolute path of the `.ce` file (used as the resolution root).
 * @param script The `<script>` body already parsed out of that file.
 */
function createBaseResolver(file, script, options = {}) {
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    const root = {
        file,
        compelemNames: (0, script_rules_js_1.compelemBindings)(script),
        imports: parseImports(script),
        classes: new Map((0, script_rules_js_1.scanTopLevelClasses)(script).map((c) => [c.name, c])),
    };
    return (name) => {
        if (!name)
            return "unknown";
        // A fresh `seen` per query: two sibling components sharing a base must not
        // be able to poison each other's verdict through a shared visited set.
        return walk(root, name, 0, maxDepth, new Set());
    };
}
//# sourceMappingURL=base-resolver.js.map