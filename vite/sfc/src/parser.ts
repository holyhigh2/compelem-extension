import type { SfcSections, SfcStyleBlock, SfcStyleLang } from './types.js';

/**
 * Parse a .ce (Single File Component) file into its sections.
 *
 * Recognized top-level tags:
 *   <template>         — HTML template with `${…}` interpolations
 *   <script>           — Component class definition
 *   <style scope="inner|host|global"> — Scoped CSS
 *   <cssvar>           — Declarative CSS variable definitions
 *
 * `<template type="jsx">` is **rejected**: the SFC format has no JSX flavour
 * (removed in 0.3.0). A `.ce` template is always HTML; JSX belongs in a `.tsx`
 * module, which the compiler handles on its own.
 *
 * Comments (<!-- ... -->) are stripped from the template section.
 */
export function parseSfc(source: string): SfcSections {
  const result: SfcSections = {
    styles: [],
  };

  // Match top-level tags: <template>, <script>, <style>, <cssvar>
  // These must be at column 0 (not indented) to avoid matching inner content.
  const TAG_RE = /^<(template|script|style|cssvar)(\s[^>]*)?>\s*\n/gm;
  const CLOSE_TAG_RE = /^<\/(template|script|style|cssvar)>\s*$/gm;

  const tagMatches: Array<{
    tag: string;
    attrs: string;
    /** Offset of the opening `<`, for diagnostics that must point at the tag. */
    tagStart: number;
    start: number;
    end: number;
  }> = [];

  let m: RegExpExecArray | null;
  while ((m = TAG_RE.exec(source)) !== null) {
    const tag = m[1];
    const attrs = m[2] || '';
    const contentStart = m.index + m[0].length;

    // Find the matching closing tag
    CLOSE_TAG_RE.lastIndex = contentStart;
    const closeMatch = CLOSE_TAG_RE.exec(source);

    if (!closeMatch || closeMatch[1] !== tag) {
      throw new SfcParseError(
        `Unclosed <${tag}> tag. Expected </${tag}>.`,
        source,
        m.index
      );
    }

    tagMatches.push({
      tag,
      attrs,
      tagStart: m.index,
      start: contentStart,
      end: closeMatch.index,
    });

    // Resume scanning after the closing tag
    TAG_RE.lastIndex = closeMatch.index + closeMatch[0].length;
  }

  // Process each matched section
  let styleScopeKey: string | null = null;
  for (const match of tagMatches) {
    const content = source.slice(match.start, match.end).trimEnd();

    switch (match.tag) {
      case 'template': {
        if (result.template !== undefined) {
          throw new SfcParseError(
            'Duplicate <template> section. Only one <template> is allowed.',
            source,
            match.start
          );
        }
        result.template = stripHtmlComments(content);
        if (/\btype\s*=\s*["']?jsx\b/i.test(match.attrs)) {
          throw new SfcParseError(
            '<template type="jsx"> is not supported: a .ce template is always ' +
              'HTML with ${…} interpolations. Move the JSX into a separate .tsx ' +
              'module (or rewrite it as HTML) and drop the type attribute.',
            source,
            match.tagStart
          );
        }
        break;
      }

      case 'script': {
        if (result.script !== undefined) {
          throw new SfcParseError(
            'Duplicate <script> section. Only one <script> is allowed.',
            source,
            match.start
          );
        }
        result.script = content;
        result.scriptOffset = match.start;
        break;
      }

      case 'style': {
        const scope = parseScopeAttr(match.attrs);
        const lang = parseLangAttr(match.attrs, source, match.start);
        // All <style> blocks of one component share a single scope set:
        // `csscope()` applies every scope to every sheet, so per-block scopes
        // are not expressible by the runtime. Reject instead of silently
        // honouring the first block's scope (which used to drop the others).
        const scopeKey = scope.join(' ');
        if (styleScopeKey === null) {
          styleScopeKey = scopeKey;
        } else if (styleScopeKey !== scopeKey) {
          throw new SfcParseError(
            `Conflicting <style scope="..."> in one component: "${styleScopeKey}" vs "${scopeKey}". ` +
              `csscope() applies every scope to every sheet, so per-scope styles cannot be expressed — ` +
              `merge them into one tag, e.g. <style scope="inner host">.`,
            source,
            match.start
          );
        }
        result.styles.push({ content, scope, lang, line: lineOf(source, match.start) });
        break;
      }

      case 'cssvar': {
        // Merge multiple <cssvar> sections
        if (result.cssVars !== undefined) {
          result.cssVars = result.cssVars + '\n' + content;
        } else {
          result.cssVars = content;
        }
        break;
      }
    }
  }

  // Validate: must have at least <script> or <template>
  if (!result.script && !result.template) {
    throw new SfcParseError(
      'A .ce file must contain at least a <script> or <template> section.',
      source,
      0
    );
  }

  // Merge styles that share both scope and language.
  //
  // `lang` has to be part of the key: concatenating an SCSS block into a plain
  // CSS one would hand its `$vars` to a block the author expected to stay CSS,
  // and would make the block's language ambiguous for the compiler downstream.
  const mergedStyles: Map<string, SfcStyleBlock> = new Map();
  for (const style of result.styles) {
    const key = style.lang + '|' + style.scope.join(' ');
    const existing = mergedStyles.get(key);
    if (existing) {
      existing.content = existing.content + '\n' + style.content;
    } else {
      mergedStyles.set(key, { ...style });
    }
  }

  // Merge CSS rules with the same selector, plain-CSS blocks only.
  //
  // SCSS/Sass sources are left untouched: a `selector { declarations }`
  // rewrite cannot tell where a nested rule, an `@use` or a `$var` declaration
  // begins. Their compiled output is already compact (dart-sass `compressed`).
  //
  // The merge is a *flat* pass even for CSS: it only runs on blocks whose rules
  // are all at nesting depth 1 and contain no at-rules. Anything else
  // (`@media` / `@supports` bodies, …) is passed through untouched — a flat
  // rewrite would lift their inner declarations to top level and silently
  // drop the at-rules.
  for (const style of mergedStyles.values()) {
    if (style.lang === 'css' && isFlatCss(style.content)) {
      style.content = mergeCssRules(style.content);
    }
  }

  result.styles = Array.from(mergedStyles.values());

  return result;
}

/**
 * Parse the scope attribute from a <style> tag.
 * Examples:
 *   <style>                    → ['inner'] (default)
 *   <style scope="inner">      → ['inner']
 *   <style scope="host">       → ['host']
 *   <style scope="inner global"> → ['inner', 'global']
 */
function parseScopeAttr(attrs: string): Array<'inner' | 'host' | 'global'> {
  const DEFAULT_SCOPE: Array<'inner' | 'host' | 'global'> = ['inner'];

  // Match scope="..." or scope='...'
  const scopeMatch = /\bscope\s*=\s*["']([^"']*)["']/.exec(attrs);
  if (!scopeMatch) return DEFAULT_SCOPE;

  const raw = scopeMatch[1].trim();
  if (!raw) return DEFAULT_SCOPE;

  const validScopes = new Set<string>(['inner', 'host', 'global']);
  const scopes = raw
    .split(/\s+/)
    .map(s => s.toLowerCase())
    .filter(s => validScopes.has(s)) as Array<'inner' | 'host' | 'global'>;

  return scopes.length > 0 ? scopes : DEFAULT_SCOPE;
}

/** 1-based line number of `position` in `source`. */
function lineOf(source: string, position: number): number {
  let line = 1;
  const end = Math.min(position, source.length);
  for (let i = 0; i < end; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * Parse the `lang` attribute from a <style> tag.
 *
 * Only `css`, `scss` and `sass` are recognized. An unknown value throws rather
 * than silently falling back to `css`: `lang="postcss"` / `lang="less"` would
 * otherwise be shipped verbatim and fail inside `adoptedStyleSheets` with no
 * hint that the .ce pipeline never supported it.
 */
function parseLangAttr(attrs: string, source: string, position: number): SfcStyleLang {
  const m = /\blang\s*=\s*["']([^"']*)["']/.exec(attrs);
  if (!m) return 'css';
  const raw = m[1].trim().toLowerCase();
  if (!raw) return 'css';
  if (raw !== 'css' && raw !== 'scss' && raw !== 'sass') {
    throw new SfcParseError(
      `Unsupported <style lang="${m[1]}">. Supported languages: css, scss, sass.`,
      source,
      position
    );
  }
  return raw;
}

/**
 * Strip HTML comments from template content.
 * Handles nested comments and comments containing ${...} expressions.
 */
function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Whether a style block consists solely of depth-1 rules.
 *
 * A naive CSS rewriter can only survive such blocks: nested rules (SCSS:
 * `.a { .b { … } }`) or at-rules (`@media { … }`) carry structure the flat
 * `selector { declarations }` shape cannot represent, so callers use this to
 * decide whether merging is safe at all.
 */
function isFlatCss(css: string): boolean {
  let depth = 0;
  let atRule = false;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') {
      if (depth === 0) {
        // Everything between the previous rule's `}` and this `{` is the
        // selector — an at-rule there means the block is not plain CSS.
        if (/@/.test(selectorBefore(css, i))) atRule = true;
      }
      depth++;
      if (depth > 1) return false; // nested rule
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return false; // unbalanced — don't touch it
    }
  }

  return depth === 0 && !atRule;
}

/** The text preceding `pos`, trimmed to the current statement. */
function selectorBefore(css: string, pos: number): string {
  const start = Math.max(css.lastIndexOf('}', pos), css.lastIndexOf('{', pos));
  return css.slice(start + 1, pos);
}

/**
 * Merge CSS rules with the same selector.
 * Example:
 *   .foo { color: red; } .foo { font-size: 12px; }
 *   → .foo { color: red; font-size: 12px; }
 *
 * Only ever applied to flat blocks — see `isFlatCss`.
 */
function mergeCssRules(css: string): string {
  // Match CSS rules: selector { declarations }
  const RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
  const rules = new Map<string, string>();

  let m: RegExpExecArray | null;
  while ((m = RULE_RE.exec(css)) !== null) {
    const selector = m[1].trim();
    const declarations = m[2].trim();

    // Skip @-rules (like @media, @keyframes) - don't merge them
    if (selector.startsWith('@')) continue;

    const existing = rules.get(selector);
    if (existing) {
      // Merge declarations, avoiding duplicates
      const existingProps = new Set<string>();
      const PROP_RE = /([^:]+):/g;
      let pm: RegExpExecArray | null;
      while ((pm = PROP_RE.exec(existing)) !== null) {
        existingProps.add(pm[1].trim());
      }

      const newDecls: string[] = [];
      const DECL_RE = /([^:]+):([^;]+);/g;
      let dm: RegExpExecArray | null;
      while ((dm = DECL_RE.exec(declarations)) !== null) {
        const prop = dm[1].trim();
        if (!existingProps.has(prop)) {
          newDecls.push(`${prop}: ${dm[2].trim()};`);
        }
      }

      if (newDecls.length > 0) {
        rules.set(selector, existing + ' ' + newDecls.join(' '));
      }
    } else {
      rules.set(selector, declarations);
    }
  }

  // Rebuild CSS from merged rules
  const result: string[] = [];
  for (const [selector, declarations] of rules) {
    result.push(`${selector} { ${declarations} }`);
  }
  return result.join('\n');
}

/** Error class for SFC parsing errors with position information */
export class SfcParseError extends Error {
  constructor(
    message: string,
    public readonly source: string,
    public readonly position: number
  ) {
    super(message);
    this.name = 'SfcParseError';
  }

  /** Get line and column information for error reporting */
  getLocation(): { line: number; column: number } {
    const lines = this.source.slice(0, this.position).split('\n');
    return {
      line: lines.length,
      column: lines[lines.length - 1].length + 1,
    };
  }
}
