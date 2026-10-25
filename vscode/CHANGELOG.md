# Changelog

## 0.4.0 — 2026-10-25

First release with `.ce` single-file component support. The extension now covers
both halves of compelem: the `` h`…` `` templates inside `.ts` / `.tsx`, and the
whole `.ce` file (`<template>` / `<script>` / `<style>` / `<cssvar>`).

### Added

- **`.ce` files are now a first-class language** (`compelem-ce`, grammar
  `text.html.compelem-ce`) with a file icon, so `.ce` no longer opens as plain
  text.
- **Section folding** for `<template>` / `<script>` / `<style>` / `<cssvar>` and
  for every multi-line `{ … }` block inside `<script>` and `<style>`. Braces
  inside strings, comments, template-literal interpolations and regular
  expressions are ignored.
- **Embedded formatting**: the `<script>` / `<style>` / `<cssvar>` bodies are
  formatted by VS Code's own TypeScript / CSS formatters and indented one level
  below their section tag. `compelem.format.embeddedIndent: "flush"` keeps them
  at column 0; `compelem.format.embeddedSections: false` disables the pass.
- **Real TypeScript in `.ce`**: completion, hover and go-to-definition inside
  `<script>`, inside `<template>` expressions and inside `<cssvar>` values are
  forwarded to VS Code's built-in TypeScript language service, so types, methods
  and inherited members resolve exactly as in a `.ts` file.
  `compelem.completion.embedded` turns the forwarding off.
- **Section tag completion** for `<style>`: `lang` (`css` / `scss` / `sass`) and
  `scope` (`inner` / `host` / `global`, whitespace-separated multi-value).
- **Directive-branch markup in `.ce`**: the `` () => h`…` `` inside
  `${ifElse(…)}` / `${forEach(…)}` / `${when(…)}` is highlighted as HTML and
  folded like the markup that sits directly in `<template>`, at any depth.
- **New diagnostics**: `stateArg`, `propArg`, `propAssignment`, `mutateModifier`,
  `superInTemplate`.
- **`<script>` type-checking in `.ce`** (`compelem.diagnostics.rules.ceTypeCheck`)
  — a private TS language service reports real semantic errors such as `TS2322`
  or `TS2300`.
- **`<script>` shape rules in `.ce`**
  (`compelem.diagnostics.rules.scriptShape`): `E-CE-CLASS-COUNT`,
  `E-CE-CLASS-EXPORT`, `E-CE-CLASS-BASE` — a `.ce` with a `<template>` must
  declare exactly one exported `CompElem` subclass. The rules are the build
  plugin's own implementation compiled in, so the editor and `vite build` cannot
  disagree.

### Changed

- `.ce` templates are **always HTML** with `${…}` interpolations. The JSX
  flavour is gone: `<template type="jsx">` is a build error since
  `vite-plugin-compelem-sfc` 0.3.0, and the editor no longer pretends otherwise.
- `"` and `'` are registered as trigger characters, so completion also appears
  the moment an opening quote is typed — attribute values live inside a string
  and VS Code's `editor.quickSuggestions.strings` defaults to `off`.
- Accepting `lang` / `scope` in a `<style>` tag inserts a choice snippet, so the
  allowed values pop up without touching any setting.
- Diagnostics now run as soon as a `.ce` file is opened, not on the first
  keystroke.
- The extension icon (`icon.png`) and the three command-palette / editor-title
  icons (`icon-16` / `icon-24` / `icon-32`) were refreshed. No functional change.

### Fixed

- **Component index**: multi-root workspaces were scanned once per root (the
  whole workspace, N times); exclude patterns were joined with commas into a
  single literal glob and therefore never matched; `.tsx` components were never
  indexed because the default patterns disagreed between the code default, the
  watcher and `package.json`.
- **`.ce` `<script>` type diagnostics were silently dead on Windows** — the
  virtual path was not normalized while every lookup was, so the language
  service never found the file and the error was swallowed. Diagnostics could
  also lag one edit behind because version numbers restarted at 1 after a file
  was closed and reopened.
- **Completion inside quotes** fell back to the attribute-*name* list: an
  unterminated value (`<style lang="`) was treated as if its opening quote were
  the closing one, putting the caret outside the value span.
- Directive-branch markup lost its highlighting and folding, and tag matching
  paired a branch tag with the outer `<template>` tag instead of its sibling in
  the same branch.

### Packaging

- The `.vsix` no longer ships the local `.workbuddy/` notes folder (0.3.0 did).
- Source maps are included on purpose: they make a stack trace from a user's log
  readable, and the repository is public anyway.
