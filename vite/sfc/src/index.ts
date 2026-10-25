import type { Plugin } from 'vite';
import { transformWithEsbuild } from 'vite';
import {
  collectDiagnostics,
  compileSource,
  reportConventionDiagnostics,
  scanKnownTags,
} from '@compelem/compiler';
import { parseSfc, SfcParseError } from './parser.js';
import { checkScriptClasses } from './script-rules.js';
import { createBaseResolver } from './base-resolver.js';
import { generateCode } from './codegen.js';
import {
  compileStyleBlocks,
  SassUnavailableError,
  SfcStyleError,
} from './style-compiler.js';
import type { SfcPluginOptions } from './types.js';

/** `.ce` files plus the sources that can declare components the tag registry needs. */
const KNOWN_TAG_EXT = /\.(ce|ts|tsx)$/;

/**
 * Vite plugin for compelem Single File Components (.ce files).
 *
 * Parses .ce files with <template>, <script>, <style>, and <cssvar> sections
 * and compiles them into compelem modules.
 *
 * Since compelem 0.30 the component decorators (@prop/@state/@computed/
 * @query/@watch) are compile-time no-ops — their semantics live in
 * `@compelem/compiler`. The .ce pipeline is therefore two-stage:
 *
 *   1. this plugin turns the .ce sections into a standard TypeScript module
 *      (class with legacy decorators + `render() { return h`...` }`);
 *   2. the compiler compiles that module (extracting `__ce_static__`,
 *      generating accessors / update points) and its output is returned.
 *
 * A `.ce` template is **always** HTML with `${…}` interpolations. There is no
 * JSX flavour: `<template type="jsx">` is rejected at parse time. JSX, when you
 * want it, belongs in a `.tsx` module — that path never goes through this
 * plugin.
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import { defineConfig } from 'vite';
 * import compelemSfc from 'vite-plugin-compelem-sfc';
 *
 * export default defineConfig({
 *   plugins: [compelemSfc()],
 * });
 * ```
 */
export function compelemSfc(options: SfcPluginOptions = {}): Plugin {
  const { filter, include, sassOptions = {} } = options;
  const convMode = options.conventions ?? 'error';

  let root = process.cwd();
  // Cross-file known component tags, accumulated at buildStart — the same
  // registry `compelemCompiler()` maintains, so `.prop` targets on components
  // declared in any file (`.ce` or `.ts`) validate correctly.
  const knownTags = new Set<string>();
  if (options.knownTags) for (const t of options.knownTags) knownTags.add(t.toLowerCase());
  let scanned = false;

  return {
    name: 'vite-plugin-compelem-sfc',
    enforce: 'pre',

    configResolved(config: { root?: string }) {
      if (config?.root) root = config.root;
    },

    buildStart() {
      if (scanned) return;
      scanned = true;
      scanKnownTags(root, knownTags, { extensions: KNOWN_TAG_EXT });
    },

    async transform(code: string, id: string) {
      // Only process .ce files
      if (!id.endsWith('.ce')) return null;
      if (filter && !filter(id)) return null;
      if (include && !include.some(re => re.test(id))) return null;

      // Lazy fallback for pure-API callers that never ran buildStart.
      if (!scanned) {
        scanned = true;
        scanKnownTags(root, knownTags, { extensions: KNOWN_TAG_EXT });
      }

      try {
        // 1. Parse the .ce file
        const sections = parseSfc(code);

        // 1b. Structural rules for `<script>`: exactly one exported CompElem
        //     subclass owns the template. Every other shape used to compile and
        //     produce a blank component with a clean console — see
        //     `script-rules.ts` for the case table. A `.ce` without `<template>`
        //     is a plain module and is exempt.
        //
        //     Base-class resolution follows `import` edges (base-resolver.ts):
        //     a base declared in another module used to be an unconditional
        //     build error, which rejected the shape every real project has.
        //     Verdicts that cannot be decided statically (alias imports, bare
        //     packages) degrade to a warning — they never block the build.
        const script = sections.script ?? '';
        const scriptIssues = checkScriptClasses(script, {
          hasTemplate: !!sections.template,
          resolveExternal: sections.script
            ? createBaseResolver(id.split('?')[0], script)
            : undefined,
        });
        const scriptErrors = scriptIssues.filter(i => i.severity === 'error');
        if (scriptErrors.length > 0) {
          throw new SfcParseError(
            scriptErrors.map(i => i.message).join('\n\n'),
            code,
            (sections.scriptOffset ?? 0) + scriptErrors[0].offset
          );
        }
        for (const w of scriptIssues) {
          if (w.severity !== 'warning') continue;
          this.warn(`[vite-plugin-compelem-sfc] ${w.message}\n  in ${id}`);
        }

        // 2. Compile <style lang="scss"> / <style lang="sass"> into plain CSS,
        //    in place. Must run before codegen: the CSS text is embedded into a
        //    template literal there, so it has to be final by then.
        if (sections.styles.some(s => s.lang !== 'css')) {
          try {
            const deps = await compileStyleBlocks(sections.styles, id, sassOptions);
            // Register `@use` / `@import` targets with Vite: without this,
            // editing `_tokens.scss` leaves every .ce that uses it stale.
            for (const dep of deps) this.addWatchFile?.(dep);
          } catch (err: any) {
            if (err instanceof SassUnavailableError || err instanceof SfcStyleError) {
              this.error(`[vite-plugin-compelem-sfc] ${err.message}\n  in ${id}`);
            }
            throw err;
          }
        }

        // 3. Generate the TypeScript module (decorators kept verbatim)
        const tsSource = generateCode(sections);

        // 4. Hand the module to the compiler. `compileSource` is the
        // "already decided to compile" entry point: the virtual module keeps
        // the `.ce` id (so source maps point at the real file) while
        // `defaultInclude` only accepts `.ts`/`.tsx`, and passing
        // `include: () => true` used to bypass every guard, not just the
        // extension check. The compiler extracts __ce_static__, generates
        // accessors / update points and removes the decorators — the same
        // compilation a hand-written `.ts` component goes through.
        let compiled;
        try {
          compiled = compileSource(tsSource, id, {
            knownTags,
            verbose: options.verbose,
          });
        } catch (err: any) {
          if (err && err.name === 'StaticAnalysisError') {
            // The component cannot be compiled (D-series gate). Surface the
            // compiler's reasons verbatim — they carry the fix.
            this.error(
              `[vite-plugin-compelem-sfc] ${err.message}\n  in ${id}`
            );
          }
          throw err;
        }

        // 5b. Convention violations (E-*) — the same check a `.ts` component
        // gets from `compelemCompiler()`. Without this, moving a component
        // into a .ce file silently downgrades an error to nothing.
        if (convMode !== 'silent') {
          reportConventionDiagnostics(
            collectDiagnostics(compiled, tsSource, id, root),
            convMode,
            this,
            '[vite-plugin-compelem-sfc]'
          );
        }

        if (options.verbose) {
          for (const d of compiled.diagnostics) {
            console.log(
              `[vite-plugin-compelem-sfc] ${id} :: ${d.className} → 编译(${d.viewDeps} deps)`
            );
          }
        }

        // 5c. Lower TypeScript → JavaScript.
        //
        // Vite applies esbuild's TS transform based on the *file extension*,
        // and `.ce` is unknown to it — so without this step the module would
        // reach the browser with legacy decorators (`@tag(...)`) and type
        // annotations still in place, which is a hard SyntaxError at parse
        // time (and, as a side effect, its imports never even get requested).
        // `transformWithEsbuild` is used rather than esbuild directly so the
        // binary already bundled with Vite is reused.
        const lowered = await transformWithEsbuild(compiled.code, id, {
          target: options.target ?? 'es2022',
          loader: 'ts',
          tsconfigRaw: options.tsconfigRaw ?? {
            compilerOptions: {
              experimentalDecorators: true,
              // compelem relies on legacy (assignment) field semantics: with
              // `useDefineForClassFields` the emitted accessors would shadow
              // property initializers.
              useDefineForClassFields: false,
            },
          },
          sourcemap: false,
        });

        return {
          code: lowered.code,
          // `compiled.map` maps the compiler's output back to the original
          // `.ce` source. It is the more useful hop to keep, and both stages
          // are line-preserving here. The cast bridges the compiler's
          // `sourcesContent: (string | null)[]` with rollup's expectation.
          map: (compiled.map as any) ?? null,
        };
      } catch (err) {
        if (err instanceof SfcParseError) {
          const loc = err.getLocation();
          this.error(
            `[vite-plugin-compelem-sfc] ${err.message}\n  at ${id}:${loc.line}:${loc.column}`
          );
        }
        throw err;
      }
    },
  };
}

export default compelemSfc;

// Re-export types
export type {
  SfcPluginOptions,
  SfcSections,
  SfcStyleBlock,
  SfcStyleLang,
} from './types.js';
export { SfcParseError, parseSfc, resolveStyleGroups } from './parser.js';
export type { SfcStyleGroup } from './parser.js';
export { generateCode } from './codegen.js';
export { SassUnavailableError, SfcStyleError } from './style-compiler.js';
