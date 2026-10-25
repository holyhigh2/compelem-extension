"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SfcParseError = exports.DEFAULT_STYLE_NAME = void 0;
exports.parseSfc = parseSfc;
exports.resolveStyleGroups = resolveStyleGroups;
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
function parseSfc(source) {
    const result = {
        styles: [],
    };
    // Match top-level tags: <template>, <script>, <style>, <cssvar>
    // These must be at column 0 (not indented) to avoid matching inner content.
    //
    // The body is *not* required to start on the next line: an editor formatter
    // that splices a body back onto its opening tag (`<style scope="inner">  a{}`)
    // used to make the whole block invisible here, so the component built with
    // that CSS / script silently missing. The body simply starts where the tag
    // ends; the next-line shape changes nothing (the newline is skipped below, so
    // a well-formed file keeps byte-identical section content).
    const TAG_RE = /^<(template|script|style|cssvar)(\s[^>]*)?>/gm;
    const CLOSE_TAG_RE = /^<\/(template|script|style|cssvar)>\s*$/gm;
    const tagMatches = [];
    let m;
    while ((m = TAG_RE.exec(source)) !== null) {
        const tag = m[1];
        const attrs = m[2] || '';
        const afterTag = m.index + m[0].length;
        // Skip the newline that ends the opening tag's line, if any, so the body
        // starts on content — exactly where it started when the regex consumed it.
        const contentStart = afterTag + (/^\r?\n/.exec(source.slice(afterTag, afterTag + 2))?.[0].length ?? 0);
        // Find the matching closing tag
        CLOSE_TAG_RE.lastIndex = contentStart;
        const closeMatch = CLOSE_TAG_RE.exec(source);
        if (!closeMatch || closeMatch[1] !== tag) {
            throw new SfcParseError(`Unclosed <${tag}> tag. Expected </${tag}>.`, source, m.index);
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
    /** Explicit `<style name="…">` per scope group, so same-group blocks must agree. */
    const styleNames = new Map();
    for (const match of tagMatches) {
        const content = source.slice(match.start, match.end).trimEnd();
        switch (match.tag) {
            case 'template': {
                if (result.template !== undefined) {
                    throw new SfcParseError('Duplicate <template> section. Only one <template> is allowed.', source, match.start);
                }
                result.template = stripHtmlComments(content);
                if (/\btype\s*=\s*["']?jsx\b/i.test(match.attrs)) {
                    throw new SfcParseError('<template type="jsx"> is not supported: a .ce template is always ' +
                        'HTML with ${…} interpolations. Move the JSX into a separate .tsx ' +
                        'module (or rewrite it as HTML) and drop the type attribute.', source, match.tagStart);
                }
                break;
            }
            case 'script': {
                if (result.script !== undefined) {
                    throw new SfcParseError('Duplicate <script> section. Only one <script> is allowed.', source, match.start);
                }
                result.script = content;
                result.scriptOffset = match.start;
                break;
            }
            case 'style': {
                const scope = parseScopeAttr(match.attrs);
                const lang = parseLangAttr(match.attrs, source, match.start);
                const name = parseNameAttr(match.attrs, source, match.tagStart);
                // Blocks are grouped by scope set, and each group becomes its own
                // constant + getter (`inner` → `__ceStyle`/`css`, `host` →
                // `__ceHostStyle`/`hostCss`, `global` → `__ceGlobalStyle`/`globalCss`).
                // So `name` is per group, not per component: two blocks of the *same*
                // group must agree, and disagreement there is a mistake.
                const groupKey = scope.join(' ');
                const existing = styleNames.get(groupKey);
                if (name !== undefined && existing !== undefined && existing !== name) {
                    throw new SfcParseError(`Conflicting <style name="..."> for scope "${groupKey}": "${existing}" vs "${name}". ` +
                        `Blocks with the same scope compile into one constant — declare the name once ` +
                        `per scope group.`, source, match.tagStart);
                }
                if (name !== undefined)
                    styleNames.set(groupKey, name);
                if (result.styleName === undefined && name !== undefined)
                    result.styleName = name;
                result.styles.push({ content, scope, lang, line: lineOf(source, match.start), name });
                break;
            }
            case 'cssvar': {
                // Merge multiple <cssvar> sections
                if (result.cssVars !== undefined) {
                    result.cssVars = result.cssVars + '\n' + content;
                }
                else {
                    result.cssVars = content;
                }
                break;
            }
        }
    }
    // Validate: must have at least <script> or <template>
    if (!result.script && !result.template) {
        throw new SfcParseError('A .ce file must contain at least a <script> or <template> section.', source, 0);
    }
    // Merge styles that share both scope and language.
    //
    // `lang` has to be part of the key: concatenating an SCSS block into a plain
    // CSS one would hand its `$vars` to a block the author expected to stay CSS,
    // and would make the block's language ambiguous for the compiler downstream.
    const mergedStyles = new Map();
    for (const style of result.styles) {
        const key = style.lang + '|' + style.scope.join(' ');
        const existing = mergedStyles.get(key);
        if (existing) {
            existing.content = existing.content + '\n' + style.content;
        }
        else {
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
    checkStyleContract(result, source);
    return result;
}
/**
 * Cross-check `<style>` against a hand-written `static get css()` in `<script>`.
 *
 * Background: `<style>` compiles to a module-level `const <name> = css\`…\``,
 * and the plugin injects a default getter reading it. If the script already
 * declares `static get css()`, the plugin must NOT inject a second one — two
 * getters with the same name are legal JavaScript and the *last* silently wins,
 * so the hand-written sheets would vanish with a clean console. That is the
 * exact failure mode this whole package exists to prevent, so it is an error
 * here, together with the two shapes that would otherwise fail later and worse:
 * a hand-written getter that forgot the constant (style silently dropped), and
 * a constant that is referenced but never produced (esbuild's "Cannot find
 * name", pointing at generated code instead of the .ce).
 */
function checkStyleContract(sections, source) {
    const script = sections.script;
    if (script === undefined)
        return;
    const groups = resolveGroupsOrThrow(sections, source);
    const produced = new Set(groups.map(g => g.name));
    for (const group of groups) {
        // A hand-written getter of the same name means the author owns the array.
        // The plugin only contributes the constant, so it must appear in the body —
        // otherwise the sheet is dropped without a word.
        const getter = new RegExp(`\\bstatic\\s+get\\s+${group.getter}\\s*\\(`).exec(script);
        if (getter && !new RegExp(`\\b${group.name}\\b`).test(script)) {
            throw new SfcParseError(`<script> declares its own \`static get ${group.getter}()\` while ` +
                `<style scope="${group.key}"> is present, but the getter never references ` +
                `\`${group.name}\`.\n\n` +
                `<style> compiles to \`const ${group.name} = css\\\`…\\\`\` at module scope — it is not ` +
                `injected into the getter automatically, because the getter is yours. ` +
                `Add it to the array where it should sit in the cascade, e.g.\n\n` +
                `  static get ${group.getter}() { return [sharedSheet, ${group.name}] }\n\n` +
                `(Later sheets win, so the local <style> usually goes last.)`, source, (sections.scriptOffset ?? 0) + getter.index);
        }
    }
    // Reverse direction: a constant that is referenced but that no <style>
    // produces — including the names a `<style>` would default to.
    for (const name of STYLE_CONST_CANDIDATES) {
        if (produced.has(name))
            continue;
        const refRe = new RegExp(`\\b${name}\\b`);
        if (!refRe.test(script))
            continue;
        const at = script.search(refRe);
        throw new SfcParseError(`\`${name}\` is referenced in <script> but no <style> block produces it.\n\n` +
            `Either add the matching <style> block, or remove it from the array.`, source, (sections.scriptOffset ?? 0) + Math.max(0, at));
    }
}
/**
 * Parse the scope attribute from a <style> tag.
 * Examples:
 *   <style>                    → ['inner'] (default)
 *   <style scope="inner">      → ['inner']
 *   <style scope="host">       → ['host']
 *   <style scope="inner global"> → ['inner', 'global']
 */
function parseScopeAttr(attrs) {
    const DEFAULT_SCOPE = ['inner'];
    // Match scope="..." or scope='...'
    const scopeMatch = /\bscope\s*=\s*["']([^"']*)["']/.exec(attrs);
    if (!scopeMatch)
        return DEFAULT_SCOPE;
    const raw = scopeMatch[1].trim();
    if (!raw)
        return DEFAULT_SCOPE;
    const validScopes = new Set(['inner', 'host', 'global']);
    const scopes = raw
        .split(/\s+/)
        .map(s => s.toLowerCase())
        .filter(s => validScopes.has(s));
    return scopes.length > 0 ? scopes : DEFAULT_SCOPE;
}
/** 1-based line number of `position` in `source`. */
function lineOf(source, position) {
    let line = 1;
    const end = Math.min(position, source.length);
    for (let i = 0; i < end; i++)
        if (source.charCodeAt(i) === 10)
            line++;
    return line;
}
/**
 * Default name of the module-level constant a `<style>` block compiles into.
 *
 * `<style>` stopped generating its own `static get css()`: compelem's
 * `csscope` accepts an array of sheets, and the components that need one all
 * reference sheet *instances* already imported by the script (either a
 * `?tmpl` CssTemplate or a `new CSSStyleSheet()` singleton from
 * `styleSheets.ts`). A getter generated by the plugin cannot see those
 * bindings, so the array has to be written by hand. The plugin's contribution
 * is this constant.
 */
exports.DEFAULT_STYLE_NAME = '__ceStyle';
/** Default constant name per single scope. */
const SCOPE_STYLE_NAME = {
    inner: exports.DEFAULT_STYLE_NAME,
    host: '__ceHostStyle',
    global: '__ceGlobalStyle',
};
/**
 * Getter a single-scope group feeds into.
 *
 * `csscope()` routes sheets by its *scope arguments*, not by the property it
 * decorates — a host sheet registered under a getter called `css` works, it is
 * just indistinguishable from the inner one at the call site. Naming them per
 * scope (`css` / `hostCss` / `globalCss`) is what makes `<style scope="host">`
 * composable with a hand-written `css` getter in the same class: two getters
 * called `css` would silently overwrite each other.
 */
const SCOPE_GETTER = {
    inner: 'css',
    host: 'hostCss',
    global: 'globalCss',
};
/** Every default constant name a `<style>` may produce. */
const STYLE_CONST_CANDIDATES = Object.values(SCOPE_STYLE_NAME);
/**
 * Group `<style>` blocks by scope set.
 *
 * Each group compiles into its own module-level constant and (unless the author
 * wrote that getter) its own getter, so `inner`, `host` and `global` styles can
 * live in one `.ce` — they used to be forced into a single tag because
 * "csscope applies every scope to every sheet". That was wrong: scopes are
 * per-getter, so a block per scope is exactly expressible.
 *
 * Blocks with a multi-scope attribute (`scope="inner global"`) share the `css`
 * getter, since there is no dedicated name for a combination. Mixing one of
 * those with a single-scope `inner` block is rejected rather than silently
 * dropping one of the two sheets.
 */
function resolveStyleGroups(sections) {
    const raw = new Map();
    for (const block of sections.styles) {
        const text = block.content.trim();
        if (!text)
            continue;
        const scopes = (block.scope.length ? block.scope : ['inner']);
        const key = scopes.join(' ');
        let entry = raw.get(key);
        if (!entry) {
            entry = { scopes, texts: [], name: block.name };
            raw.set(key, entry);
        }
        else if (block.name !== undefined && entry.name === undefined) {
            entry.name = block.name;
        }
        entry.texts.push(text);
    }
    const groups = [];
    for (const [key, entry] of raw) {
        const single = entry.scopes.length === 1;
        groups.push({
            key,
            scopes: entry.scopes,
            name: entry.name ?? (single ? SCOPE_STYLE_NAME[entry.scopes[0]] : exports.DEFAULT_STYLE_NAME),
            getter: single ? (SCOPE_GETTER[entry.scopes[0]] ?? 'css') : 'css',
            text: entry.texts.join('\n\n'),
        });
    }
    assertUnique(groups, 'name', section => `<style> scope groups collide on the constant name "${section.name}". ` +
        `Rename one from the .ce, e.g. <style scope="${section.key}" name="myStyle">.`);
    assertUnique(groups, 'getter', section => `<style> scope groups collide on the "${section.getter}" getter (scope "${section.key}"). ` +
        `Give this group an explicit name and compose it in a hand-written ` +
        `\`static get ${section.getter}()\` instead.`);
    return groups;
}
function assertUnique(groups, field, message) {
    const seen = new Set();
    for (const group of groups) {
        if (seen.has(group[field]))
            throw new Error(message(group));
        seen.add(group[field]);
    }
}
/**
 * Same as {@link resolveStyleGroups}, but turns a group conflict into a
 * positioned parse error. Group resolution is positioned at the top of the
 * file: the conflict is between blocks, so no single block is to blame.
 */
function resolveGroupsOrThrow(sections, source) {
    try {
        return resolveStyleGroups(sections);
    }
    catch (e) {
        throw new SfcParseError(e instanceof Error ? e.message : String(e), source, 0);
    }
}
/**
 * Parse the `name` attribute of a <style> tag.
 *
 * Returns `undefined` when absent (caller falls back to {@link DEFAULT_STYLE_NAME}).
 * The value becomes a real identifier in the generated module, so it is
 * validated here rather than surfacing later as a SyntaxError from esbuild.
 */
function parseNameAttr(attrs, source, position) {
    const m = /\bname\s*=\s*["']([^"']*)["']/.exec(attrs);
    if (!m)
        return undefined;
    const raw = m[1].trim();
    if (!raw)
        return undefined;
    if (!/^[A-Za-z_$][\w$]*$/.test(raw)) {
        throw new SfcParseError(`<style name="${raw}"> is not a valid identifier. It becomes ` +
            `\`const ${raw} = css\\\`…\\\`\` in the generated module, so use a plain ` +
            `JavaScript name (e.g. name="localStyle").`, source, position);
    }
    return raw;
}
/**
 * Parse the `lang` attribute from a <style> tag.
 *
 * Only `css`, `scss` and `sass` are recognized. An unknown value throws rather
 * than silently falling back to `css`: `lang="postcss"` / `lang="less"` would
 * otherwise be shipped verbatim and fail inside `adoptedStyleSheets` with no
 * hint that the .ce pipeline never supported it.
 */
function parseLangAttr(attrs, source, position) {
    const m = /\blang\s*=\s*["']([^"']*)["']/.exec(attrs);
    if (!m)
        return 'css';
    const raw = m[1].trim().toLowerCase();
    if (!raw)
        return 'css';
    if (raw !== 'css' && raw !== 'scss' && raw !== 'sass') {
        throw new SfcParseError(`Unsupported <style lang="${m[1]}">. Supported languages: css, scss, sass.`, source, position);
    }
    return raw;
}
/**
 * Strip HTML comments from template content.
 * Handles nested comments and comments containing ${...} expressions.
 */
function stripHtmlComments(html) {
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
function isFlatCss(css) {
    let depth = 0;
    let atRule = false;
    for (let i = 0; i < css.length; i++) {
        const ch = css[i];
        if (ch === '{') {
            if (depth === 0) {
                // Everything between the previous rule's `}` and this `{` is the
                // selector — an at-rule there means the block is not plain CSS.
                if (/@/.test(selectorBefore(css, i)))
                    atRule = true;
            }
            depth++;
            if (depth > 1)
                return false; // nested rule
        }
        else if (ch === '}') {
            depth--;
            if (depth < 0)
                return false; // unbalanced — don't touch it
        }
    }
    return depth === 0 && !atRule;
}
/** The text preceding `pos`, trimmed to the current statement. */
function selectorBefore(css, pos) {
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
function mergeCssRules(css) {
    // Match CSS rules: selector { declarations }
    const RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
    const rules = new Map();
    let m;
    while ((m = RULE_RE.exec(css)) !== null) {
        const selector = m[1].trim();
        const declarations = m[2].trim();
        // Skip @-rules (like @media, @keyframes) - don't merge them
        if (selector.startsWith('@'))
            continue;
        const existing = rules.get(selector);
        if (existing) {
            // Merge declarations, avoiding duplicates
            const existingProps = new Set();
            const PROP_RE = /([^:]+):/g;
            let pm;
            while ((pm = PROP_RE.exec(existing)) !== null) {
                existingProps.add(pm[1].trim());
            }
            const newDecls = [];
            const DECL_RE = /([^:]+):([^;]+);/g;
            let dm;
            while ((dm = DECL_RE.exec(declarations)) !== null) {
                const prop = dm[1].trim();
                if (!existingProps.has(prop)) {
                    newDecls.push(`${prop}: ${dm[2].trim()};`);
                }
            }
            if (newDecls.length > 0) {
                rules.set(selector, existing + ' ' + newDecls.join(' '));
            }
        }
        else {
            rules.set(selector, declarations);
        }
    }
    // Rebuild CSS from merged rules
    const result = [];
    for (const [selector, declarations] of rules) {
        result.push(`${selector} { ${declarations} }`);
    }
    return result.join('\n');
}
/** Error class for SFC parsing errors with position information */
class SfcParseError extends Error {
    constructor(message, source, position) {
        super(message);
        this.source = source;
        this.position = position;
        this.name = 'SfcParseError';
    }
    /** Get line and column information for error reporting */
    getLocation() {
        const lines = this.source.slice(0, this.position).split('\n');
        return {
            line: lines.length,
            column: lines[lines.length - 1].length + 1,
        };
    }
}
exports.SfcParseError = SfcParseError;
//# sourceMappingURL=parser.js.map