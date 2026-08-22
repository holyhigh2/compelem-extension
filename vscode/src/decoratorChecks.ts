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
 *  - `this.emit(<event>, ...)` — the first argument's event name must have
 *    been declared in the class' `@emits(...)` decorator. Classes without an
 *    `@emits` decorator are not checked (avoids noise on legacy code).
 */

export interface DecoratorCheckOptions {
  decoratorUsage: boolean;
  emitEvents: boolean;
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

/**
 * Every event name a class may emit: its own `@emits` plus every ancestor's,
 * walked along the `extends` chain (any depth, cycle-safe, capped).
 */
function collectEmitEvents(classes: ClassDecl[], cls: ClassDecl): Set<string> {
  const out = new Set<string>();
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
  const rest = text.slice(i);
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

/** Parse `@emits(...)` / `@foo(...)` arguments into normalized names. */
function parseArgs(args: string): string[] {
  return args
    .split(",")
    .map((t) => t.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

/** First argument of `this.emit(` — the paren is at `openParen`. */
function firstEmitArg(
  text: string,
  openParen: number
): { value: string; start: number; length: number } | undefined {
  let j = openParen + 1;
  while (j < text.length && /\s/.test(text[j])) j++;
  const start = j;
  const m = /^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([A-Za-z_$][\w$]*))/.exec(
    text.slice(j)
  );
  if (!m) return undefined;
  return { value: m[1] ?? m[2] ?? m[3], start, length: m[0].length };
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
    const emitsRe = /@emits\s*\(([^)]*)\)/g;
    let em: RegExpExecArray | null;
    while ((em = emitsRe.exec(text)) !== null) {
      const decl = skipToDeclaration(text, em.index + em[0].length);
      const cname = classNameAt(text, decl);
      const cls = cname && classes.find((c) => c.name === cname);
      if (cls) cls.emits.push(...parseArgs(em[1]));
    }
  }

  // --- decorator placement ------------------------------------------------
  if (opts.decoratorUsage) {
    const decoRe = /@(csscope|watch|computed|emits|tag)\b/g;
    let dm: RegExpExecArray | null;
    while ((dm = decoRe.exec(text)) !== null) {
      const name = dm[1];
      // Skip past `@name` and its `(...)` argument list.
      let after = dm.index + dm[0].length;
      let t = after;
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
              after = q + 1;
              break;
            }
          }
        }
      }
      const decl = skipToDeclaration(text, after);
      const kind = targetKindAt(text, decl);

      let bad = false;
      let message = "";
      switch (name) {
        case "csscope":
          if (kind !== "static-get") {
            bad = true;
            message = "@csscope can only be used on a static getter";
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
      }
      if (bad) push(sevError, dm.index + 1, name.length, message);
    }
  }

  // --- this.emit(...) must match the class' @emits ------------------------
  if (opts.emitEvents) {
    const emitRe = /\bthis\.emit\s*\(/g;
    let xm: RegExpExecArray | null;
    while ((xm = emitRe.exec(text)) !== null) {
      const match = xm as RegExpExecArray; // narrow after the !== null test
      const openParen = match.index + match[0].length - 1;
      const cls = classes.find(
        (c) => match.index >= c.bodyStart && match.index < c.bodyEnd
      );
      if (!cls) continue; // not inside any class
      const allowed = collectEmitEvents(classes, cls);
      if (!allowed.size) continue; // no @emits anywhere on the chain → don't police
      const arg = firstEmitArg(text, openParen);
      if (arg === undefined) continue; // dynamic / empty argument — can't check
      if (!allowed.has(arg.value)) {
        push(
          sevWarn,
          arg.start,
          arg.length,
          `Event "${arg.value}" is not declared in the class' @emits decorator`
        );
      }
    }
  }

  return diags;
}
