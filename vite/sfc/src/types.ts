/** Parsed sections from a .ce file */
export interface SfcSections {
  /** Raw HTML content inside <template> */
  template?: string;
  /** Raw TypeScript/JavaScript content inside <script> */
  script?: string;
  /**
   * 0-based offset of the `<script>` body in the `.ce` source.
   *
   * Structural errors (`script-rules.ts`) report offsets relative to the script
   * body; this is what maps them back onto the real file so `SfcParseError` can
   * point at the offending line instead of line 1.
   */
  scriptOffset?: number;
  /** Parsed style blocks */
  styles: SfcStyleBlock[];
  /**
   * Name of the *first* explicitly named `<style name="…">` constant.
   *
   * Kept for backwards compatibility: constants are now resolved per scope
   * group (`resolveStyleGroups`), and each block carries its own {@link
   * SfcStyleBlock.name}. Read that instead — this field only records what the
   * first named block said.
   */
  styleName?: string;
  /** Raw content inside <cssvar> */
  cssVars?: string;
}

/**
 * Style language of a `<style>` block.
 *
 * `scss` / `sass` are compiled to CSS during the .ce transform (dart-sass), so
 * what reaches `css`` ` is always plain CSS. `sass` means the indented syntax
 * (`syntax: 'indented'`), not "SCSS".
 */
export type SfcStyleLang = 'css' | 'scss' | 'sass';

/** A single <style> block with its scope configuration */
export interface SfcStyleBlock {
  /** CSS content */
  content: string;
  /** Scope levels */
  scope: Array<'inner' | 'host' | 'global'>;
  /** Style language (default `css`). Non-css blocks are compiled before codegen. */
  lang: SfcStyleLang;
  /**
   * 1-based line of the block's first content line in the `.ce` file.
   * Used to turn dart-sass's block-relative positions into file positions.
   */
  line?: number;
  /**
   * Constant name for this block's scope group (`<style name="…">`).
   *
   * Blocks are grouped by scope, one group per scope set, and each group
   * compiles into a single module-level constant. A `name` applies to its own
   * group only — two blocks of the same group must agree.
   */
  name?: string;
}

/**
 * Options for the SFC Vite plugin.
 *
 * There is deliberately no `jsx` switch: a `.ce` template is always HTML with
 * `${…}` interpolations, and one with `type="jsx"` is rejected at parse time.
 */
export interface SfcPluginOptions {
  /** File filter function. Return false to skip a file. */
  filter?: (id: string) => boolean;
  /** Include patterns applied on top of the `.ce` extension check. */
  include?: RegExp[];
  /**
   * ES target for the TypeScript → JavaScript lowering pass (default `es2022`).
   */
  target?: string;
  /**
   * Raw TS compiler options handed to the TypeScript → JavaScript lowering
   * pass. Defaults to the legacy decorator configuration compelem requires
   * (`experimentalDecorators`, `useDefineForClassFields: false`).
   */
  tsconfigRaw?: Record<string, unknown>;
  /**
   * Extra options forwarded to dart-sass `compileString` for
   * `<style lang="scss">` / `<style lang="sass">` blocks.
   *
   * `syntax` and `url` are managed by the plugin: overriding `syntax` per block
   * would make `lang` meaningless, and `url` is what makes `@use './tokens'`
   * resolve relative to the `.ce` file.
   */
  sassOptions?: Record<string, unknown>;
  /**
   * How convention violations (E-*, reported by @compelem/compiler) are
   * handled. Defaults to `'error'`, matching `compelemCompiler()`.
   *
   * Without this, the same component would block the build as a `.ts` file and
   * pass silently as a `.ce` file.
   */
  conventions?: 'error' | 'warn' | 'silent';
  /** Print per-file compiler diagnostics. */
  verbose?: boolean;
  /** Cross-file component tag registry; scanned from `root` when omitted. */
  knownTags?: Iterable<string>;
}
