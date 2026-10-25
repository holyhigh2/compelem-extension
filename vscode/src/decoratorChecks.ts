import * as vscode from "vscode";
import { docRangeAt } from "./utils";

/**
 * Decorator usage checks for compelem components (pure source parsing, no TS
 * AST — the decorator target is found by scanning the declaration that follows
 * the decorator, skipping comments / whitespace / other decorators).
 *
 * Rules:
 *  - `@csscope(...)` may only decorate a `static get` accessor;
 *  - `@watch(...)` may only decorate a method;
 *  - `@computed` may only decorate a non-static getter;
 *  - `@emits(...)` / `@tag(...)` may only decorate a class declaration;
 *  - `@event(...)` may only decorate an instance method (its handler);
 *  - `@debounced` / `@throttled` / `@onced` may only decorate a non-static
 *    instance method (the compiler rejects static / private / accessor targets);
 *  - `this.emit(<event>, ...)` — the first argument's event name must have
 *    been declared in the class' `@emits(...)` decorator. Classes without an
 *    `@emits` decorator are not checked (avoids noise on legacy code).
 *  - `@state(...)` / `@prop(...)` options — only the keys accepted by the
 *    runtime option types are allowed (E-STATE-ARG / E-PROP-ARG mirrors the
 *    compiler's closed-set check, e.g. the removed `{prop:'x'}` form).
 *  - `this.<prop> = ...` inside a component — assigning a non-`model` prop is
 *    rejected by the compiler (E-PROP-ASSIGN); mirrors that one-way data-flow
 *    convention. `model: true` props are writable and therefore allowed.
 */

export interface DecoratorCheckOptions {
  decoratorUsage: boolean;
  emitEvents: boolean;
  stateArg: boolean;
  propArg: boolean;
  propAssignment: boolean;
}

interface ClassDecl {
  name: string;
  superName?: string;
  bodyStart: number;
  bodyEnd: number;
  emits: string[];
}

// ---------------------------------------------------------------------------
// source scanning helpers
// ---------------------------------------------------------------------------

function skipString(text: string, i: number, q: string): number {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") {
      j++;
      continue;
    }
    if (text[j] === q) return j + 1;
  }
  return text.length;
}

function skipTemplateExpr(text: string, i: number): number {
  let depth = 1;
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "'") {
      j = skipString(text, j, "'") - 1;
      continue;
    }
    if (c === '"') {
      j = skipString(text, j, '"') - 1;
      continue;
    }
    if (c === "`") {
      j = skipTemplate(text, j) - 1;
      continue;
    }
    if (c === "$" && n === "{") {
      depth++;
      j++;
      continue;
    }
    if (c === "{") {
      depth++;
      continue;
    }
    if (c === "}") {
      depth--;
      if (depth === 0) return j + 1;
      continue;
    }
  }
  return text.length;
}

function skipTemplate(text: string, i: number): number {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") return j + 1;
    if (c === "$" && n === "{") {
      j = skipTemplateExpr(text, j + 1) - 1;
      continue;
    }
  }
  return text.length;
}

/** Every class declaration with balanced bodies (strings/templates skipped). */
function findClasses(text: string): ClassDecl[] {
  const out: ClassDecl[] = [];
  // `class X [<T,...>] [extends Base]` — optional type params / base class.
  const re =
    /\bclass\s+([A-Za-z_$][\w$]*)(?:\s*<[^>{]*>)?(?:\s+extends\s+([A-Za-z_$][\w$]*))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const open = text.indexOf("{", m.index);
    if (open < 0) continue;
    let depth = 0;
    let end = -1;
    for (let q = open; q < text.length; q++) {
      const c = text[q];
      if (c === "'") {
        q = skipString(text, q, "'") - 1;
        continue;
      }
      if (c === '"') {
        q = skipString(text, q, '"') - 1;
        continue;
      }
      if (c === "`") {
        q = skipTemplate(text, q) - 1;
        continue;
      }
      if (c === "/" && text[q + 1] === "/") {
        const nl = text.indexOf("\n", q);
        q = nl < 0 ? text.length : nl;
        continue;
      }
      if (c === "/" && text[q + 1] === "*") {
        const e = text.indexOf("*/", q + 2);
        q = e < 0 ? text.length : e + 1;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          end = q;
          break;
        }
      }
    }
    if (end < 0) continue;
    out.push({
      name: m[1],
      superName: m[2],
      bodyStart: open + 1,
      bodyEnd: end,
      emits: [],
    });
  }
  return out;
}

/** Escapes regex-special characters so a declared event pattern can be
 *  turned into a literal matcher (with `*` as a glob wildcard). */
function escapeRegex(s: string): string {
  let out = "";
  for (const ch of s) {
    if (".+?^${}()|[]\\".indexOf(ch) >= 0) out += "\\" + ch;
    else out += ch;
  }
  return out;
}

/** Returns true if `emitted` is declared in `allowed` (exact match, or
 *  matches a declared glob pattern such as `update:*`). */
function eventDeclared(allowed: Set<string>, emitted: string): boolean {
  if (allowed.has(emitted)) return true;
  for (const decl of allowed) {
    if (decl.includes("*")) {
      const re = new RegExp(
        "^" + escapeRegex(decl).split("*").join(".*") + "$"
      );
      if (re.test(emitted)) return true;
    }
  }
  return false;
}

/**
 * Every event name a class may emit: its own `@emits` plus every ancestor's,
 * walked along the `extends` chain (any depth, cycle-safe, capped).
 */
function collectEmitEvents(classes: ClassDecl[], cls: ClassDecl): Set<string> {  const out = new Set<string>();
  const visited = new Set<string>();
  let cur: ClassDecl | undefined = cls;
  for (let i = 0; i < 16 && cur && !visited.has(cur.name); i++) {
    visited.add(cur.name);
    for (const e of cur.emits) out.add(e);
    cur = cur.superName
      ? classes.find((c) => c.name === cur!.superName)
      : undefined;
  }
  return out;
}

/**
 * From offset `i`, skip whitespace / comments / other decorators and return
 * the offset of the declaration that the preceding decorator decorates.
 */
function skipToDeclaration(text: string, i: number): number {
  let j = i;
  while (j < text.length) {
    const c = text[j];
    if (/\s/.test(c)) {
      j++;
      continue;
    }
    if (c === "/" && text[j + 1] === "/") {
      const nl = text.indexOf("\n", j);
      j = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (c === "/" && text[j + 1] === "*") {
      const e = text.indexOf("*/", j + 2);
      j = e < 0 ? text.length : e + 2;
      continue;
    }
    if (c === "@") {
      // Skip a sibling decorator: `@name` or `@name(...)`.
      let k = j + 1;
      while (k < text.length && /[\w$]/.test(text[k])) k++;
      let t = k;
      while (t < text.length && /\s/.test(text[t])) t++;
      if (text[t] === "(") {
        let depth = 0;
        for (let q = t; q < text.length; q++) {
          const cc = text[q];
          if (cc === "'") {
            q = skipString(text, q, "'") - 1;
            continue;
          }
          if (cc === '"') {
            q = skipString(text, q, '"') - 1;
            continue;
          }
          if (cc === "(") depth++;
          else if (cc === ")") {
            depth--;
            if (depth === 0) {
              j = q + 1;
              break;
            }
          }
        }
      } else {
        j = k;
      }
      continue;
    }
    break;
  }
  return j;
}

/** The name of the class declared right after `i` (skipping export/default). */
function classNameAt(text: string, i: number): string | undefined {
  const m = /^(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)/.exec(
    text.slice(i)
  );
  return m ? m[1] : undefined;
}

type TargetKind =
  | "class"
  | "static-get"
  | "get"
  | "method"
  | "static-method"
  | "other";

/** What kind of declaration starts at offset `i`. */
function targetKindAt(text: string, i: number): TargetKind {
  let rest = text.slice(i);
  // Skip access modifiers / readonly that may precede the member.
  // (`static` / `async` are handled below, so we don't strip them here.)
  for (;;) {
    const m = /^(?:private|public|protected|readonly)\s+/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  if (/^(?:export\s+(?:default\s+)?)?class\b/.test(rest)) return "class";
  if (/^static\s+get\b/.test(rest)) return "static-get";
  if (/^static\s+async\s+[A-Za-z_$][\w$]*\s*\(/.test(rest)) return "method";
  if (/^static\s+[A-Za-z_$][\w$]*\s*\(/.test(rest)) return "static-method";
  if (/^static\b/.test(rest)) return "other";
  if (/^get\b/.test(rest)) return "get";
  if (/^async\s+[A-Za-z_$][\w$]*\s*\(/.test(rest)) return "method";
  if (/^[A-Za-z_$][\w$]*\s*\(/.test(rest)) return "method";
  return "other";
}

/** The `{ ... }` body of a getter whose declaration starts at `decl`. */
function getterBody(
  text: string,
  decl: number
): { start: number; end: number } | undefined {
  const openParen = text.indexOf("(", decl);
  if (openParen < 0) return undefined;
  // Skip the parameter list (getters have none, but tolerate `()`).
  let depth = 0;
  let k = openParen;
  for (; k < text.length; k++) {
    const c = text[k];
    if (c === "'") {
      k = skipString(text, k, "'") - 1;
      continue;
    }
    if (c === '"') {
      k = skipString(text, k, '"') - 1;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        k++;
        break;
      }
    }
  }
  let l = k;
  // After the parameter list, there may be a return-type annotation
  // (e.g. `get foo(): string {`). Skip whitespace and any balanced
  // type annotation, then land on the body `{` at bracket depth 0.
  while (l < text.length && /\s/.test(text[l])) l++;
  if (text[l] === ":") {
    let bDepth = 0;
    let q = l + 1;
    for (; q < text.length; q++) {
      const cc = text[q];
      if (cc === "<" || cc === "(" || cc === "[") bDepth++;
      else if (cc === ">" || cc === ")" || cc === "]") bDepth--;
      else if (cc === "{") {
        if (bDepth === 0) {
          l = q;
          break;
        }
        bDepth++;
      } else if (cc === "}") bDepth--;
      else if (cc === ";") {
        l = text.length;
        break;
      }
    }
  }
  if (l >= text.length || text[l] !== "{") return undefined;
  const open = l;
  depth = 0;
  for (let q = open; q < text.length; q++) {
    const c = text[q];
    if (c === "'") {
      q = skipString(text, q, "'") - 1;
      continue;
    }
    if (c === '"') {
      q = skipString(text, q, '"') - 1;
      continue;
    }
    if (c === "`") {
      q = skipTemplate(text, q) - 1;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return { start: open + 1, end: q };
    }
  }
  return undefined;
}

/** The expression after `return` (to the statement `;`, strings/templates skipped). */
function returnExpr(
  text: string,
  body: { start: number; end: number }
): string | undefined {
  const seg = text.slice(body.start, body.end);
  const m = /\breturn\b/.exec(seg);
  if (!m) return undefined;
  let j = m.index + m[0].length;
  while (j < seg.length && /\s/.test(seg[j])) j++;
  let exprEnd = seg.length;
  for (let q = j; q < seg.length; q++) {
    const c = seg[q];
    if (c === "'") {
      q = skipString(seg, q, "'") - 1;
      continue;
    }
    if (c === '"') {
      q = skipString(seg, q, '"') - 1;
      continue;
    }
    if (c === "`") {
      q = skipTemplate(seg, q) - 1;
      continue;
    }
    if (c === ";") {
      exprEnd = q;
      break;
    }
  }
  return seg.slice(j, exprEnd).trim();
}

/** Split on top-level commas (skipping strings / templates / nested groups). */
function splitTopLevelArgs(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const e = skipString(s, i, "'");
      cur += s.slice(i, e);
      i = e - 1;
      continue;
    }
    if (c === '"') {
      const e = skipString(s, i, '"');
      cur += s.slice(i, e);
      i = e - 1;
      continue;
    }
    if (c === "`") {
      const e = skipTemplate(s, i);
      cur += s.slice(i, e);
      i = e - 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      cur += c;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      cur += c;
      continue;
    }
    if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

/** The content inside a top-level `[ ... ]` (or undefined when unbalanced). */
function arrayContent(e: string): string | undefined {
  let depth = 0;
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (c === "'") {
      i = skipString(e, i, "'") - 1;
      continue;
    }
    if (c === '"') {
      i = skipString(e, i, '"') - 1;
      continue;
    }
    if (c === "`") {
      i = skipTemplate(e, i) - 1;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) return e.slice(1, i);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// decorator argument / option parsing (mirrors the compiler's closed-set
// checks in field-extract.ts)
// ---------------------------------------------------------------------------

/** Option keys accepted by the runtime `PropOption` / `StateOption` types. */
const PROP_OPTION_KEYS = new Set([
  "shallow",
  "type",
  "required",
  "model",
  "attribute",
  "hasChanged",
  "converter",
  "isValid",
]);
const STATE_OPTION_KEYS = new Set(["shallow", "hasChanged"]);

/** The raw argument text of `@name(...)` at `at` (undefined when no call). */
function decoratorArgs(
  text: string,
  at: number,
  nameLen: number
): { text: string; start: number } | undefined {
  let t = at + 1 + nameLen;
  while (t < text.length && /\s/.test(text[t])) t++;
  if (text[t] !== "(") return undefined;
  const start = t + 1;
  let depth = 1;
  for (let q = start; q < text.length; q++) {
    const c = text[q];
    if (c === "'") {
      q = skipString(text, q, "'") - 1;
      continue;
    }
    if (c === '"') {
      q = skipString(text, q, '"') - 1;
      continue;
    }
    if (c === "`") {
      q = skipTemplate(text, q) - 1;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return { text: text.slice(start, q), start };
    }
  }
  return undefined;
}

/**
 * Explicit keys of an object-literal option bag. Returns `undefined` for
 * anything we cannot statically inspect (identifier, call, non-object), and
 * `opaque: true` when the literal contains a spread — in that case only the
 * explicitly written keys are judged (the compiler behaves the same way).
 */
function optionKeysOf(
  expr: string
): { keys: string[]; opaque: boolean } | undefined {
  const e = expr.trim();
  if (!e.startsWith("{") || !e.endsWith("}")) return undefined;
  const keys: string[] = [];
  let opaque = false;
  for (const part of splitTopLevelArgs(e.slice(1, -1))) {
    const p = part.trim();
    if (!p) continue;
    if (p.startsWith("...")) {
      opaque = true;
      continue;
    }
    if (p.startsWith("[")) continue; // computed key — cannot prove
    const m =
      /^(?:async\s+)?(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*(?::|\(|$|=)/.exec(
        p
      );
    if (!m) continue;
    keys.push(m[1] ?? m[2]);
  }
  return { keys, opaque };
}

/**
 * `model` option of an object-literal bag:
 * `"absent"` / `"true"` / `"false"` / `"unknown"` (spread, shorthand or a
 * non-boolean-literal value — never guess in that case).
 */
function modelOptionOf(expr: string): "absent" | "true" | "false" | "unknown" {
  const e = expr.trim();
  if (!e.startsWith("{") || !e.endsWith("}")) return "unknown";
  for (const part of splitTopLevelArgs(e.slice(1, -1))) {
    const p = part.trim();
    if (!p) continue;
    if (p.startsWith("...")) return "unknown";
    if (p.startsWith("[")) continue;
    const m =
      /^(?:async\s+)?(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*(?::([\s\S]*)|\(|$)/.exec(
        p
      );
    if (!m) continue;
    if ((m[1] ?? m[2]) !== "model") continue;
    const v = (m[3] ?? "").trim();
    if (!v) return "unknown"; // shorthand or method form
    if (/^true\b/.test(v)) return "true";
    if (/^false\b/.test(v)) return "false";
    return "unknown";
  }
  return "absent";
}

/**
 * Header text of the class member that lexically contains `pos`: everything
 * from the member's start up to its body `{` (or, for a field, up to `pos`).
 *
 * Members are separated by `;` or by the closing `}` of a method body at class
 * level; nested blocks (`if`, arrow bodies, object literals) never reset the
 * header. Used to tell whether an assignment sits inside a `static` member,
 * where `this` refers to the class rather than to an instance.
 */
function enclosingMemberHeader(
  text: string,
  cls: ClassDecl,
  pos: number
): string {
  let depth = 0;
  let memberStart = cls.bodyStart;
  let headerStart = cls.bodyStart;
  let braceAt = -1;
  for (let i = cls.bodyStart; i < pos; i++) {
    const c = text[i];
    if (c === "'") {
      i = skipString(text, i, "'") - 1;
      continue;
    }
    if (c === '"') {
      i = skipString(text, i, '"') - 1;
      continue;
    }
    if (c === "`") {
      i = skipTemplate(text, i) - 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? text.length : e + 1;
      continue;
    }
    if (c === "{") {
      if (depth === 0) {
        headerStart = memberStart;
        braceAt = i;
      }
      depth++;
      continue;
    }
    if (c === "}") {
      depth--;
      if (depth <= 0) {
        depth = 0;
        memberStart = i + 1;
        headerStart = i + 1;
        braceAt = -1;
      }
      continue;
    }
    if (c === ";" && depth === 0) {
      memberStart = i + 1;
      headerStart = i + 1;
      braceAt = -1;
    }
  }
  return braceAt >= 0
    ? text.slice(headerStart, braceAt)
    : text.slice(memberStart, pos);
}

/** `true` → the class member that contains `pos` is declared `static`. */
function isInsideStaticMember(
  text: string,
  cls: ClassDecl,
  pos: number
): boolean {
  return /\bstatic\b/.test(enclosingMemberHeader(text, cls, pos));
}

type PropModel = "true" | "false" | "unknown";

/** `@prop` fields per class (name → writability) for E-PROP-ASSIGN. */
function collectPropFields(
  text: string,
  classes: ClassDecl[]
): Map<string, Map<string, PropModel>> {
  const out = new Map<string, Map<string, PropModel>>();
  scanDecorators(text, (name, at) => {
    if (name !== "prop") return;
    const args = decoratorArgs(text, at, name.length);
    const decl = skipToDeclaration(
      text,
      skipDecoratorAndArgs(text, at, name.length)
    );
    const field = /^([A-Za-z_$][\w$]*)\s*[;:!?=]/.exec(text.slice(decl));
    if (!field) return;
    const cls = classes.find((c) => decl >= c.bodyStart && decl < c.bodyEnd);
    if (!cls) return;
    const raw = args ? modelOptionOf(args.text) : "false";
    const model: PropModel = raw === "absent" ? "false" : raw;
    let map = out.get(cls.name);
    if (!map) out.set(cls.name, (map = new Map()));
    map.set(field[1], model);
  });
  return out;
}

/** Nearest `@prop` declaration along the same-file `extends` chain. */
function propModelFor(
  classes: ClassDecl[],
  fields: Map<string, Map<string, PropModel>>,
  cls: ClassDecl,
  propName: string
): PropModel | undefined {
  const seen = new Set<string>();
  let cur: ClassDecl | undefined = cls;
  for (let i = 0; i < 16 && cur && !seen.has(cur.name); i++) {
    seen.add(cur.name);
    const m = fields.get(cur.name)?.get(propName);
    if (m) return m;
    cur = cur.superName
      ? classes.find((c) => c.name === cur!.superName)
      : undefined;
  }
  return undefined;
}

function isCssTemplate(expr: string): boolean {
  return /^css\s*(`|\()/.test(expr);
}

function isStyleSheet(expr: string): boolean {
  return /^new\s+CSSStyleSheet\b/.test(expr);
}

/**
 * Valid `@csscope` static-getter return: a `css` template call, a
 * `CSSStyleSheet` instance, an array of those, or a bare identifier (an
 * imported CssTemplate / CSSStyleSheet object — e.g. vite imports).
 */
function isValidCsscopeReturn(expr: string): boolean {
  const e = expr.trim();
  if (!e) return false;
  if (isCssTemplate(e) || isStyleSheet(e)) return true;
  // A bare identifier (imported CssTemplate / CSSStyleSheet object) — trust
  // it; we cannot statically prove its type.
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return true;
  if (!e.startsWith("[")) return false;
  const inner = arrayContent(e);
  if (inner === undefined) return false;
  const trimmed = inner.trim();
  if (!trimmed) return true; // []
  const parts = splitTopLevelArgs(trimmed);
  return (
    parts.length > 0 &&
    parts.every((p) => {
      const x = p.trim();
      return (
        isCssTemplate(x) ||
        isStyleSheet(x) ||
        /^[A-Za-z_$][\w$]*$/.test(x)
      );
    })
  );
}

/** Parse `@emits(...)` / `@foo(...)` arguments into normalized names. */
function parseArgs(args: string): string[] {
  return args
    .split(",")
    .map((t) => t.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

/**
 * Walk the source calling `fn(offset)` at every CODE character — string
 * literals, template literals and comments are skipped, so decorator / emit
 * patterns inside them are never matched.
 */
export function scanCode(text: string, fn: (i: number) => void): void {
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'") {
      i = skipString(text, i, "'");
      continue;
    }
    if (c === '"') {
      i = skipString(text, i, '"');
      continue;
    }
    if (c === "`") {
      i = skipTemplate(text, i);
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? text.length : e + 2;
      continue;
    }
    fn(i);
    i++;
  }
}

/** Call `fn(name, at)` for every `@decorator` in code (not inside strings). */
function scanDecorators(
  text: string,
  fn: (name: string, at: number) => void
): void {
  scanCode(text, (i) => {
    if (text[i] !== "@") return;
    const m =
      /^(csscope|watch|computed|emits|tag|prop|state|query|queryAll|debounced|throttled|onced|event)\b/.exec(
        text.slice(i + 1)
      );
    if (m) fn(m[1], i);
  });
}

/** Skip `@name` and its `(...)` argument list → offset just after them. */
function skipDecoratorAndArgs(
  text: string,
  at: number,
  nameLen: number
): number {
  let t = at + 1 + nameLen;
  while (t < text.length && /\s/.test(text[t])) t++;
  if (text[t] !== "(") return t;
  let depth = 0;
  for (let q = t; q < text.length; q++) {
    const cc = text[q];
    if (cc === "'") {
      q = skipString(text, q, "'") - 1;
      continue;
    }
    if (cc === '"') {
      q = skipString(text, q, '"') - 1;
      continue;
    }
    if (cc === "(") depth++;
    else if (cc === ")") {
      depth--;
      if (depth === 0) return q + 1;
    }
  }
  return text.length;
}

/** First argument of `this.emit(` — the paren is at `openParen`. */
function firstEmitArg(
  text: string,
  openParen: number
): { value: string; start: number; length: number; kind: "string" | "identifier" } | undefined {
  let j = openParen + 1;
  while (j < text.length && /\s/.test(text[j])) j++;
  const start = j;
  const m = /^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([A-Za-z_$][\w$]*))/.exec(
    text.slice(j)
  );
  if (!m) return undefined;
  const kind: "string" | "identifier" =
    m[1] !== undefined || m[2] !== undefined ? "string" : "identifier";
  return { value: m[1] ?? m[2] ?? m[3], start, length: m[0].length, kind };
}

// ---------------------------------------------------------------------------
// public check
// ---------------------------------------------------------------------------

export function checkDecorators(
  doc: vscode.TextDocument,
  sevError: vscode.DiagnosticSeverity | null,
  sevWarn: vscode.DiagnosticSeverity | null,
  opts: DecoratorCheckOptions
): vscode.Diagnostic[] {
  const text = doc.getText();
  const diags: vscode.Diagnostic[] = [];

  const push = (
    sev: vscode.DiagnosticSeverity | null,
    offset: number,
    length: number,
    message: string
  ): void => {
    if (sev === null) return;
    diags.push(
      new vscode.Diagnostic(docRangeAt(doc, offset, length), message, sev)
    );
  };

  const classes = findClasses(text);

  // --- collect @emits per class -------------------------------------------
  if (opts.emitEvents) {
    scanDecorators(text, (name, at) => {
      if (name !== "emits") return;
      // Parse the `(...)` argument list (balanced, strings skipped).
      let t = at + 1 + name.length;
      while (t < text.length && /\s/.test(text[t])) t++;
      if (text[t] !== "(") return;
      let depth = 0;
      let argEnd = -1;
      for (let q = t; q < text.length; q++) {
        const cc = text[q];
        if (cc === "'") {
          q = skipString(text, q, "'") - 1;
          continue;
        }
        if (cc === '"') {
          q = skipString(text, q, '"') - 1;
          continue;
        }
        if (cc === "(") depth++;
        else if (cc === ")") {
          depth--;
          if (depth === 0) {
            argEnd = q;
            break;
          }
        }
      }
      if (argEnd < 0) return;
      const args = text.slice(t + 1, argEnd);
      const decl = skipToDeclaration(text, argEnd + 1);
      const cname = classNameAt(text, decl);
      const cls = cname && classes.find((c) => c.name === cname);
      if (cls) cls.emits.push(...parseArgs(args));
    });
  }

  // --- decorator placement ------------------------------------------------
  if (opts.decoratorUsage) {
    scanDecorators(text, (name, at) => {
      const after = skipDecoratorAndArgs(text, at, name.length);
      const decl = skipToDeclaration(text, after);
      const kind = targetKindAt(text, decl);

      let bad = false;
      let message = "";
      switch (name) {
        case "csscope":
          if (kind !== "static-get") {
            bad = true;
            message = "@csscope can only be used on a static getter";
          } else {
            // The getter must return a CssTemplate / CSSStyleSheet or an
            // array of them.
            const body = getterBody(text, decl);
            const expr = body ? returnExpr(text, body) : undefined;
            if (expr === undefined || !isValidCsscopeReturn(expr)) {
              bad = true;
              message =
                "@csscope static getter must return a CssTemplate, CSSStyleSheet, or an array of them";
            }
          }
          break;
        case "watch":
          if (kind !== "method" && kind !== "static-method") {
            bad = true;
            message = "@watch can only be used on a method";
          }
          break;
        case "computed":
          if (kind !== "get") {
            bad = true;
            message = "@computed can only be used on a non-static getter";
          }
          break;
        case "emits":
          if (kind !== "class") {
            bad = true;
            message = "@emits can only be used on a class";
          }
          break;
        case "tag":
          if (kind !== "class") {
            bad = true;
            message = "@tag can only be used on a class";
          }
          break;
        // E-DECO-TARGET equivalents — the compiler's conventions.ts is the
        // source of truth; these mirror its target table so editor and build
        // agree.
        case "debounced":
        case "throttled":
        case "onced":
          if (kind !== "method") {
            bad = true;
            message = `@${name} can only be used on a non-static instance method`;
          }
          break;
        case "query":
        case "queryAll":
          // Field declarations land in "other" via targetKindAt; any
          // method / accessor / class target is wrong.
          if (kind !== "other") {
            bad = true;
            message = `@${name} can only be used on a field`;
          }
          break;
        case "event":
          if (kind !== "method") {
            bad = true;
            message = "@event can only be used on a non-static instance method";
          }
          break;
      }
      if (bad) push(sevError, at + 1, name.length, message);
    });
  }

  // --- E-STATE-ARG / E-PROP-ARG: option bags must use runtime keys ---------
  if (opts.stateArg || opts.propArg) {
    scanDecorators(text, (name, at) => {
      if (name !== "state" && name !== "prop") return;
      if (name === "state" && !opts.stateArg) return;
      if (name === "prop" && !opts.propArg) return;
      const args = decoratorArgs(text, at, name.length);
      if (!args) return; // bare @state / @prop
      const parts = splitTopLevelArgs(args.text).filter((p) => p.trim());
      if (parts.length !== 1) {
        push(
          sevError,
          args.start,
          args.text.length,
          `E-${name.toUpperCase()}-ARG: @${name} must be called with no arguments or a single options object`
        );
        return;
      }
      const info = optionKeysOf(parts[0]);
      if (!info) return; // identifier / spread / dynamic — cannot prove
      const allowed = name === "state" ? STATE_OPTION_KEYS : PROP_OPTION_KEYS;
      const bad = info.keys.filter((k) => !allowed.has(k));
      if (!bad.length) return;
      const list = bad.map((k) => `'${k}'`).join("、");
      push(
        sevError,
        args.start,
        args.text.length,
        name === "state"
          ? `E-STATE-ARG: @state option(s) ${list} are not supported — StateOption only supports ${[
              ...STATE_OPTION_KEYS,
            ].join(" / ")}; write the initial value / seed on the field initializer instead`
          : `E-PROP-ARG: @prop option(s) ${list} are not supported — PropOption only supports ${[
              ...PROP_OPTION_KEYS,
            ].join(" / ")}; write the default value on the field initializer instead`
      );
    });
  }

  // --- E-PROP-ASSIGN: non-model props are read-only inside the component ---
  if (opts.propAssignment) {
    const propFields = collectPropFields(text, classes);
    for (const cls of classes) {
      scanCode(text, (i) => {
        if (i < cls.bodyStart || i >= cls.bodyEnd) return;
        if (i > 0 && /[\w$]/.test(text[i - 1])) return;
        const m =
          /^this\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:>>>=|>>=|<<=|\*\*=|&&=|\|\|=|\?\?=|[+\-*/%&|^]=|=)(?![=>])/.exec(
            text.slice(i)
          );
        if (!m) return;
        // `typeof this.x` is a TYPE query, not a value reference. In a field
        // declaration the type annotation is followed by the initializer, so
        // `@state y: typeof this.data = []` matches the assignment regex while
        // nothing is actually assigned. The compiler (AST-based) accepts it, so
        // the editor must stay silent too.
        if (/\btypeof\s*$/.test(text.slice(Math.max(0, i - 32), i))) return;
        if (isInsideStaticMember(text, cls, i)) return;
        if (propModelFor(classes, propFields, cls, m[1]) !== "false") return;
        push(
          sevError,
          i,
          m[0].length,
          `E-PROP-ASSIGN: cannot assign to prop '${m[1]}' inside the component (props are one-way from the outside; use \`model: true\` or updateProps)`
        );
      });
    }
  }

  // --- this.emit(...) must match the class' @emits ------------------------
  if (opts.emitEvents) {
    scanCode(text, (i) => {
      // word-boundary: `mythis.emit` must not match
      if (i > 0 && /[\w$]/.test(text[i - 1])) return;
      if (!text.startsWith("this.emit", i)) return;
      let t = i + "this.emit".length;
      while (t < text.length && /\s/.test(text[t])) t++;
      if (text[t] !== "(") return;
      const openParen = t;
      const cls = classes.find(
        (c) => i >= c.bodyStart && i < c.bodyEnd
      );
      if (!cls) return; // not inside any class
      const allowed = collectEmitEvents(classes, cls);
      if (!allowed.size) return; // no @emits anywhere on the chain → don't police
      const arg = firstEmitArg(text, openParen);
      if (arg === undefined) return; // dynamic / empty argument — can't check
      if (arg.kind !== "string") return; // enum-member / variable refs can't be
      // statically resolved (the enum itself guards the name); they are a
      // legitimate emit form, so we don't flag them as noise.
      if (!eventDeclared(allowed, arg.value)) {
        push(
          sevWarn,
          arg.start,
          arg.length,
          `Event "${arg.value}" is not declared in the class' @emits decorator`
        );
      }
    });
  }

  return diags;
}
