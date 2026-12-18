import type { SfcSections } from './types.js';
import { compileTemplate } from './template-compiler.js';
import { compileCssVars } from './cssvar-compiler.js';
import { resolveStyleGroups, type SfcStyleGroup } from './parser.js';

/**
 * compelem's family decorators that carry compile-time meaning. Since 0.30
 * the compiler recognises them through the file's compelem import map
 * (`compelemImports`), so their identifiers must be in scope — exactly like a
 * hand-written `.ts` component imports them. The old function-call rewriting
 * is gone: an un-imported `@prop` would silently stop being a prop.
 */
const FAMILY_DECORATORS = [
  'prop',
  'state',
  'computed',
  'query',
  'queryAll',
  'watch',
  'debounced',
  'throttled',
  'onced',
  'event',
  'resource',
  'csscope',
  'tag',
  'emits',
] as const;

/**
 * Generate a complete TypeScript module from parsed SFC sections.
 *
 * The generated code structure:
 *   1. Auto-injected imports (h, css, csscope, Csscope, and every family
 *      decorator the script body uses)
 *   2. User's import statements
 *   3. User's script body (class definition) with injected members
 *
 * Decorators are KEPT as legacy `@decorator` syntax: since compelem 0.30 the
 * prop/state/computed/query/watch decorators are compile-time no-ops whose
 * metadata is extracted by `@compelem/compiler` — rewriting them into runtime
 * function calls here would silently produce non-reactive components. The
 * generated module is therefore handed to the compiler (see index.ts), which
 * is the single source of truth for decorator semantics.
 */
export function generateCode(sections: SfcSections): string {
  const lines: string[] = [];

  // 1. Extract imports from the script
  const { imports, body } = extractImports(sections.script || '');

  // 1b. `<style>` → one module-level constant per scope group. Computed before
  //     the imports so `css` / `csscope` are only pulled in when there is
  //     actually a sheet.
  const styleGroups = resolveStyleGroups(sections);
  const styleConsts = styleGroups.map(compileStyleConst);
  const hasStyles = styleGroups.length > 0;

  // 2. Check what's already imported
  const importedFromCompelem = new Set(
    imports
      .filter(imp => imp.source === 'compelem')
      .flatMap(imp => imp.specifiers.map(s => s.local))
  );
  const hasHImport = importedFromCompelem.has('h');
  const hasCssImport = importedFromCompelem.has('css');
  const hasCsscopeImport = importedFromCompelem.has('csscope') || importedFromCompelem.has('Csscope');

  // 3. Build auto-imports. Decorators that the compiler consumes stay in the
  // class body, so their identifiers must be in scope too.
  const autoImports: string[] = [];
  if (!hasHImport && sections.template) {
    autoImports.push('h');
  }
  if (hasStyles) {
    if (!hasCssImport) autoImports.push('css');
    if (!hasCsscopeImport) autoImports.push('csscope', 'Csscope');
  }
  // Every family decorator the body actually uses, unless already imported
  // or already queued by the style branch above.
  // `Csscope` (the enum) rides along with `csscope`.
  const usedDecorators = FAMILY_DECORATORS.filter(name =>
    new RegExp(`@${name}\\b`).test(body) &&
    !importedFromCompelem.has(name) &&
    !autoImports.includes(name)
  );
  for (const name of usedDecorators) {
    autoImports.push(name);
    if (name === 'csscope' && !importedFromCompelem.has('Csscope') && !autoImports.includes('Csscope')) {
      autoImports.push('Csscope');
    }
  }

  if (autoImports.length > 0) {
    lines.push(`import { ${autoImports.join(', ')} } from 'compelem';`);
  }

  // 4. Write user's imports
  for (const imp of imports) {
    const named = imp.specifiers.map(s => {
      if (s.imported === s.local) return s.local;
      return `${s.imported} as ${s.local}`;
    }).join(', ');

    if (imp.namespaceLocal) {
      lines.push(`import * as ${imp.namespaceLocal} from '${imp.source}';`);
    } else if (imp.defaultLocal) {
      lines.push(`import ${imp.defaultLocal}${named ? `, { ${named} }` : ''} from '${imp.source}';`);
    } else {
      lines.push(`import { ${named} } from '${imp.source}';`);
    }
  }

  if (lines.length > 0) {
    lines.push('');
  }

  // 4b. The style constants sit at module scope, next to the imports.
  //
  //     Module scope (not inside the getter) is what makes them singletons: the
  //     `.ts` components they have to match share sheets as `?tmpl` / `styleSheets`
  //     module singletons, so re-creating the sheet per render would silently
  //     undo the sharing this whole design exists to preserve.
  if (hasStyles) {
    lines.push(...styleConsts);
    lines.push('');
  }

  // 5. The user's script body is kept verbatim (decorators included) — the
  // compiler is responsible for decorator semantics.
  let cleanedBody = body;

  // 5b. When the author owns a getter, the scope decorator is still the
  //     plugin's job: `csscope()` is what registers the sheets, and forgetting
  //     it produces a component that renders with no styles at all.
  for (const group of styleGroups) {
    if (!ownsGetter(body, group.getter)) continue;
    cleanedBody = ensureCsscope(cleanedBody, group);
  }

  // 6. Build the injections (render, cssVars, css)
  const injections: string[] = [];

  const renderMethod = compileTemplate(sections);
  if (renderMethod) {
    injections.push(renderMethod);
  }

  const cssVarsGetter = compileCssVars(sections);
  if (cssVarsGetter) {
    injections.push('');
    injections.push(cssVarsGetter);
  }

  // 6b. Style getters.
  //
  //     A group the author did *not* take over gets the default getter, which
  //     returns the constant itself rather than `[constant]`: a `<style>`-only
  //     component has always exposed a single CssTemplate, and wrapping it in
  //     an array would be a silent API change.
  //
  //     A group the author *did* take over is the interesting case. Their array
  //     is the cascade order (`[formStyleSheet, inputStyleSheet, …]`) and must
  //     not be rewritten — but the `<style>` sheet still has to reach
  //     `csscope`, or the CSS the author wrote in this very file would be
  //     dropped on the floor. Asking them to write `__ceStyle` in their own
  //     getter is not an option: that constant does not exist in the source,
  //     so from the author's point of view it is an undefined variable only the
  //     editor's virtual document knows about.
  //
  //     So the sheet is registered from a *second* getter on the same scope.
  //     `csscope()` appends per getter, and class-body order decides cascade
  //     order — the injected getter sits last, so the `<style>` text still
  //     lands after the author's sheets, exactly where it sat when it was the
  //     last element of the array.
  const takenGetters = new Set(styleGroups.map((g) => g.getter));

  for (const group of styleGroups) {
    if (!ownsGetter(body, group.getter)) {
      injections.push('');
      injections.push(`  @csscope(${styleScopeArgs(group)})`);
      injections.push(`  static get ${group.getter}() {`);
      injections.push(`    return ${group.name}`);
      injections.push('  }');
      continue;
    }

    // The author referenced the constant themselves — either they kept the
    // documented composition (`[sheet, __ceStyle]`) or they renamed the group
    // with `<style name="…">`. Registering it a second time would push the
    // same sheet into the same scope twice.
    if (mentionsName(body, group.name)) continue;

    const name = supplementGetterName(body, takenGetters, group);
    takenGetters.add(name);
    injections.push('');
    injections.push(`  @csscope(${styleScopeArgs(group)})`);
    injections.push(`  static get ${name}() {`);
    injections.push(`    return ${group.name}`);
    injections.push('  }');
  }

  // 7. Insert injections before the class closing brace.
  //
  //    The anchor is the closing brace of the *class that carries `@tag`*, not
  //    `body.lastIndexOf('}')`. The latter assumes the component class is the
  //    last thing in the file; a module-level helper placed after it (a `STACK`
  //    registry, a `const eq = …`) moved the anchor past the class, so `render()`
  //    was injected **inside a `forEach` callback**. The file then failed to
  //    parse with `Expected ";" but found "{"` pointing at generated code —
  //    nothing in the author's own source looked wrong.
  const trimmedBody = cleanedBody.trimEnd();
  const classBrace = findClassBodyEnd(trimmedBody);
  const lastBrace = classBrace !== -1 ? classBrace : trimmedBody.lastIndexOf('}');

  if (lastBrace !== -1 && injections.length > 0) {
    // Insert before the class closing brace
    const before = trimmedBody.slice(0, lastBrace);
    const after = trimmedBody.slice(lastBrace);
    lines.push(before.trimEnd());
    lines.push('');
    for (const inj of injections) {
      lines.push(inj);
    }
    lines.push(after);
  } else {
    // No class found or no injections — just append body
    lines.push(trimmedBody);
    if (injections.length > 0) {
      lines.push('');
      for (const inj of injections) {
        lines.push(inj);
      }
    }
  }

  return lines.join('\n');
}

interface ImportSpecifier {
  imported: string;
  local: string;
}

interface ParsedImport {
  source: string;
  specifiers: ImportSpecifier[];
  /** `import X from '…'` — a sheet is usually a default export (`x.scss?tmpl`). */
  defaultLocal?: string;
  /** `import * as ns from '…'` */
  namespaceLocal?: string;
}

/**
 * Extract import statements from the script content.
 * Returns the imports and the remaining body (with imports removed).
 *
 * Default and namespace forms are hoisted too, not left in the body: the body
 * is emitted *after* the module-level style constant, and a `?tmpl` sheet is a
 * default export — leaving it behind would put a perfectly legal but confusing
 * `import` after a `const`, and any reordering of the generated file would
 * silently push it out of module scope.
 *
 * `import type …` is deliberately left alone: it is erased by esbuild and
 * hoisting it into the value-import list would turn a type into a runtime
 * import.
 */
function extractImports(script: string): {
  imports: ParsedImport[];
  body: string;
} {
  const imports: ParsedImport[] = [];
  let body = script;

  // default? namespace? named? — any combination, `from '...'` required.
  const IMPORT_RE =
    /import\s+(?!type\s)(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\*\s+as\s+([A-Za-z_$][\w$]*))?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]\s*;?/g;
  let match: RegExpExecArray | null;

  while ((match = IMPORT_RE.exec(script)) !== null) {
    const [, defaultLocal, namespaceLocal, specifiersStr, source] = match;
    // `import 'x'` (side effect) has no `from`, and a bare `import from 'x'`
    // is not valid code — nothing to hoist either way.
    if (!defaultLocal && !namespaceLocal && specifiersStr === undefined) continue;

    const specifiers: ImportSpecifier[] = (specifiersStr ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => {
        const parts = s.split(/\s+as\s+/);
        return {
          imported: parts[0].trim(),
          local: (parts[1] || parts[0]).trim(),
        };
      });

    imports.push({ source, specifiers, defaultLocal, namespaceLocal });
    body = body.replace(match[0], '');
  }

  return { imports, body };
}

/**
 * Escape text so it can be interpolated into a template literal verbatim.
 *
 * This is not cosmetic. CSS escapes and template literals fight each other:
 * `.x::before { content: "\201C" }` inside `` css`…` `` is parsed as a legacy
 * octal escape, whose *cooked* value is `undefined` per spec — so
 * `strings.join('')` (compelem's `css()` implementation) yields an empty
 * string and **the whole stylesheet silently disappears**. A stray backtick or
 * `${` is worse: the first is a SyntaxError, the second turns CSS into an
 * interpolation.
 */
function escapeTemplateLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

/**
 * Compile one scope group into a module-level `const <name> = css`…``.
 *
 * Module scope is what makes the sheet a singleton across every instance of the
 * component — the same guarantee `?tmpl` imports and `styleSheets.ts` give the
 * hand-written `.ts` components this one has to stay compatible with.
 */
function compileStyleConst(group: SfcStyleGroup): string {
  return `const ${group.name} = css\`${escapeTemplateLiteral(group.text)}\`;`;
}

/** `pos` 指向开引号，返回字符串结束后的位置。 */
function skipQuoted(text: string, pos: number): number {
  const quote = text[pos];
  let i = pos + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    // 未闭合的普通字符串不该跑到文件尾，遇到换行就停
    if (c === '\n' && quote !== '`') return i;
    i++;
  }
  return i;
}

/**
 * 前一个有效字符是否允许后面跟一个正则字面量。
 *
 * `/` 在 JS 里是除法还是正则开头没有语法层面的答案，只能看左边：`=`、`(`、
 * `,`、`return` 之后是正则，标识符 / 数字 / `)` 之后是除法。掩码类组件里
 * `EXP = /[{]/` 这种正则含未配对的 `{` 或 `}`，被当成结构就会让配平错位 ——
 * 注入点因此落进方法体内部。
 */
function regexCanFollow(prev: string): boolean {
  return prev === '' || '=([{,;:!&|?+-*%<>~^'.includes(prev);
}

/** `pos` 指向 `/`，返回正则字面量（含 flags）结束后的位置。 */
function skipRegex(text: string, pos: number): number {
  let i = pos + 1;
  let inClass = false;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      i++;
      while (i < text.length && /[a-z]/i.test(text[i])) i++;
      return i;
    } else if (c === '\n') return i;
    i++;
  }
  return i;
}

/** `pos` 指向 `{`，返回与之配平的 `}` **之后**的位置。 */
function skipBraces(text: string, pos: number): number {
  let depth = 0;
  let i = pos;
  let prevSig = ''; // 最近一个有效（非空白、非注释）字符
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? text.length : e + 2;
      continue;
    }
    if (c === '/' && regexCanFollow(prevSig)) {
      i = skipRegex(text, i);
      prevSig = '/';
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipQuoted(text, i);
      prevSig = '"';
      continue;
    }
    if (c === '`') {
      i = skipTemplateLiteral(text, i);
      prevSig = '`';
      continue;
    }
    if (c === '{') {
      depth++;
      i++;
      prevSig = '{';
      continue;
    }
    if (c === '}') {
      depth--;
      i++;
      if (depth === 0) return i;
      prevSig = '}';
      continue;
    }
    if (!/\s/.test(c)) prevSig = c;
    i++;
  }
  return i;
}

/** `pos` 指向反引号，返回模板字面量结束后的位置（正确跨过 `${ … }` 嵌套）。 */
function skipTemplateLiteral(text: string, pos: number): number {
  let i = pos + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '`') return i + 1;
    if (c === '$' && text[i + 1] === '{') {
      i = skipBraces(text, i + 1);
      continue;
    }
    i++;
  }
  return i;
}

/**
 * Offset of the **closing brace** of the component class — the one carrying
 * `@tag(...)` — in the script body, or `-1` when there is no such class.
 *
 * Injections must land inside the class. Anchoring on `lastIndexOf('}')` works
 * only while the component class is the last declaration in the file: a
 * module-level helper after it (`const STACK = new Set()`, `function onEsc()`)
 * pushes the anchor past the class, and `render()` ends up nested inside a
 * callback — a JS syntax error in *generated* code, with the author's source
 * looking perfectly fine.
 *
 * This walks with a real scanner (strings / templates / comments are skipped)
 * because the body is full of `h\`…\`` templates whose braces are not structure.
 */
function findClassBodyEnd(body: string): number {
  const tagAt = body.lastIndexOf('@tag');
  if (tagAt === -1) return -1;

  // `@tag('ce-x')` sits right before the class; scan forward for `class`.
  let i = tagAt;
  while (i < body.length) {
    const c = body[i];
    if (c === '/' && body[i + 1] === '/') {
      const nl = body.indexOf('\n', i);
      i = nl < 0 ? body.length : nl;
      continue;
    }
    if (c === '/' && body[i + 1] === '*') {
      const e = body.indexOf('*/', i + 2);
      i = e < 0 ? body.length : e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipQuoted(body, i);
      continue;
    }
    if (c === '`') {
      i = skipTemplateLiteral(body, i);
      continue;
    }
    if (
      body.startsWith('class', i) &&
      !/[\w$]/.test(body[i - 1] ?? '') &&
      !/[\w$]/.test(body[i + 5] ?? '')
    ) {
      break;
    }
    i++;
  }
  if (i >= body.length) return -1;

  // First `{` after `class` is the class body (heritage clauses have no braces;
  // a mixin call like `FieldContainer(CompElem)` is parenthesised).
  let j = i + 5;
  while (j < body.length) {
    const c = body[j];
    if (c === '/' && body[j + 1] === '/') {
      const nl = body.indexOf('\n', j);
      j = nl < 0 ? body.length : nl;
      continue;
    }
    if (c === '/' && body[j + 1] === '*') {
      const e = body.indexOf('*/', j + 2);
      j = e < 0 ? body.length : e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      j = skipQuoted(body, j);
      continue;
    }
    if (c === '`') {
      j = skipTemplateLiteral(body, j);
      continue;
    }
    if (c === '{') break;
    j++;
  }
  if (j >= body.length) return -1;

  const after = skipBraces(body, j);
  return after - 1; // 指向 `}` 本身
}

/** Does the script already declare `static get <getter>()`? */
function ownsGetter(body: string, getter: string): boolean {
  return new RegExp(`\\bstatic\\s+get\\s+${getter}\\s*\\(`).test(body);
}

/**
 * Is `name` used as an identifier anywhere in the body?
 *
 * Word-boundary-ish, not `includes()`: `__ceStyle` must not be reported as
 * referenced by a `__ceStyleSheet` member, and `$` counts as an identifier
 * character — `myStyle$` is a different binding from `myStyle`.
 */
function mentionsName(body: string, name: string): boolean {
  const escaped = name.replace(/\$/g, '\\$');
  return new RegExp(`(^|[^\\w$])${escaped}(?![\\w$])`).test(body);
}

/**
 * Name a supplement getter that cannot collide with the author's own members.
 *
 * `innerStyle` / `hostStyle` / `globalStyle` for the single-scope groups, and
 * `innerGlobalStyle` for the combined one that shares the `css` getter. The
 * author owns this class, so a plausible name is checked against the body
 * before it is used — silently shadowing a real member would not fail the
 * build, it would just make one of the two sheets disappear.
 */
function supplementGetterName(
  body: string,
  taken: Set<string>,
  group: SfcStyleGroup
): string {
  const base =
    group.scopes
      .map((s, i) => (i === 0 ? s : s[0].toUpperCase() + s.slice(1)))
      .join('') + 'Style';
  const free = (n: string): boolean => !taken.has(n) && !mentionsName(body, n);
  if (free(base)) return base;
  let i = 2;
  while (!free(`${base}${i}`)) i++;
  return `${base}${i}`;
}

/** `Csscope.INNER, Csscope.HOST` for one group's scope set. */
function styleScopeArgs(group: SfcStyleGroup): string {
  return group.scopes.map(s => `Csscope.${s.toUpperCase()}`).join(', ');
}

/**
 * Put `@csscope(...)` on a hand-written getter unless it is already decorated.
 *
 * Only the decorator is inserted — the getter body is never rewritten. The
 * author's array order *is* the cascade order, and reordering it here would
 * change which rule wins.
 */
function ensureCsscope(body: string, group: SfcStyleGroup): string {
  const GETTER = new RegExp(`^([ \\t]*)(static\\s+get\\s+${group.getter}\\s*\\()`, 'm');
  const m = GETTER.exec(body);
  if (!m) return body;

  const lineStart = m.index;
  const indent = m[1];

  // Look at the last non-blank line above the getter: a decorator there means
  // the author already decided the scopes.
  const before = body.slice(0, lineStart).trimEnd();
  const prevLine = before.slice(before.lastIndexOf('\n') + 1);
  if (/@csscope\b/.test(prevLine)) return body;

  return (
    body.slice(0, lineStart) +
    `${indent}@csscope(${styleScopeArgs(group)})\n` +
    body.slice(lineStart)
  );
}
