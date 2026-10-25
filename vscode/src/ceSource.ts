/**
 * Structural analysis of a `.ce` single-file component, plus the builders for
 * the *virtual documents* that give `.ce` files real TypeScript IntelliSense.
 *
 * Background: `.ce` is a custom VS Code language (`compelem-ce`), so the
 * built-in TypeScript language service never runs on it — `<script>` got no
 * completions at all. The fix is VS Code's "request forwarding" pattern
 * (API → Embedded Languages → Request Forwarding, the same trick the built-in
 * HTML extension uses for embedded CSS/JS): keep a synthetic document whose
 * language is `typescript` / `typescriptreact`, put the interesting part of
 * the SFC into it verbatim, and ask VS Code's own language service for the
 * answer at the mapped position.
 *
 * Everything here is a pure function that imports nothing from `vscode`, so
 * `scripts/probe-ce-source.mjs` can assert it from plain Node.
 */

import {
  findCeSections,
  findInterpolations,
  skipJsBraces,
  type CeSection,
  type TemplateRange,
} from "./htmlParser";
import { parseSfc, resolveStyleGroups } from "./vendor/parser";

/** Language ids we can forward to. */
export type EmbeddedLanguage = "typescript" | "typescriptreact" | "css";

/** Which slice of a `.ce` file a virtual document carries. */
export type VirtualKind =
  | "script"
  | "template"
  | "style"
  | "cssvar"
  // Body-only documents used for *formatting*: they hold just the section body
  // at column 0 and are never offset-mapped back (see `formatSectionBody`).
  | "fmt-script"
  | "fmt-style";

/**
 * Maps a range of the *source* document onto the same text inside a virtual
 * document. The copied text is verbatim, so offset arithmetic is exact —
 * `origStart + n` is always `virtStart + n` for `0 <= n <= length`.
 */
export interface Anchor {
  origStart: number;
  virtStart: number;
  /** Number of source characters covered by this anchor. */
  length: number;
}

export interface VirtualDoc {
  content: string;
  languageId: EmbeddedLanguage;
  /**
   * Anchors, ordered by `origStart`. A request outside every anchor cannot be
   * forwarded and must fall back to the local (regex based) providers.
   */
  anchors: Anchor[];
}

/** True for a document that should be routed through the SFC path. */
export function isCeLike(text: string, languageId: string): boolean {
  return languageId === "compelem-ce" || /<template\b[^>]*>/.test(text);
}

// ---------------------------------------------------------------------------
// text surgery
// ---------------------------------------------------------------------------

/**
 * Replace every character outside `keep` with a space, **keeping newlines**.
 *
 * This is the trick that makes position mapping unnecessary: because the
 * result has exactly the same length and the same line breaks as the input,
 * an offset (and therefore a line/column pair) means the same thing in both
 * documents.
 */
export function blankOutside(text: string, keep: TemplateRange[]): string {
  const ranges = [...keep]
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const out: string[] = new Array(text.length);
  let ri = 0;
  for (let i = 0; i < text.length; i++) {
    while (ri < ranges.length && i >= ranges[ri].end) ri++;
    const inside =
      ri < ranges.length && i >= ranges[ri].start && i < ranges[ri].end;
    const c = text[i];
    out[i] = inside || c === "\n" || c === "\r" ? c : " ";
  }
  return out.join("");
}

const RESERVED = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "let",
  "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "undefined", "var", "void", "while", "with", "yield", "await",
  "interface", "type", "namespace", "declare", "as", "of", "static",
]);

/**
 * `this.` members of the SFC class, extracted from the `<script>` section.
 *
 * This is a *fallback* — the primary path forwards the request to the real
 * TypeScript language service. It still matters because the class body is the
 * only place a purely local provider can read.
 *
 * Two bugs of the original regex implementation are fixed here:
 *  - `@state count = 0;` was never matched: the pattern required a newline
 *    between the decorator and the name, but `[^;]*?` could not cross the `;`
 *    that ends the very same line. The decorated pass therefore always came
 *    back empty and everything hung off the plain-field pass.
 *  - methods and `get` / `set` accessors were skipped entirely (they have no
 *    `=`), so `this.someMethod` was never offered.
 */
export function extractThisFields(text: string): string[] {
  const script = findCeSections(text).find((s) => s.name === "script");
  if (!script) return [];
  const src = text.slice(script.contentStart, script.contentEnd);

  const fields: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined): void => {
    if (!name || seen.has(name) || RESERVED.has(name)) return;
    seen.add(name);
    fields.push(name);
  };

  const MODIFIERS =
    "(?:(?:public|private|protected|readonly|static|declare|override|abstract)\\s+)*";
  const MEMBER_RE = new RegExp(
    `^\\s*${MODIFIERS}(?:get\\s+|set\\s+)?([A-Za-z_$][\\w$]*)\\s*(?:[?!]|:|\\s*=|<|\\()`
  );
  const DECORATED_RE = /@(?:state|prop|computed)\b/;
  const NEXT_LINE_RE = new RegExp(
    `^\\s*${MODIFIERS}(?:get\\s+|set\\s+)?([A-Za-z_$][\\w$]*)`
  );

  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const deco = DECORATED_RE.exec(line);
    if (deco) {
      const rest = line.slice(deco.index + deco[0].length);
      const same = /^\s*(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)/.exec(rest);
      if (same) {
        add(same[1]);
      } else {
        // `@computed` on its own line, declaration on the next one.
        add(NEXT_LINE_RE.exec(lines[i + 1] ?? "")?.[1]);
      }
      continue;
    }
    add(MEMBER_RE.exec(line)?.[1]);
  }
  return fields;
}

// ---------------------------------------------------------------------------
// class body
// ---------------------------------------------------------------------------

export interface ClassBody {
  /** Name of the SFC class (`class MyCounter`). */
  name: string;
  /** Offset of the class' opening `{`. */
  open: number;
  /** Offset of the class' matching `}`. */
  close: number;
}

/**
 * Locate the SFC class' body inside the `<script>` section. Returns undefined
 * when the script has no class yet (e.g. an empty file being typed).
 */
export function findCeClass(
  text: string,
  script?: CeSection
): ClassBody | undefined {
  const sec = script ?? findCeSections(text).find((s) => s.name === "script");
  if (!sec) return undefined;
  const src = text.slice(sec.contentStart, sec.contentEnd);
  const m = /\bclass\s+([A-Za-z_$][\w$]*)[^{;]*\{/.exec(src);
  if (!m) return undefined;
  const open = sec.contentStart + m.index + m[0].length - 1;
  const close = skipJsBraces(text, open) - 1;
  if (close <= open || text[close] !== "}") return undefined;
  return { name: m[1], open, close };
}

// ---------------------------------------------------------------------------
// virtual documents
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// module specifiers
// ---------------------------------------------------------------------------

/**
 * Absolute-path resolver injected by `embedded.ts` — see `moduleResolver.ts`
 * for the measurements behind it.
 *
 * It is *injected* rather than imported so this module keeps importing nothing
 * from `vscode` **and** nothing from the file system: that is what lets
 * `scripts/probe-ce-source.mjs` assert the rewriting from plain Node with a
 * stub resolver.
 */
export type SpecResolver = (specifier: string) => string | undefined;

/** A quoted module specifier found inside the `<script>` body. */
interface Specifier {
  /** Offset of the opening quote. */
  quote: number;
  /** Offset just past the closing quote. */
  end: number;
  /** The quote character (`'` or `"`), so a rewrite can keep it. */
  quoteChar: string;
  /** The specifier text between the quotes. */
  value: string;
}

/**
 * The statement shapes that can carry a module specifier. The `import` /
 * `export` forms are anchored at the start of a line so a string literal that
 * merely *mentions* `from '…'` is never rewritten; the call forms are matched
 * anywhere because nothing else in a script looks like them.
 *
 * Group 1 is the quoted literal, which must be the last thing the pattern
 * consumes apart from `trailing` closing characters; group 2 is the quote
 * character and group 3 the specifier text itself.
 */
const SPECIFIER_PATTERNS: readonly { re: RegExp; trailing: number }[] = [
  {
    re: /^[ \t]*(?:import|export)\b[^;]{0,400}?\bfrom\s*((['"])([^'"\n]+)\2)/gm,
    trailing: 0,
  },
  { re: /^[ \t]*import\s*((['"])([^'"\n]+)\2)/gm, trailing: 0 },
  { re: /\bimport\s*\(\s*((['"])([^'"\n]+)\2)\s*\)/g, trailing: 1 },
  { re: /\brequire\s*\(\s*((['"])([^'"\n]+)\2)\s*\)/g, trailing: 1 },
];

/** Every specifier written in `text`, in source order. */
function findSpecifiers(text: string): Specifier[] {
  const found: Specifier[] = [];
  for (const { re, trailing } of SPECIFIER_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const literal = m[1];
      const quote = m.index + m[0].length - trailing - literal.length;
      found.push({
        quote,
        end: quote + literal.length,
        quoteChar: m[2],
        value: m[3],
      });
    }
  }
  found.sort((a, b) => a.quote - b.quote);
  // The patterns overlap on purpose — `import { x } from 'y'` is matched by
  // both import forms — so the earliest hit wins and the rest are dropped.
  const out: Specifier[] = [];
  let lastEnd = -1;
  for (const s of found) {
    if (s.quote < lastEnd) continue;
    out.push(s);
    lastEnd = s.end;
  }
  return out;
}

/** A chunk of the virtual document. `origStart` anchors it to the source. */
interface Piece {
  text: string;
  /** Source offset the piece was copied from; undefined for synthesized code. */
  origStart: number | undefined;
}

/** The `<script>` body as pieces, with every resolvable specifier absolute. */
function scriptPieces(
  text: string,
  script: CeSection,
  resolve?: SpecResolver
): Piece[] {
  const pieces: Piece[] = [];
  const copy = (start: number, end: number): void => {
    if (end > start) pieces.push({ text: text.slice(start, end), origStart: start });
  };

  let cursor = script.contentStart;
  if (resolve) {
    for (const spec of findSpecifiers(text)) {
      if (spec.quote < script.contentStart || spec.end > script.contentEnd) continue;
      const absolute = resolve(spec.value);
      if (!absolute || absolute === spec.value) continue;
      copy(cursor, spec.quote);
      // Keep the original quotes: the replacement lands inside a string
      // literal, and a bare `from C:/…;` is a syntax error that would break
      // every feature downstream, not just resolution.
      pieces.push({
        text: spec.quoteChar + absolute + spec.quoteChar,
        origStart: undefined,
      });
      cursor = spec.end;
    }
  }
  copy(cursor, script.contentEnd);
  return pieces;
}

/**
 * Split the pieces at `at`. The source character *at* `at` goes to the second
 * half: with an injection in front of it, it really did move.
 */
function splitPieces(
  pieces: readonly Piece[],
  at: number
): { before: Piece[]; after: Piece[] } {
  const before: Piece[] = [];
  const after: Piece[] = [];
  for (const p of pieces) {
    const start = p.origStart;
    if (start === undefined) {
      before.push(p);
      continue;
    }
    if (at <= start) {
      after.push(p);
      continue;
    }
    if (at >= start + p.text.length) {
      before.push(p);
      continue;
    }
    const cut = at - start;
    before.push({ text: p.text.slice(0, cut), origStart: start });
    after.push({ text: p.text.slice(cut), origStart: start + cut });
  }
  return { before, after };
}

/**
 * Compose one virtual document.
 *
 * Everything outside the `<script>` body is blanked (same length, same line
 * breaks, so offsets outside the body stay meaningless-but-harmless), the body
 * is copied piece by piece, and `inject` — the template / cssvar probe
 * functions — is spliced in at `injectAt`.
 *
 * `injectAt` is a *source* offset; the returned `injectVirtStart` is where the
 * injected code actually landed in the **virtual** document. The two are not
 * the same number: a rewritten module specifier before the injection point
 * makes the body longer, so the injected block slides right. Callers that
 * build probe anchors must offset from `injectVirtStart`, never from
 * `injectAt` (that mistake silently mis-mapped every template / `<cssvar>`
 * request the moment specifier rewriting was introduced).
 *
 * Anchor order is load-bearing: when there is an injection, the pieces *after*
 * it are registered first, so a source offset exactly at `injectAt` maps to
 * where the character actually ended up instead of to the first character of
 * the injected code.
 */
function composeVirtual(
  text: string,
  script: CeSection,
  resolve: SpecResolver | undefined,
  inject?: { at: number; code: string }
): { content: string; anchors: Anchor[]; injectVirtStart?: number } {
  const blanked = blankOutside(text, [
    { start: script.contentStart, end: script.contentEnd },
  ]);
  const pieces = scriptPieces(text, script, resolve);
  const prefix = blanked.slice(0, script.contentStart);
  const suffix = blanked.slice(script.contentEnd);
  const anchors: Anchor[] = [];
  const anchor = (piece: Piece, virtStart: number): void => {
    if (piece.origStart === undefined || !piece.text.length) return;
    anchors.push({
      origStart: piece.origStart,
      virtStart,
      length: piece.text.length,
    });
  };

  if (!inject) {
    let content = prefix;
    let virt = script.contentStart;
    for (const piece of pieces) {
      content += piece.text;
      anchor(piece, virt);
      virt += piece.text.length;
    }
    return { content: content + suffix, anchors };
  }

  const at = Math.max(script.contentStart, Math.min(inject.at, script.contentEnd));
  const { before, after } = splitPieces(pieces, at);
  const beforeLength = before.reduce((n, p) => n + p.text.length, 0);
  const injectVirtStart = script.contentStart + beforeLength;
  /**
   * The injection is written with `\n`, but a CRLF source would then hold a lone
   * `\n` — and the editor's text model normalises that to `\r\n` when the
   * virtual document is created, adding one character. Every anchor after this
   * point (and the injected region itself) would be off by one. Matching the
   * source's ending keeps the anchors exact.
   */
  const injected = text.includes("\r\n")
    ? inject.code.replace(/\r?\n/g, "\r\n")
    : inject.code;
  const content =
    prefix +
    before.map((p) => p.text).join("") +
    injected +
    after.map((p) => p.text).join("") +
    suffix;

  let virt = injectVirtStart + injected.length;
  for (const piece of after) {
    anchor(piece, virt);
    virt += piece.text.length;
  }
  virt = script.contentStart;
  for (const piece of before) {
    anchor(piece, virt);
    virt += piece.text.length;
  }
  return { content, anchors, injectVirtStart };
}

/**
 * `<script>` body as a standalone TypeScript document. Everything outside the
 * section is blanked, so line/column (and therefore every offset) is identical
 * to the source document.
 *
 * Module specifiers are rewritten to absolute paths when `resolve` knows them
 * — without that, a bare `import … from 'compelem'` cannot be resolved by the
 * language service at all (see `moduleResolver.ts`), which degrades hover and
 * Go to Definition for every imported symbol to "this is an import".
 */
export function buildScriptVirtual(
  text: string,
  resolve?: SpecResolver
): VirtualDoc | undefined {
  const script = findCeSections(text).find((s) => s.name === "script");
  if (!script || script.contentEnd <= script.contentStart) return undefined;
  const decls = styleConstDeclarations(text, script);
  const { content, anchors } = composeVirtual(
    text,
    script,
    resolve,
    decls ? { at: script.contentEnd, code: decls } : undefined
  );
  return { content, languageId: "typescript", anchors };
}

/**
 * `declare const __ceStyle: any;` for the `<style>` constants the body actually
 * references.
 *
 * The documented way to compose a `<style>` sheet with a shared module sheet is
 * to write only the shared sheets — the plugin contributes the local block from
 * a second getter on the same scope (see `codegen.ts`, which is why
 * `static get css() { return [formStyleSheet, inputStyleSheet] }` works and no
 * `__ceStyle` appears anywhere in the source).
 *
 * Referencing the constant is still legal, though, and it is the only way to
 * place the local block *before* a shared one, or to reach a group renamed with
 * `<style name="…">`. In that case the author has written a name that no
 * declaration in the file introduces — the constant is created at transform
 * time — so the language service answers `Cannot find name` on code the build
 * accepts. This injection exists for exactly that shape, and only when the name
 * is actually used: a file that never mentions it gets no synthetic declaration.
 *
 * Injected at the *end* of the body (`composeVirtual` clips `at` to
 * `contentEnd`), so every existing anchor keeps its virtual offset and only the
 * trailing region grows — no mapping arithmetic to get wrong.
 *
 * Deliberately `any`, not `CssTemplate`: `CssTemplate` is not exported by every
 * compelem version a user may have installed, and a wrong type name here would
 * trade one red squiggle for a `Module has no exported member` on the injected
 * line. The constant is an implementation detail; nothing is gained by typing
 * it more precisely than the author's own getter needs.
 */
function styleConstDeclarations(text: string, script: CeSection): string {
  let names: string[];
  try {
    names = resolveStyleGroups(parseSfc(text)).map((g) => g.name);
  } catch {
    // A malformed file already fails the shape rules — do not pile a parse
    // error of our own on top of it.
    return "";
  }
  const body = text.slice(script.contentStart, script.contentEnd);
  const needed = names.filter(
    (name) =>
      // Referenced as an identifier…
      new RegExp(`(^|[^\\w$])${name}(?![\\w$])`).test(body) &&
      // …and not declared by the author (`<style name="x">` + their own const).
      !new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`).test(body)
  );
  if (!needed.length) return "";
  return "\n" + needed.map((name) => `declare const ${name}: any;`).join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// synthetic members
// ---------------------------------------------------------------------------

/**
 * Names of the members `buildTemplateVirtual` injects next to the SFC class.
 *
 * They are *implementation detail*: the user never writes them. Keeping them in
 * one place means the injection (here) and the completion filter
 * (`embedded.ts`) can never drift apart.
 */
export function exprMemberName(index: number): string {
  return `__ce_expr_${index}__`;
}


/** True for a synthetic member name injected by `buildTemplateVirtual`. */
export function isSyntheticMember(name: string | undefined): boolean {
  return !!name && /^__ce_expr_\d+__$/.test(name);
}

/** A `{ ... }` / `${ ... }` region plus the offsets of the expression inside it. */
interface ExprRegion {
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

/**
 * Every `${ ... }` expression in a `<template>` body.
 *
 * A `.ce` template has a single flavour, so one scan is enough. Note the
 * directive form `@click="${this.inc}"`: the interpolation sits *inside a
 * quoted attribute*, which is why the scan runs over the raw text rather than
 * over tokenized attributes.
 */
function findTemplateExprs(text: string, template: CeSection): ExprRegion[] {
  const out: ExprRegion[] = [];
  for (const e of findInterpolations(text, {
    start: template.contentStart,
    end: template.contentEnd,
  })) {
    const innerStart = e.start + 2; // skip `${`
    const innerEnd = Math.max(innerStart, e.end - 1); // drop `}`
    out.push({ start: e.start, end: e.end, innerStart, innerEnd });
  }
  return out;
}

/**
 * `<template>` as a TypeScript document.
 *
 * The interesting text has to be reachable from `this`, so the template is
 * injected next to the SFC class as synthetic *module-level functions* with an
 * explicit `this` parameter:
 *
 *  - **`html` flavour** — one function per `${ ... }` expression, holding the
 *    expression verbatim (`function __ce_expr_7__(this: C) { return (this.count); }`).
 *    A caret inside `${ … }` maps here, which is what makes `this.` complete
 *    through the real language service instead of a regex.
 *
 * They are module functions, **not class members**, and that is load-bearing:
 * a class member named `__ce_expr_0__` would be a perfectly ordinary member of
 * the class, so the language service would offer it in every `this.`
 * completion list inside the template. `function f(this: C) {}` gets the same
 * typings without ever becoming part of the class — hence the injection point
 * is *after* the class' closing brace.
 *
 * The `<script>` section is kept (so the class exists and `extends` resolves)
 * and everything else is blanked. Injection shifts offsets, which is why the
 * result carries `anchors` instead of relying on identity mapping.
 */
export function buildTemplateVirtual(
  text: string,
  resolve?: SpecResolver
): VirtualDoc | undefined {
  const sections = findCeSections(text);
  const template = sections.find((s) => s.name === "template");
  const script = sections.find((s) => s.name === "script");
  if (!template || !script) return undefined;
  const cls = findCeClass(text, script);
  if (!cls) return undefined;

  const injectAt = cls.close + 1;
  // Anchors are collected *relative* to the injected block: its absolute
  // virtual position is only known once `composeVirtual` has laid the body out
  // (a rewritten specifier shifts it). See `composeVirtual`.
  const probeAnchors: { relStart: number; origStart: number; length: number }[] =
    [];
  let code = "\n";

  // Track 1 — probe functions (registered first so they win the offset lookup).
  for (const [i, e] of findTemplateExprs(text, template).entries()) {
    const inner = text.slice(e.innerStart, e.innerEnd);
    const head = `  function ${exprMemberName(i)}(this: ${cls.name}) { return (`;
    probeAnchors.push({
      relStart: code.length + head.length,
      origStart: e.innerStart,
      length: inner.length,
    });
    code += `${head}${inner}); }\n`;
  }
  if (!probeAnchors.length) return undefined;

  // The `<script>` body is copied on either side of the injection point, so
  // its pieces keep identity anchors — see `composeVirtual`.
  const composed = composeVirtual(text, script, resolve, { at: injectAt, code });
  const base = composed.injectVirtStart ?? injectAt;
  const anchors: Anchor[] = probeAnchors.map((a) => ({
    origStart: a.origStart,
    virtStart: base + a.relStart,
    length: a.length,
  }));

  return {
    content: composed.content,
    languageId: "typescript",
    // The probe functions go first so they win the offset lookup at their own
    // source positions (they live *outside* the `<script>` body).
    anchors: [...anchors, ...composed.anchors],
  };
}

/**
 * `<style>` body as a standalone CSS document. Identity mapping, like the
 * script virtual — it exists so the CSS formatter (and `var(--x)` completion)
 * can be borrowed for the section.
 */
export function buildStyleVirtual(text: string): VirtualDoc | undefined {
  const style = findCeSections(text).find((s) => s.name === "style");
  if (!style || style.contentEnd <= style.contentStart) return undefined;
  return {
    content: blankOutside(text, [
      { start: style.contentStart, end: style.contentEnd },
    ]),
    languageId: "css",
    anchors: [
      {
        origStart: style.contentStart,
        virtStart: style.contentStart,
        length: style.contentEnd - style.contentStart,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// <cssvar> section
// ---------------------------------------------------------------------------

/** A `key: value;` entry of a `<cssvar>` block, reduced to its value's range. */
interface CssvarEntry {
  valueStart: number;
  valueEnd: number;
}

/**
 * Value ranges of one `<cssvar>` block.
 *
 * The rules deliberately mirror the SFC plugin's own compiler
 * (`vite-plugin-compelem-sfc` → `cssvar-compiler.ts`): whatever the plugin
 * drops must not produce a probe here, or the editor and the build would
 * disagree about which lines are live.
 *  - the key must be a JS identifier, so `bg-color:` / `--x:` are **silently
 *    dropped** by the plugin (write camelCase — it is converted to kebab-case
 *    for you);
 *  - blank lines and `//` / `/*` comment lines are skipped;
 *  - the trailing `;` is optional on the last entry.
 */
function findCssvarEntries(text: string, section: CeSection): CssvarEntry[] {
  const out: CssvarEntry[] = [];
  let pos = section.contentStart;
  while (pos < section.contentEnd) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0 || nl > section.contentEnd) nl = section.contentEnd;
    const line = text.slice(pos, nl);
    const base = pos;
    pos = nl + 1;

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) continue;

    let i = 0;
    while (i < line.length && /\s/.test(line[i])) i++;
    const keyStart = i;
    while (i < line.length && /[a-zA-Z0-9_$]/.test(line[i])) i++;
    const key = line.slice(keyStart, i);
    while (i < line.length && /\s/.test(line[i])) i++;
    if (line[i] !== ":" || !/^[a-zA-Z_$][\w$]*$/.test(key)) continue;

    const afterColon = i + 1;
    const withoutSemi = line.slice(afterColon).trimEnd().replace(/;$/, "");
    const leading = withoutSemi.length - withoutSemi.trimStart().length;
    const body = withoutSemi.trim();
    if (!body) continue;

    const valueStart = base + afterColon + leading;
    out.push({ valueStart, valueEnd: valueStart + body.length });
  }
  return out;
}

/**
 * `<cssvar>` body as a TypeScript document.
 *
 * Same trick as the template: every value expression is wrapped in a
 * module-level `function __ce_expr_i__(this: Cls) { return (value); }` injected
 * *after* the class' closing brace. That is what makes `this.count` inside a
 * `<cssvar>` block resolve through the real language service instead of the
 * regex fallback — and because the wrappers are not class members, they can
 * never appear in a `this.` completion list (see `buildTemplateVirtual`).
 *
 * The wrappers reuse `exprMemberName` / `isSyntheticMember`: this is a separate
 * document from the template one (its own `kind`, hence its own URI), so the
 * two index sequences never collide and the completion filter needs no change.
 *
 * Requires an SFC class, since `this` needs a type to point at. Without one we
 * return undefined and the caller falls back to the regex path.
 */
export function buildCssvarVirtual(
  text: string,
  resolve?: SpecResolver
): VirtualDoc | undefined {
  const sections = findCeSections(text);
  const script = sections.find((s) => s.name === "script");
  if (!script) return undefined;
  const cls = findCeClass(text, script);
  if (!cls) return undefined;

  const entries = sections
    .filter((s) => s.name === "cssvar")
    .flatMap((s) => findCssvarEntries(text, s));
  if (!entries.length) return undefined;

  const injectAt = cls.close + 1;
  // Relative anchors, for the same reason as in `buildTemplateVirtual`: the
  // absolute virtual position of the injected block depends on how much the
  // specifier rewrite grew the script body.
  const probeAnchors: { relStart: number; origStart: number; length: number }[] =
    [];
  let code = "\n";

  for (const [i, e] of entries.entries()) {
    const value = text.slice(e.valueStart, e.valueEnd);
    const head = `  function ${exprMemberName(i)}(this: ${cls.name}) { return (`;
    probeAnchors.push({
      relStart: code.length + head.length,
      origStart: e.valueStart,
      length: value.length,
    });
    code += `${head}${value}); }\n`;
  }
  const composed = composeVirtual(text, script, resolve, { at: injectAt, code });
  const base = composed.injectVirtStart ?? injectAt;
  const anchors: Anchor[] = probeAnchors.map((a) => ({
    origStart: a.origStart,
    virtStart: base + a.relStart,
    length: a.length,
  }));

  return {
    content: composed.content,
    languageId: "typescript",
    anchors: [...anchors, ...composed.anchors],
  };
}

export function buildVirtual(
  text: string,
  kind: VirtualKind,
  resolve?: SpecResolver
): VirtualDoc | undefined {
  switch (kind) {
    case "script":
      return buildScriptVirtual(text, resolve);
    case "style":
      return buildStyleVirtual(text);
    case "cssvar":
      return buildCssvarVirtual(text, resolve);
    case "fmt-script":
    case "fmt-style":
      // Body-only formatting documents are built inline by
      // `embedded.formatSectionBody` — they depend on one section body, not on
      // the whole file, so there is nothing to derive from `text` here.
      return undefined;
    default:
      return buildTemplateVirtual(text, resolve);
  }
}

// ---------------------------------------------------------------------------
// request targeting
// ---------------------------------------------------------------------------

/** The section whose *body* contains `offset`, if any. */
export function sectionAt(text: string, offset: number): CeSection | undefined {
  return findCeSections(text).find(
    (s) => offset >= s.contentStart && offset <= s.contentEnd
  );
}

/**
 * True when `offset` sits inside a template *expression* — the only place in a
 * `<template>` where an answer from the language service means anything.
 * Outside an expression the body is markup, and TypeScript would answer with
 * nonsense.
 */
export function insideTemplateExpression(
  text: string,
  section: CeSection,
  offset: number
): boolean {
  if (section.name !== "template") return false;
  const region = { start: section.contentStart, end: section.contentEnd };
  const inside = (e: { start: number; end: number }): boolean =>
    offset > e.start && offset <= e.end - 1;

  for (const e of findInterpolations(text, region)) {
    if (inside(e)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// position mapping
// ---------------------------------------------------------------------------

/**
 * Translate a source offset into a virtual-document offset, or undefined when
 * the offset is not covered by any anchor (caller must then fall back).
 */
export function mapToVirtual(
  anchors: readonly Anchor[],
  origOffset: number
): number | undefined {
  for (const a of anchors) {
    if (origOffset >= a.origStart && origOffset <= a.origStart + a.length) {
      return a.virtStart + (origOffset - a.origStart);
    }
  }
  return undefined;
}

/**
 * Inverse of `mapToVirtual` — used to bring completion ranges and formatting
 * edits produced inside the virtual document back into source coordinates.
 * Returns undefined when the offset falls outside every anchor, in which case
 * the caller must drop the item rather than place it at a wrong position.
 */
export function mapFromVirtual(
  anchors: readonly Anchor[],
  virtOffset: number
): number | undefined {
  for (const a of anchors) {
    if (virtOffset >= a.virtStart && virtOffset <= a.virtStart + a.length) {
      return a.origStart + (virtOffset - a.virtStart);
    }
  }
  return undefined;
}
