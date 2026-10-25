import * as vscode from "vscode";
import { getConfig } from "./config";
import {
  findAllTemplateRanges,
  findCeSections,
  findInnermostTemplateRange,
  tokenizeTags,
} from "./htmlParser";
import { forwardDefinition } from "./embedded";
import { componentIndex } from "./componentIndex";
import { escapeRegExp } from "./utils";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract the identifier currently under a document offset. */
function wordAt(
  text: string,
  offset: number
): { word: string; start: number; end: number } | undefined {
  const re = /[A-Za-z_$][\w$]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (offset >= m.index && offset <= m.index + m[0].length) {
      return { word: m[0], start: m.index, end: m.index + m[0].length };
    }
  }
  return undefined;
}

/**
 * Extract a hyphenated class-name token (e.g. `ce-form-select`) that covers
 * the given offset.  Unlike `wordAt`, this treats `-` as part of the token
 * when it appears between word characters.
 */
function classNameTokenAt(
  text: string,
  offset: number
): { word: string; start: number; end: number } | undefined {
  const re = /[A-Za-z_$][\w$]*(?:-[\w$]+)*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (offset >= m.index && offset <= m.index + m[0].length) {
      return { word: m[0], start: m.index, end: m.index + m[0].length };
    }
  }
  return undefined;
}

/** Locate a class member (this.xxx) definition inside the current document. */
function findMember(
  doc: vscode.TextDocument,
  ident: string
): vscode.Location[] | undefined {
  const text = doc.getText();
  const lines = text.split(/\r?\n/);
  const i = escapeRegExp(ident);

  // #private fields
  const privRe = new RegExp("#" + i + "\\b");
  const priv = privRe.exec(text);
  if (priv) {
    return [new vscode.Location(doc.uri, doc.positionAt(priv.index))];
  }

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const decl = new RegExp(
      "(?:^|[\\s;])(?:readonly\\s+|public\\s+|private\\s+|protected\\s+|declare\\s+|static\\s+)*(?:get\\s+|set\\s+)?#?" +
        i +
        "\\s*!?\\s*[=(:]"
    );
    if (decl.test(line)) {
      const idx = line.search(new RegExp("#?" + i + "\\b"));
      if (idx >= 0) {
        return [
          new vscode.Location(
            doc.uri,
            new vscode.Position(li, Math.max(0, idx))
          ),
        ];
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// CSS class extraction from local `css` / `styleSheet` / `insertStyleSheet`
// template literals
// ---------------------------------------------------------------------------

/** Tagged-template identifiers that define CSS class names. */
const CSS_TEMPLATE_TAGS = new Set(["css", "styleSheet", "insertStyleSheet"]);

/**
 * Parse CSS text and extract every `.className` selector together with its
 * offset inside the original document.  Handles strings, comments,
 * `${...}` interpolations and at-rules correctly.
 */
function extractCssClassNames(
  cssText: string,
  baseOffset: number
): { name: string; offset: number }[] {
  const results: { name: string; offset: number }[] = [];
  let i = 0;
  while (i < cssText.length) {
    const c = cssText[i];
    const n = cssText[i + 1];

    // Skip single-line comments
    if (c === "/" && n === "/") {
      while (i < cssText.length && cssText[i] !== "\n") i++;
      continue;
    }
    // Skip block comments
    if (c === "/" && n === "*") {
      i += 2;
      while (i < cssText.length - 1) {
        if (cssText[i] === "*" && cssText[i + 1] === "/") {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }
    // Skip strings
    if (c === '"' || c === "'") {
      i++;
      while (i < cssText.length && cssText[i] !== c) {
        if (cssText[i] === "\\") i++;
        i++;
      }
      i++; // skip closing quote
      continue;
    }
    // Skip template interpolations ${...}
    if (c === "$" && n === "{") {
      let depth = 1;
      i += 2;
      while (i < cssText.length && depth > 0) {
        if (cssText[i] === "{") depth++;
        else if (cssText[i] === "}") depth--;
        i++;
      }
      continue;
    }
    // Detect .className selector
    if (c === ".") {
      const nameStart = i + 1;
      let j = nameStart;
      // First char must be a valid identifier start (or hyphen for utility classes)
      if (j < cssText.length && /[-\w$]/.test(cssText[j])) {
        // Allow leading hyphen then word chars
        if (cssText[j] === "-") j++;
        while (j < cssText.length && /[\w$]/.test(cssText[j])) j++;
        // Allow hyphenated segments: .foo-bar-baz
        while (j < cssText.length && cssText[j] === "-") {
          let k = j + 1;
          while (k < cssText.length && /[\w$]/.test(cssText[k])) k++;
          if (k > j + 1) {
            j = k;
          } else {
            break;
          }
        }
        if (j > nameStart) {
          const name = cssText.slice(nameStart, j);
          // Only emit when followed by a selector delimiter (space, {, :, ., >, +, ~)
          // or end-of-text — this prevents matching partial tokens in property values.
          const next = j < cssText.length ? cssText[j] : "";
          if (/[{ :,.\>+~;]/.test(next) || j === cssText.length) {
            results.push({ name, offset: baseOffset + i });
          }
        }
      }
    }
    i++;
  }
  return results;
}

/**
 * Find every CSS class name defined *inside this document* — first in
 * `css` / `styleSheet` / `insertStyleSheet` template literals (`h\`\`` flavour),
 * then in the `<style>` section(s) of a `.ce` SFC.
 */
function findLocalCssClasses(
  doc: vscode.TextDocument
): Map<string, vscode.Location[]> {
  const text = doc.getText();
  const map = new Map<string, vscode.Location[]>();
  // Locations point at the class *name* (one past the `.`).
  const add = (name: string, offset: number): void => {
    const loc = new vscode.Location(doc.uri, doc.positionAt(offset + 1));
    const arr = map.get(name) || [];
    arr.push(loc);
    map.set(name, arr);
  };

  // --- 1. h`` flavour: tagged CSS template literals ------------------------
  for (const range of findAllTemplateRanges(text)) {
    // Check if the backtick is preceded by a CSS template tag identifier.
    // Look backwards from range.start - 1 (the backtick position is at
    // range.start - 1 in the document).
    const btIdx = range.start - 1;
    if (btIdx < 0) continue;
    // Scan backwards to find the identifier
    let k = btIdx - 1;
    while (k >= 0 && /[\w$]/.test(text[k])) k--;
    const ident = text.slice(k + 1, btIdx);
    if (!CSS_TEMPLATE_TAGS.has(ident)) continue;

    const cssText = text.slice(range.start, range.end);
    for (const cls of extractCssClassNames(cssText, range.start)) {
      add(cls.name, cls.offset);
    }
  }

  // --- 2. `.ce` flavour: the SFC's own `<style>` section(s) ----------------
  // Those are plain CSS text, not backtick templates, so pass 1 never sees
  // them. Without this pass Ctrl+click on `class="counter"` inside the SFC's
  // own `<template>` went nowhere, even though the `.counter` rule sits in the
  // very same file.
  for (const sec of findCeSections(text)) {
    if (sec.name !== "style") continue;
    const cssText = text.slice(sec.contentStart, sec.contentEnd);
    for (const cls of extractCssClassNames(cssText, sec.contentStart)) {
      add(cls.name, cls.offset);
    }
  }

  return map;
}

// ---------------------------------------------------------------------------
// CSS class search in external style files
// ---------------------------------------------------------------------------

/**
 * Search workspace style files for a `.className` selector using exact
 * whole-word matching (e.g. `.ce-form-select` matches only that exact
 * selector, not `.select` alone).
 *
 * `.ce` files are included: an SFC carries its styles in its own `<style>`
 * section, so a class used in *another* component's template is normally
 * defined in a `.ce` file and nowhere else.
 */
async function findCssClassInFiles(
  className: string
): Promise<vscode.Location[] | undefined> {
  const uris = await vscode.workspace.findFiles(
    "**/*.{scss,css,less,ce}",
    "**/node_modules/**",
    2000
  );
  const out: vscode.Location[] = [];
  // Use \b word boundary that respects hyphens — we match the full className
  // after a dot, followed by a word-boundary or selector delimiter.
  const re = new RegExp(
    "\\." + escapeRegExp(className) + "(?=[\\s{,:>+~;.\\[]|$)",
    "g"
  );
  for (const u of uris) {
    try {
      const data = await vscode.workspace.fs.readFile(u);
      const text = Buffer.from(data).toString("utf8");
      const starts = [0];
      for (let k = 0; k < text.length; k++)
        if (text[k] === "\n") starts.push(k + 1);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (starts[mid] <= m.index) lo = mid;
          else hi = mid - 1;
        }
        out.push(
          new vscode.Location(
            u,
            new vscode.Position(lo, m.index + 1 - starts[lo])
          )
        );
        if (out.length >= 20) return out;
      }
    } catch {
      /* ignore */
    }
  }
  return out.length ? out : undefined;
}

// ---------------------------------------------------------------------------
// Combined CSS class lookup (local first, then external)
// ---------------------------------------------------------------------------

/**
 * Look up a CSS class name: first in local `css`/`styleSheet`/`insertStyleSheet`
 * templates, then in external `.scss`/`.css`/`.less` files.
 */
async function findCssClass(
  doc: vscode.TextDocument,
  className: string
): Promise<vscode.Location[] | undefined> {
  const local = findLocalCssClasses(doc);
  const localDefs = local.get(className);
  if (localDefs && localDefs.length) return localDefs;
  return findCssClassInFiles(className);
}

// ---------------------------------------------------------------------------
// Detect class attribute context
// ---------------------------------------------------------------------------

interface ClassAttrResult {
  /** The full class name token under the cursor (hyphenated). */
  className: string;
  /** Start offset of the class name in the document. */
  start: number;
  /** End offset of the class name in the document. */
  end: number;
}

/**
 * If `offset` is inside a `class="..."` attribute value on a tag, extract
 * the full class-name token under the cursor.  The class value may contain
 * multiple space-separated class names; we return only the one under the
 * cursor.
 */
function classInAttribute(
  tag: { attrs: { key: string; value: string; valueStart: number; end: number }[] },
  text: string,
  offset: number
): ClassAttrResult | undefined {
  for (const a of tag.attrs) {
    if (a.key !== "class") continue;
    if (offset < a.valueStart || offset >= a.end) continue;
    // Extract the hyphenated token under the cursor
    const token = classNameTokenAt(text, offset);
    if (token) {
      return { className: token.word, start: token.start, end: token.end };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Detect classes() directive key context
// ---------------------------------------------------------------------------

interface ClassesKeyResult {
  /** The string/identifier key under the cursor. */
  key: string;
  /** Start offset of the key (inside the quotes for string literals). */
  start: number;
  /** End offset of the key. */
  end: number;
}

/**
 * If `offset` is inside a `classes({ ... })` directive expression, and the
 * cursor is on an object key, extract the key name and range.
 *
 * Supports both string literal keys (`"is-disabled"`) and identifier keys
 * (`isDisabled`).
 */
function classesKeyInDirective(
  text: string,
  tag: { directiveExprs: { start: number; end: number }[] },
  offset: number
): ClassesKeyResult | undefined {
  for (const expr of tag.directiveExprs) {
    if (offset < expr.start || offset >= expr.end) continue;
    const inner = text.slice(expr.start, expr.end);
    // Must be a classes() call
    const callMatch = /^\s*\$\{\s*classes\s*\(/.exec(inner);
    if (!callMatch) continue;

    // Find the object literal body — skip to the first '{'
    let braceStart = inner.indexOf("{", callMatch[0].length);
    if (braceStart < 0) continue;
    braceStart += expr.start; // absolute offset

    // Find matching '}'
    let depth = 1;
    let braceEnd = braceStart + 1;
    while (braceEnd < text.length && depth > 0) {
      const c = text[braceEnd];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      braceEnd++;
    }
    braceEnd--; // at the closing '}'

    if (offset < braceStart || offset > braceEnd) continue;

    // Parse keys inside the object literal
    const objText = text.slice(braceStart + 1, braceEnd);
    const objOffset = braceStart + 1;
    let k = 0;
    while (k < objText.length) {
      const c = objText[k];
      // Skip whitespace and commas
      if (/\s|,/.test(c)) { k++; continue; }
      // String literal key
      if (c === '"' || c === "'") {
        const q = c;
        const keyStart = k + 1;
        let keyEnd = keyStart;
        while (keyEnd < objText.length && objText[keyEnd] !== q) {
          if (objText[keyEnd] === "\\") keyEnd++;
          keyEnd++;
        }
        const key = objText.slice(keyStart, keyEnd);
        const absStart = objOffset + keyStart;
        const absEnd = objOffset + keyEnd;
        if (offset >= absStart && offset <= absEnd) {
          return { key, start: absStart, end: absEnd };
        }
        k = keyEnd + 1; // skip closing quote
        continue;
      }
      // Identifier key (e.g. `isDisabled: this.disabled`)
      if (/[a-zA-Z_$]/.test(c)) {
        const keyStart = k;
        while (k < objText.length && /[\w$]/.test(objText[k])) k++;
        const key = objText.slice(keyStart, k);
        const absStart = objOffset + keyStart;
        const absEnd = objOffset + k;
        if (offset >= absStart && offset <= absEnd) {
          return { key, start: absStart, end: absEnd };
        }
        continue;
      }
      // Skip anything else (colons, values, braces, etc.)
      k++;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Definition provider
// ---------------------------------------------------------------------------

/**
 * Ctrl+click navigation inside `h\`\`` templates:
 *   1. l-xx / PascalCase component tags → the @tag class declaration
 *   2. this.xxx interpolations          → the member declaration
 *   3. CSS class in class="..."         → the .class selector in css files
 *   4. CSS class in classes({...}) keys → the .class selector in css files
 *
 * A `.ce` file is asked *first* (see `forwardDefinition`): its `<script>`
 * section and its template expressions are real TypeScript, so the language
 * service answers for imported symbols, inherited members and class fields.
 * Markup is not forwarded, which is why the CSS-class lookup still runs for a
 * `class="..."` in an SFC `<template>`.
 *
 * No fallback to workspace symbol search — only the above navigations are
 * supported.
 */
export function getDefinitionProvider(): vscode.DefinitionProvider {
  return {
    async provideDefinition(
      doc: vscode.TextDocument,
      position: vscode.Position
    ): Promise<vscode.Definition | undefined> {
      const cfg = getConfig();
      if (!cfg.navigation.enabled) return undefined;
      const text = doc.getText();
      const offset = doc.offsetAt(position);

      // `.ce` — the embedded-language bridge. Returns undefined for markup,
      // for other languages and when the setting is off, so the local logic
      // below stays the single answer for `h\`\`` templates in .ts/.tsx.
      const forwarded = await forwardDefinition(doc, position);
      if (forwarded && forwarded.length) return forwarded;

      // Find the innermost (smallest) template range containing the cursor.
      // This is critical for nested h`` templates inside forEach/ifTrue/etc.
      const range = findInnermostTemplateRange(text, offset);
      if (!range) return undefined;

      const tags = tokenizeTags(text, range);

      // 1. Component tag name.
      for (const tag of tags) {
        if (offset >= tag.nameStart && offset <= tag.nameEnd) {
          if (/^l-/.test(tag.name) || /^[A-Z]/.test(tag.name)) {
            const byTag = componentIndex.getByTag(tag.name);
            if (byTag && byTag.length) {
              return byTag.map((c) => new vscode.Location(c.uri, c.classDef));
            }
            const byClass = componentIndex.getByClass(tag.name);
            if (byClass && byClass.length) {
              return byClass.map((c) => new vscode.Location(c.uri, c.classDef));
            }
          }
          return undefined;
        }
      }

      // 2. Member reference inside ${ this.xxx }.
      const word = wordAt(text, offset);
      if (word) {
        const inExpr = text.slice(range.start, offset);
        if (/\$\{\s*this\s*\.\s*$/.test(inExpr)) {
          const member = findMember(doc, word.word);
          if (member) return member;
        }
      }

      // 3. CSS class in class="..." attribute.
      for (const tag of tags) {
        if (tag.kind !== "open") continue;
        if (offset < tag.start || offset > tag.tagEnd) continue;
        const cls = classInAttribute(tag, text, offset);
        if (cls) {
          return findCssClass(doc, cls.className);
        }
      }

      // 4. CSS class in classes({...}) directive keys.
      for (const tag of tags) {
        if (tag.kind !== "open") continue;
        if (offset < tag.start || offset > tag.tagEnd) continue;
        const key = classesKeyInDirective(text, tag, offset);
        if (key) {
          return findCssClass(doc, key.key);
        }
      }

      return undefined;
    },
  };
}
