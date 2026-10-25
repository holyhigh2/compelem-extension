# vite-plugin-compelem-sfc

Vite plugin for compelem Single File Components (`.ce` files).

## Usage

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import compelemSfc from 'vite-plugin-compelem-sfc';

export default defineConfig({
  plugins: [compelemSfc()],
});
```

## Two-stage pipeline (compelem >= 0.30)

Since compelem 0.30, `@prop` / `@state` / `@computed` / `@query` / `@watch`
(and friends) are compile-time decorators: the runtime functions are no-ops
and all semantics live in `@compelem/compiler`. The `.ce` pipeline therefore
runs in two stages:

1. this plugin parses the sections and generates a standard TypeScript module
   (class with legacy decorators, `render() { return h\`...\` }`, auto-imported
   identifiers for every family decorator the script uses);
2. `@compelem/compiler` compiles that module — extracting `__ce_static__`,
   generating accessors / update points, stripping the decorators — exactly
   like a hand-written `.ts` component.

Consequences: the plugin requires `compelem` and `@compelem/compiler`
`>= 0.30.0-beta`; template / decorator violations (D-series static-analysis
gate and E-* conventions) fail the build with the compiler's own diagnostics.

## .ce File Format

```html
<template>
  <div class="counter">${this.count}</div>
</template>

<script>
import { CompElem, tag, state } from 'compelem';

@tag("my-counter")
export class MyCounter extends CompElem {
  @state count = 0;
}
</script>

<style scope="inner">
.counter { color: red; }
</style>

<cssvar>
bgColor: this.count > 5 ? 'red' : 'blue';
</cssvar>
```

A `.ce` template is **always** HTML with `${…}` interpolations. There is no JSX
flavour: `<template type="jsx">` is rejected at parse time (since 0.3.0) with a
message pointing at the fix. JSX, when you want it, belongs in a `.tsx` module —
that file never goes through this plugin.

## Script shape

A `.ce` that has a `<template>` must declare **exactly one** top-level class in
`<script>`, that class must be `export`ed, and its base must resolve to
`CompElem` — directly, through a `compelem` alias (`import { CompElem as Base }`),
or through a mixin call (`extends withGreet(CompElem)`).

```html
<script>
import { CompElem, tag, state } from 'compelem';

@tag("my-counter")
export class MyCounter extends CompElem {
  @state count = 0;
}
</script>
```

Anything else is a build error (`E-CE-CLASS-COUNT` / `E-CE-CLASS-EXPORT` /
`E-CE-CLASS-BASE`). Since 0.4.0 this is enforced rather than assumed, because
every other shape used to compile **silently wrong**: the generator injected
`render()` at the file's last `}`, so

| `<script>` shape | what used to happen |
|---|---|
| component, then a helper class | `render()` landed in the helper; the component got `noView: true` — a blank element, clean console |
| two component classes | only the last one got `render()` |
| component, then a top-level `if` / `function` | injection landed inside that block → `Expected ";" but found "{"` |
| `@tag(...) class X extends HTMLElement` | compiled fine, but the whole reactivity layer was inert |

Rules of thumb:

- A `.ce` **without** `<template>` is a plain module — it may export functions
  and constants and needs no component class.
- Helper classes inside `<script>` are not allowed at the top level. If you need
  a base class or a bundle of helpers, wrap it in a mixin factory — classes
  inside a function body are function-scoped and do not count:

  ```js
  function withGreet(Base) {
    class WithGreet extends Base { greet() { return "hi"; } }
    return WithGreet;
  }

  @tag("my-counter")
  export class MyCounter extends withGreet(CompElem) { … }
  ```

## Styles

### `<style lang>` — plain CSS and SCSS

```html
<style lang="scss" scope="host">
@use './assets/tokens' as t;

.card {
  border-radius: t.$radius;
  .title { color: t.$accent; }
}
</style>
```

`lang` accepts `css` (default), `scss` and `sass` (indented syntax). Any other
value fails the build — `lang="less"` used to be shipped verbatim and die inside
`adoptedStyleSheets` with no hint about where the support ends.

`scss` / `sass` blocks are compiled by dart-sass during `transform`, before
codegen, and land as compressed CSS:

- `@use` / `@import` resolve relative to the `.ce` file itself, and
  `node_modules` is on the load path;
- every file pulled in by `@use` is registered with Vite (`addWatchFile`), so
  editing `_tokens.scss` invalidates the `.ce` that uses it;
- sass is an **optional peer dependency**: `npm i -D sass`. Without it the
  failing `.ce` points at that command.

### Two style channels

| Where | Compiled by |
|---|---|
| `<style lang="scss">` | this plugin (dart-sass, built in) |
| `css\`...\`` inside `<script>` | `vite-plugin-compelem-scss` — its `include` must cover `.ce` |

The split is deliberate: `<script>`-level `css\`` is a normal compelem source
construct, and the scss plugin already rewrites it in `.ts` files. `<style>` is
a `.ce`-only section, so the .ce plugin owns it.

### Scope must be uniform

All `<style>` blocks of one component share a single scope set. `csscope()`
applies every scope to every sheet, so "different styles per scope" is not
expressible at runtime. Mixed scopes fail the build with a hint to merge them
into `<style scope="inner host">` — previously the extra blocks were silently
folded into the first block's scope.

### Escaping

Style text is escaped before it is embedded into the `css\`\`` template literal
(`\`, `` ` ``, `${`). This is load-bearing: `.x::before { content: "\201C" }`
unescaped is a legacy octal escape inside a template literal, whose cooked value
is `undefined` — `strings.join('')` then yields `""` and **the whole stylesheet
silently disappears**.

## Options

| Option | Type | Default | Notes |
|---|---|---|---|
| `filter` | `(id: string) => boolean` | — | return `false` to skip a file |
| `include` | `RegExp[]` | — | applied on top of the `.ce` check |
| `conventions` | `'error' \| 'warn' \| 'silent'` | `'error'` | E-* conventions from the compiler; same switch as `compelemCompiler()` |
| `sassOptions` | `object` | `{}` | forwarded to `compileString`; `syntax` / `url` are managed by the plugin |
| `verbose` | `boolean` | `false` | print per-component compiler diagnostics |
| `knownTags` | `Iterable<string>` | auto-scanned | cross-file component tag registry |
| `target` | `string` | `'es2022'` | esbuild target for the TS → JS pass |
| `tsconfigRaw` | `object` | legacy decorators | see below |

`conventions` is why a component that blocks the build as `.ts` also blocks it
as `.ce`: the plugin reports `@compelem/compiler`'s convention diagnostics
instead of only catching `StaticAnalysisError`.
