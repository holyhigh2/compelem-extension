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
`>= 0.30.0-beta.6`; template / decorator violations (D-series static-analysis
gate and E-* conventions) fail the build with the compiler's own diagnostics.

> **0.3.0 needs `@compelem/compiler >= 0.30.0-beta.6`, not `beta.4` / `beta.5`.**
> The plugin imports `compileSource`, `scanKnownTags` and `collectDiagnostics` —
> three entry points that first shipped in `beta.5`. `.ce` support for
> `@resource` first shipped in `beta.6`: older compilers leave the no-op
> decorator and the field in place, so `this.rows` is `undefined` with no
> warning. `npm i vite-plugin-compelem-sfc` pulls `beta.6` automatically; only
> a lockfile that pinned `beta.4` / `beta.5` needs an explicit
> `npm i @compelem/compiler@0.30.0-beta.6`.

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

Every section tag must start at column 0. Its body normally starts on the next
line — that is the canonical shape, and what the VS Code extension's formatter
writes. A body that starts on the tag line (`<style scope="inner">.a{}</style>`)
is still parsed, because that is the shape produced when an editor formatter
splices a body back onto its tag; before this was tolerated the whole block was
skipped **silently**, so the component built with that CSS missing.

### `<template>` owns `render()`

`<template>` compiles to `render() { return h\`…\` }` and the method is injected
at the end of the class body. A `.ce` must therefore **not** also declare its own
`render()`: two methods of the same name are legal JavaScript, the later one
wins, and the hand-written one would vanish with a clean console. This is a
build error.

```html
<!-- ✗ build error -->
<script>
@tag('ce-a')
export class A extends B {
  render() { return h`<div>${this.count}</div>` }
}
</script>
<template><div>${this.count}</div></template>
```

If the original `render()` had statements before `return h\`…\``, hoist them into
a `computed` or a plain method first — `<template>` can only hold the view.

HTML comments inside `<template>` are stripped before compiling: a comment is
not part of the render tree, and keeping it would turn a documented `${…}` in a
comment into a real interpolation. Write notes that must survive next to the
`<script>` section instead.

## Script shape

A `.ce` that has a `<template>` must declare **exactly one** top-level class in
`<script>`, that class must be `export`ed, and its base must resolve to
`CompElem` — directly, through a `compelem` alias (`import { CompElem as Base }`),
through a class imported from another module, or through a mixin call
(`extends Virtualized(AppearanceElem)`).

```html
<script>
import { CompElem, tag, state } from 'compelem';
import { AppearanceElem } from '../base/Appearance';

@tag("my-counter")
export class MyCounter extends AppearanceElem {
  @state count = 0;
}
</script>
```

Anything else is a build error (`E-CE-CLASS-COUNT` / `E-CE-CLASS-EXPORT` /
`E-CE-CLASS-BASE`). Since 0.3.0 this is enforced rather than assumed, because
every other shape used to compile **silently wrong**: the generator injected
`render()` at the file's last `}`, so

| `<script>` shape | what used to happen |
|---|---|
| component, then a helper class | `render()` landed in the helper; the component got `noView: true` — a blank element, clean console |
| two component classes | only the last one got `render()` |
| component, then a top-level `if` / `function` | injection landed inside that block → `Expected ";" but found "{"` |
| `@tag(...) class X extends HTMLElement` | compiled fine, but the whole reactivity layer was inert |

Since 0.3.0 the injection anchor is the closing brace of the class carrying
`@tag(...)`, found by a real scanner (strings, template literals, comments and
**regex literals** are skipped). Module-level code after the component class is
therefore fine — a `STACK` registry, an `onEsc` handler, an exported enum:

```html
<script>
@tag('ce-a')
export class A extends B { count = 1 }

const STACK = new Set<A>()
export function onEsc() { STACK.forEach(v => { v.dirty = false }) }
</script>
```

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

## Base resolution

The base-class check follows `import` edges, so a shared base module is not a
build error:

| `<script>` base | verdict |
|---|---|
| `extends CompElem` (or a `compelem` alias) | ok |
| `extends AppearanceElem` where that class is imported and reaches `CompElem` | ok — the chain is followed across files |
| `extends Outer(Virtualized(AppearanceElem))` | ok — each mixin level is followed through its **first argument** |
| `extends Virtualized(HTMLElement)` | **error** — the chain bottoms out below `CompElem` |
| `extends NoSuchThing` | **error** — undefined identifier |
| `extends Base` imported via `@/alias` or a bare package | **warning** — not statically decidable |
| cyclic `A extends B` / `B extends A` | **warning** — not decidable |

Two consequences worth knowing:

- **Warnings do not block the build.** They are emitted through `this.warn` and
  name the component. If a component has no reactive behaviour at runtime, that
  warning is the first thing to look at.
- Only **relative** specifiers are followed (`./base/Appearance`). Alias and
  bare-package bases need the bundler's resolver, which is not available
  synchronously here, so they degrade to `unknown` instead of guessing.

Resolution is lexical — an `import`/`class`/`extends` walk with a depth limit of
16 and a per-`mtime` module cache — not a type check. `typescript` is not a
dependency of this plugin and that is deliberate; the verdict only has to answer
"does this chain reach `CompElem`", which does not need a type checker.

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
| `css\`...\`` inside `<script>` | `@compelem/compiler` (dart-sass, built in) |

The split is deliberate: `<script>`-level `css\`` is a normal compelem source
construct, so the compiler's Vite plugin rewrites it; `<style>` is
a `.ce`-only section, so the .ce plugin owns it.

### One group per scope

`<style>` blocks are grouped by `scope`, and each group is independent:

| `scope` | constant | getter |
|---|---|---|
| `inner` (default) | `__ceStyle` | `css` |
| `host` | `__ceHostStyle` | `hostCss` |
| `global` | `__ceGlobalStyle` | `globalCss` |
| `inner global` (multi) | `__ceStyle` | `css` |

So one `.ce` can carry inner *and* host styles without them colliding:

```html
<style scope="inner">:host(ce-field) { display: block }</style>
<style scope="host">ce-field:focus-within { outline: none }</style>
```

The getter names matter: `csscope()` routes sheets by its *scope arguments*,
not by the property it decorates, so naming the host sheet `css` would work at
runtime and then vanish the moment the same class also declares an inner `css`
— two same-named getters are legal JavaScript and the later one wins silently.
Blocks of the *same* group merge into one constant and must agree on `name`
(`<style name="…">`), otherwise the build fails.

### `<style>` compiles to a constant, not a getter

`<style>` becomes

```ts
const __ceStyle = css`…`;
```

at module scope, so one sheet instance is shared by every instance of the
component — the same guarantee a `?tmpl` import or a `styleSheets.ts` singleton
gives the hand-written `.ts` components this one has to stay compatible with.

**The constant name is an implementation detail and never appears in `<script>`.**

- No getter for that group → the plugin injects the default one:

  ```ts
  @csscope(Csscope.INNER)
  static get css() { return __ceStyle }
  ```

- The script declares that getter → the author's array *is* the cascade order,
  and it is kept verbatim. The group's sheet is contributed from a **second
  getter on the same scope** instead.

That second rule is what makes multiple sheets expressible:

```html
<script>
import { formStyleSheet } from '../styleSheets'
import { inputStyleSheet } from './styleSheets'

@tag('ce-input-number-range')
export class InputNumberRange extends RangeInput {
  @csscope(Csscope.INNER)
  static get css() {
    return [formStyleSheet, inputStyleSheet]   // local <style> lands after this
  }
}
</script>
```

The author writes exactly what the equivalent `.ts` component writes; the
plugin appends:

```ts
@csscope(Csscope.INNER)          // injected
static get innerStyle() { return __ceStyle }
```

`csscope()` appends per getter and class-body order is cascade order, so the
local block still lands **last** — after the shared sheets, exactly where it sat
when it had to be spelled `[formStyleSheet, inputStyleSheet, __ceStyle]`.

| Shape | Result |
|---|---|
| no getter for that group | default getter injected, returns the group's constant |
| hand-written getter | kept verbatim; `@csscope(...)` added above it if missing; the sheet is registered from an injected `<scope>Style` getter |
| hand-written getter that references the constant itself | kept verbatim, no extra getter — registering it twice would push the same sheet into the same scope twice |
| a constant referenced, no matching `<style>` | **build error** |

`<style name="localStyle">` renames the constant; that also puts it back in the
author's hands (reference it if you want it, nothing is injected). Array order is
cascade order, so the local block normally goes last. Array elements may come
from either channel — a `?tmpl` default import or a `new CSSStyleSheet()`
singleton from a `styleSheets.ts` — because both are module-scoped instances and
the array just holds references.

**Do not inline a shared sheet.** `<style lang="scss">@use "./shared.scss";`
copies the CSS into every component that uses it — the 11 Input variants would
each carry a private copy of the same 9.7 KB and a separate parsed sheet.
`@use` is for CSS private to one component; anything shared belongs in
`<script>` as an imported module.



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
