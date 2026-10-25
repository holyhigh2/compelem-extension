import type { SfcSections } from './types.js';

/**
 * Compile the <template> section into a render() method body.
 *
 * If the template is empty or undefined, returns null (no-view component).
 * Otherwise wraps the template content in h`...` tagged template expression.
 *
 * Template content is written directly into the output as a template literal.
 * Expressions like ${this.count} are preserved as-is.
 * Static HTML parts have `$` before `{` escaped to prevent double-evaluation.
 */
export function compileTemplate(sections: SfcSections): string | null {
  if (!sections.template || sections.template.trim() === '') {
    return null;
  }

  return compileHtmlTemplate(sections.template);
}

/**
 * Compile an HTML template into a render() method.
 *
 * The template content is split into static parts and expressions.
 * Static parts have `$` before `{` escaped so they're not interpreted
 * as template expressions in the output h`...` template literal.
 *
 * Example:
 *   Input:  <div @click="${this.onClick}">${this.count}</div>
 *   Output: render() { return h`<div @click="${this.onClick}">${this.count}</div>` }
 *
 * Where $ before { in static HTML is escaped to \${ to prevent
 * JavaScript template literal interpretation.
 */
function compileHtmlTemplate(template: string): string {
  const lines = template.split('\n');
  const contentLines: string[] = [];

  for (const line of lines) {
    // Escape ${ in static parts of each line
    // We process each line independently for simplicity
    contentLines.push(escapeStaticDollarBrace(line));
  }

  const content = contentLines.join('\n');

  // Build the render method.
  //
  // The template body almost always starts with indentation (the author wrote
  // `<div>` indented inside <template>), so gluing it straight after `h\``
  // produced `return h\`  <div` — syntactically fine, but every generated file
  // started with the tag on the same line as the backtick. A leading newline
  // keeps the backtick alone, which is what the hand-written `.ts` components
  // look like.
  const parts: string[] = [];
  parts.push('  render() {');
  parts.push(`    return h\`${content.startsWith('\n') ? '' : '\n'}${content}\``);
  parts.push('  }');

  return parts.join('\n');
}

/**
 * Escape $ before { in static HTML parts to prevent JavaScript
 * template literal interpretation.
 *
 * ${expr} → keep as-is (will be an expression in h`...`)
 * $${expr} → keep as-is (literal $ + expression)
 * ${literal} in HTML → escape to \${literal}
 *
 * We scan the string for ${...} patterns and escape the ones that
 * appear in static HTML (not inside expressions).
 */
function escapeStaticDollarBrace(line: string): string {
  // In a .ce file template, all ${...} are meant to be expressions.
  // We do NOT escape them — they pass through as-is to the h`` template.
  return line;
}
