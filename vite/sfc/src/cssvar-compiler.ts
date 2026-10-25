import type { SfcSections } from './types.js';

/**
 * Compile the <cssvar> section into a get cssVars() getter.
 *
 * Input format (declarative):
 *   <cssvar>
 *     bgColor: this.count > 10 ? 'red' : 'blue';
 *     size: this.large ? '24px' : '16px';
 *     opacity: 1;
 *   </cssvar>
 *
 * Output:
 *   get cssVars() {
 *     return {
 *       'bg-color': this.count > 10 ? 'red' : 'blue',
 *       'size': this.large ? '24px' : '16px',
 *       'opacity': 1,
 *     }
 *   }
 */
export function compileCssVars(sections: SfcSections): string | null {
  if (!sections.cssVars || sections.cssVars.trim() === '') {
    return null;
  }

  const entries = parseCssVarEntries(sections.cssVars);
  if (entries.length === 0) {
    return null;
  }

  const lines: string[] = [];
  lines.push('  get cssVars() {');
  lines.push('    return {');

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const cssKey = camelToKebab(entry.key);
    const comma = i < entries.length - 1 ? ',' : '';
    lines.push(`      '${cssKey}': ${entry.value}${comma}`);
  }

  lines.push('    }');
  lines.push('  }');

  return lines.join('\n');
}

interface CssVarEntry {
  key: string;
  value: string;
}

/**
 * Parse the declarative cssvar content into key-value entries.
 *
 * Each line is: `key: expression;`
 * - key: identifier (camelCase or kebab-case)
 * - expression: any JavaScript expression (may contain ternary, function calls, etc.)
 * - semicolon is optional for the last entry
 */
function parseCssVarEntries(content: string): CssVarEntry[] {
  const entries: CssVarEntry[] = [];
  const lines = content.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('/*')) {
      continue;
    }

    // Find the first colon that separates key from value
    const colonIndex = findKeyColonSeparator(line);
    if (colonIndex === -1) {
      continue;
    }

    const key = line.slice(0, colonIndex).trim();
    let value = line.slice(colonIndex + 1).trim();

    // Remove trailing semicolon
    if (value.endsWith(';')) {
      value = value.slice(0, -1).trim();
    }

    // Validate key: must be a valid JavaScript identifier
    if (!/^[a-zA-Z_$][\w$]*$/.test(key)) {
      continue;
    }

    if (value) {
      entries.push({ key, value });
    }
  }

  return entries;
}

/**
 * Find the colon separator between key and value.
 * Handles cases where the value contains colons (e.g., ternary operators).
 *
 * The key must be a simple identifier, so we look for the first colon
 * after the key identifier.
 */
function findKeyColonSeparator(line: string): number {
  // Find the end of the key identifier
  let i = 0;
  while (i < line.length && /[a-zA-Z0-9_$]/.test(line[i])) {
    i++;
  }

  // Skip whitespace after key
  while (i < line.length && /\s/.test(line[i])) {
    i++;
  }

  // Expect colon at this position
  if (i < line.length && line[i] === ':') {
    return i;
  }

  return -1;
}

/**
 * Convert camelCase to kebab-case.
 *
 * Examples:
 *   bgColor → bg-color
 *   fontSize → font-size
 *   opacity → opacity
 *   myLongVarName → my-long-var-name
 */
function camelToKebab(str: string): string {
  return str.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}
