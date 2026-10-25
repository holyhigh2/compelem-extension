import type { SfcSections, SfcStyleBlock } from './types.js';
import { compileTemplate } from './template-compiler.js';
import { compileCssVars } from './cssvar-compiler.js';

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
  if (sections.styles.length > 0) {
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
    const specs = imp.specifiers.map(s => {
      if (s.imported === s.local) return s.local;
      return `${s.imported} as ${s.local}`;
    }).join(', ');
    lines.push(`import { ${specs} } from '${imp.source}';`);
  }

  if (lines.length > 0) {
    lines.push('');
  }

  // 5. The user's script body is kept verbatim (decorators included) — the
  // compiler is responsible for decorator semantics.
  const cleanedBody = body;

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

  if (sections.styles.length > 0) {
    const cssMethod = compileStyles(sections.styles);
    if (cssMethod) {
      injections.push('');
      injections.push(cssMethod);
    }
  }

  // 7. Insert injections before the class closing brace
  const trimmedBody = cleanedBody.trimEnd();
  const lastBrace = trimmedBody.lastIndexOf('}');

  if (lastBrace !== -1 && injections.length > 0) {
    // Insert before the last closing brace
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
}

/**
 * Extract import statements from the script content.
 * Returns the imports and the remaining body (with imports removed).
 */
function extractImports(script: string): {
  imports: ParsedImport[];
  body: string;
} {
  const imports: ParsedImport[] = [];
  let body = script;

  // Match import { ... } from '...' statements
  const IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?/g;
  let match: RegExpExecArray | null;

  while ((match = IMPORT_RE.exec(script)) !== null) {
    const specifiersStr = match[1];
    const source = match[2];

    const specifiers: ImportSpecifier[] = specifiersStr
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

    imports.push({ source, specifiers });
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
 * Compile style blocks into a `@csscope(...)`-decorated `static get css()`
 * getter. Multiple <style> blocks are merged into a single getter.
 * The scope is taken from the first style block's scope attribute.
 *
 * All blocks must share one scope set: `csscope()` applies every scope to every
 * sheet, so "different styles per scope" is not expressible in compelem's API.
 * `parseSfc` rejects mixed scopes rather than silently honouring the first one.
 *
 * The decorator form (instead of a post-class `csscope(...)(...)` call) keeps
 * the generated module a plain compelem component: the compiler validates
 * @csscope placement (E-CSSCOPE-TARGET) and the runtime decorator does the
 * registration.
 */
function compileStyles(styles: SfcStyleBlock[]): string {
  if (styles.length === 0) return '';

  // Merge all style contents
  const cssContent = styles
    .map(s => s.content.trim())
    .filter(Boolean)
    .join('\n\n');

  if (!cssContent) return '';

  // Use the scope from the first style block
  const scope = styles[0].scope;
  const scopeStr = scope.map(s => `Csscope.${s.toUpperCase()}`).join(', ');

  const lines: string[] = [];
  lines.push(`  @csscope(${scopeStr})`);
  lines.push('  static get css() {');
  lines.push(`    return css\`${escapeTemplateLiteral(cssContent)}\``);
  lines.push('  }');

  return lines.join('\n');
}
