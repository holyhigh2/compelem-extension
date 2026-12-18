import * as vscode from "vscode";
import { componentIndex } from "./componentIndex";
import { CompelemConfig, getConfig, isComponentTag } from "./config";
import {
  attrValueSpan,
  CE_SECTION_ATTRS,
  CeSectionName,
  findCeSectionOpenTag,
  findTemplateRanges,
  findInnermostTemplateRange,
  findCssvarRanges,
  TagInfo,
  tokenizeTags,
} from "./htmlParser";
import { extractThisFields } from "./ceSource";
import { forwardCompletion, isEmbeddedUri } from "./embedded";
import { buildImportEdits } from "./imports";
import { filterTailwindClasses, isTailwindInstalled } from "./tailwind";

/**
 * Directives that can be used as directive attributes on HTML elements
 * (element nodes). These are suggested when the cursor is inside a tag's
 * attribute area, outside of any `${...}` interpolation.
 */
const ELEMENT_DIRECTIVES = new Set([
  "show",
  "bind",
  "classes",
  "styles",
  "model",
  "html",
]);

/**
 * Names that may appear in `compelem.directives.functions` but are *decorators*
 * (`@debounced` / `@throttled` on methods), not directive functions. They must
 * never be offered inside `${...}` text-node interpolations.
 */
const NON_DIRECTIVE_FUNCTIONS = new Set(["debounced", "throttled"]);

/** Brace depth of `${...}` interpolation before an offset inside a template. */
function interpolationDepthBefore(
  text: string,
  start: number,
  end: number
): number {
  let depth = 0;
  let single = false;
  let dbl = false;
  for (let j = start; j < end; j++) {
    const c = text[j];
    const n = text[j + 1];
    if (single) {
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === "'") single = false;
      continue;
    }
    if (dbl) {
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === '"') dbl = false;
      continue;
    }
    if (c === "'") {
      single = true;
      continue;
    }
    if (c === '"') {
      dbl = true;
      continue;
    }
    if (c === "$" && n === "{") {
      depth++;
      j++;
      continue;
    }
    if (c === "}") {
      if (depth > 0) depth--;
      continue;
    }
  }
  return depth;
}

function directiveSnippet(name: string): vscode.SnippetString {
  let body: string;
  switch (name) {
    case "forEach":
      body = "forEach(" +
        "${1:list}, (${2:item}, ${3:index}) => ${4:key}, (${2:item}, ${3:index}) => h`" +
        "${5}`)";
      break;
    case "when":
      body = "when(" +
        "${1:value}, { ${2:case}: () => h`${3}`, default: () => h`${4}` })";
      break;
    case "ifTrue":
      body = "ifTrue(${1:condition}, () => h`${2}`)";
      break;
    case "ifElse":
      body = "ifElse(${1:condition}, () => h`${2}`, () => h`${3}`)";
      break;
    case "show":
      body = "show(${1:isVisible})";
      break;
    case "slot":
      body = "slot((${1:vars}) => h`${2}`, ${3:'default'})";
      break;
    case "html":
      body = "html(${1:htmlStr})";
      break;
    case "classes":
      body = "classes(${1:{ ${2:className}: ${3:boolean} }})";
      break;
    case "styles":
      body = "styles(${1:{ ${2:prop}: ${3:value} }})";
      break;
    case "model":
      body = "model(${1:modelValue})";
      break;
    case "bind":
      body = "bind(${1:{ ${2:attr}: ${3:value} }})";
      break;
    default:
      body = name + "(${1:args})";
  }
  return new vscode.SnippetString(body);
}

/**
 * Build a snippet for a directive used on an HTML element (element-node
 * context). The snippet is an interpolation expression `${directive(args)}`
 * that replaces the word the user has typed.
 *
 * Example: user types `show` after `<div `, selects the completion →
 *   `<div ${show(this.visible)}`
 */
function directiveAttrSnippet(name: string): vscode.SnippetString {
  let body: string;
  switch (name) {
    case "show":
      body = "${show(${1:this.visible})}";
      break;
    case "bind":
      body = "${bind({ ${2:attr}: ${3:value} })}";
      break;
    case "classes":
      body = "${classes({ ${2:className}: ${3:boolean} })}";
      break;
    case "styles":
      body = "${styles({ ${2:prop}: ${3:value} })}";
      break;
    case "model":
      body = "${model(${1:this.modelValue})}";
      break;
    case "html":
      body = "${html(${1:this.htmlStr})}";
      break;
    default:
      body = "${" + name + "(${1:args})}";
  }
  return new vscode.SnippetString(body);
}

/**
 * Compelem decorators offered when the user types `@` in a TypeScript file.
 * Each entry carries the symbols that must be imported from the compelem
 * module — the import is injected automatically via `additionalTextEdits`.
 */
const DECORATORS: {
  label: string;
  snippet: string;
  imports: string[];
  detail: string;
}[] = [
    {
      label: "computed",
      snippet: "@computed\nget ${1:value}() {\n\treturn $2\n}",
      imports: ["computed"],
      detail: "compelem computed getter",
    },
    {
      label: "watch",
      snippet: "@watch('${1:source}')\nwatch${2:Name}() {\n\t$3\n}",
      imports: ["watch"],
      detail: "compelem @watch decorated method",
    },
    {
      label: "query",
      snippet:
        "@query('${1:className}', QueryCache.ONCE) ${2:queryEl}!: HTMLElement",
      imports: ["query", "QueryCache"],
      detail: "compelem @query element (cached once)",
    },
    {
      label: "queryAll",
      snippet:
        "@queryAll('${1:className}') ${2:els}!: NodeListOf<HTMLElement>",
      imports: ["queryAll"],
      detail: "compelem @queryAll element list",
    },
    {
      label: "tag",
      snippet: "@tag('${1:l-xx}')",
      imports: ["tag"],
      detail: "compelem component tag decorator",
    },
    {
      label: "prop",
      snippet: "@prop ${1:name} = ${2:value}",
      imports: ["prop"],
      detail: "compelem @prop field",
    },
    {
      label: "state",
      snippet: "@state ${1:name} = ${2:value}",
      imports: ["state"],
      detail: "compelem @state field (internal, mutable)",
    },
    {
      label: "csscope",
      snippet:
        "@csscope(Csscope.${1:INNER})\n" +
        "\tstatic get ${2:innerCss}() {\n" +
        "\t\treturn css`${3}`\n" +
        "\t}",
      imports: ["csscope", "Csscope", "css"],
      detail: "compelem @csscope static getter (css template)",
    },
    {
      label: "emits",
      snippet: "@emits('${1:event}')",
      imports: ["emits"],
      detail: "compelem @emits class decorator (declared events, 'update:*' glob)",
    },
    {
      label: "event",
      snippet: "@event('${1:click}')\n${2:onEvent}() {\n\t$3\n}",
      imports: ["event"],
      detail: "compelem @event method decorator (non-view events: window/document/…)",
    },
    {
      label: "debounced",
      snippet: "@debounced(${1:100})\n${2:method}() {\n\t$3\n}",
      imports: ["debounced"],
      detail: "compelem @debounced method (compile-time hoisted)",
    },
    {
      label: "throttled",
      snippet: "@throttled(${1:100})\n${2:method}() {\n\t$3\n}",
      imports: ["throttled"],
      detail: "compelem @throttled method (compile-time hoisted)",
    },
    {
      label: "onced",
      snippet: "@onced\n${1:method}() {\n\t$2\n}",
      imports: ["onced"],
      detail: "compelem @onced method (runs once)",
    },
    {
      label: "resource",
      snippet:
        "@resource<${1:Row[]}>((self, sig) => ${2:loadRows(self, sig)})\n${3:rows}!: ResourceView<${1:Row[]}>",
      imports: ["resource", "type ResourceView"],
      detail:
        "compelem @resource field (async resource view: data / status / error / busy / load)",
    },
  ];

/**
 * compelem 0.30's signal primitives and friends, offered inside
 * `import { ... } from 'compelem'` statements. Note `computed` also exists as
 * a decorator — the module-level function is exported as `signalComputed`
 * precisely to disambiguate.
 */
const SIGNAL_APIS: { label: string; detail: string }[] = [
  { label: "signal", detail: "signal(initial) — reactive signal" },
  { label: "effect", detail: "effect(fn) — reactive effect" },
  { label: "batch", detail: "batch(fn) — batch writes" },
  { label: "flushSync", detail: "flushSync() — flush pending updates" },
  { label: "onCleanup", detail: "onCleanup(fn) — cleanup callback" },
  { label: "untrack", detail: "untrack(fn) — run without tracking" },
  { label: "signalComputed", detail: "computed(fn) as a module function" },
  { label: "slotOriginOf", detail: "slotOriginOf(fn) — slot callback provenance" },
  { label: "hasEmitListener", detail: "hasEmitListener(comp, node, evName)" },
  { label: "hasModelListener", detail: "hasModelListener(key, ctx)" },
  { label: "writeModelProp", detail: "writeModelProp(key, v, ctx)" },
  { label: "defineComponentsSubset", detail: "defineComponentsSubset(names)" },
  {
    label: "createResource",
    detail: "createResource(loader, source?, opts?) — async resource outside a component",
  },
  {
    label: "RESOURCE_TIMEOUT",
    detail: "RESOURCE_TIMEOUT — resource timeout marker (resource.error)",
  },
];

/** Extended (observer-backed) event names: `@resize`, `@outside.click`, `@mutate.attr`. */
const EXT_EVENTS: { name: string; detail: string }[] = [
  { name: "resize", detail: "ResizeObserver-backed element resize" },
  { name: "outside", detail: "outside[.mousedown/.mouseup/.click/.dblclick] — outside click (default .click)" },
  { name: "mutate", detail: "mutate[.attr/.child/.char/.tree] — MutationObserver" },
];

/** True when the `@` at `atPos` sits inside a line or block comment. */
function atIsInComment(upto: string, atPos: number): boolean {
  const before = upto.slice(0, atPos);
  const blockOpen = (before.match(/\/\*/g) || []).length;
  const blockClose = (before.match(/\*\//g) || []).length;
  if (blockOpen > blockClose) return true; // inside /* ... */ (may span lines)
  return before.includes("//"); // inside a // line comment
}

/** Events valid on any element (`@click`, `@change`, ...). */
const COMMON_EVENTS = [
  "click",
  "dblclick",
  "contextmenu",
  "mousedown",
  "mouseup",
  "mousemove",
  "mouseenter",
  "mouseleave",
  "mouseover",
  "mouseout",
  "focus",
  "blur",
  "focusin",
  "focusout",
  "keydown",
  "keyup",
  "keypress",
  "input",
  "change",
  "select",
  "submit",
  "reset",
  "scroll",
  "wheel",
  "copy",
  "cut",
  "paste",
  "drag",
  "dragstart",
  "dragend",
  "dragover",
  "dragenter",
  "dragleave",
  "drop",
  "touchstart",
  "touchend",
  "touchmove",
  "pointerdown",
  "pointerup",
  "pointermove",
  "pointerenter",
  "pointerleave",
  "compositionstart",
  "compositionupdate",
  "compositionend",
  "load",
  "error",
  "abort",
];

/** Extra events that make sense on a specific tag (beyond the common ones). */
const TAG_EVENTS: Record<string, string[]> = {
  slot: ["slotchange"],
  input: ["input", "change"],
  textarea: ["input", "change"],
  select: ["change"],
  form: ["submit", "reset"],
  button: ["click"],
  a: ["click"],
  img: ["load", "error"],
  video: ["play", "pause", "ended", "timeupdate", "loadedmetadata", "volumechange", "canplay", "waiting"],
  audio: ["play", "pause", "ended", "timeupdate", "loadedmetadata", "volumechange", "canplay", "waiting"],
  details: ["toggle"],
};

/**
 * Global HTML attributes offered on every tag. `snippet` is what gets
 * inserted (tab stop 1 = value, caret between the quotes). `data-*` is a
 * special entry with a name placeholder.
 */
const GLOBAL_ATTRS: { name: string; snippet: string }[] = [
  { name: "class", snippet: 'class="${1}"' },
  { name: "style", snippet: 'style="${1}"' },
  { name: "name", snippet: 'name="${1}"' },
  { name: "id", snippet: 'id="${1}"' },
  { name: "title", snippet: 'title="${1}"' },
  { name: "hidden", snippet: "hidden" },
  { name: "tabindex", snippet: 'tabindex="${1}"' },
  { name: "role", snippet: 'role="${1}"' },
  { name: "aria-label", snippet: 'aria-label="${1}"' },
  { name: "aria-hidden", snippet: 'aria-hidden="${1}"' },
  { name: "lang", snippet: 'lang="${1}"' },
  { name: "dir", snippet: 'dir="${1}"' },
  { name: "slot", snippet: 'slot="${1}"' },
  { name: "data-*", snippet: 'data-${1:name}="${2}"' },
];

/** Event modifiers suggested after `@event.` (chainable: @click.stop.self). */
const EVENT_MODIFIERS: { name: string; detail: string }[] = [
  { name: "self", detail: "only when target is the element itself" },
  { name: "stop", detail: "stopPropagation" },
  { name: "prevent", detail: "preventDefault" },
  { name: "once", detail: "remove after first trigger" },
  { name: "capture", detail: "capture phase" },
  { name: "passive", detail: "passive listener" },
  { name: "left", detail: "left mouse button only" },
  { name: "right", detail: "right mouse button only" },
  { name: "middle", detail: "middle mouse button only" },
  { name: "ctrl", detail: "ctrl held" },
  { name: "alt", detail: "alt held" },
  { name: "shift", detail: "shift held" },
  { name: "meta", detail: "meta held" },
  { name: "esc", detail: "escape key (also any key name)" },
  { name: "debounce", detail: "debounce[:ms] — default 100ms" },
  { name: "throttle", detail: "throttle[:ms] — default 100ms" },
];

/**
 * Completion items for `@event` bindings on a tag: the tag's specific events
 * first (plus the component's `@emits` events), then the common events.
 */
export function buildEventItems(
  tagName: string,
  entered: string,
  replaceRange: vscode.Range,
  componentEmits: string[] = []
): vscode.CompletionItem[] {
  const seen = new Set<string>();
  const items: vscode.CompletionItem[] = [];
  const push = (name: string, detail: string, order: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const item = new vscode.CompletionItem(
      "@" + name,
      vscode.CompletionItemKind.Event
    );
    item.detail = detail;
    // Insert only the event name (`@click`) so modifiers can be chained
    // afterwards (`@click.stop`); typing `=` then auto-inserts the handler.
    item.insertText = "@" + name;
    item.range = replaceRange;
    item.filterText = "@" + name;
    item.sortText = order;
    items.push(item);
  };
  for (const e of TAG_EVENTS[tagName.toLowerCase()] || []) {
    if (!entered || e.startsWith(entered)) push(e, "event", "0");
  }
  for (const e of componentEmits) {
    if (!entered || e.startsWith(entered)) push(e, "component event", "1");
  }
  // Observer-backed extended events first among the "common" group.
  for (const e of EXT_EVENTS) {
    if (!entered || e.name.startsWith(entered)) push(e.name, e.detail, "2");
  }
  for (const e of COMMON_EVENTS) {
    if (!entered || e.startsWith(entered)) push(e, "event", "2");
  }
  return items;
}

/**
 * `@` inside an h`` template: suggest event names when the caret is on a tag's
 * attribute area. Component tags additionally get their `@emits` events.
 * Returns undefined when the caret is not inside a tag (no event suggestions).
 */
function buildTagEventItems(
  text: string,
  offset: number,
  position: vscode.Position,
  entered: string,
  atIdx: number
): vscode.CompletionItem[] | undefined {
  const range = findInnermostTemplateRange(text, offset);
  if (!range) return undefined;
  // `atIdx` is a character (column) offset within the line; tokenizeTags
  // works on absolute document offsets — convert first.
  const atOffset = offset - (position.character - atIdx);
  const tags = tokenizeTags(text, range);
  const tag = tags.find(
    (t) =>
      t.kind === "open" &&
      atOffset >= t.nameEnd &&
      atOffset <= t.tagEnd &&
      text[atOffset] === "@"
  );
  if (!tag) return undefined;
  const replaceRange = new vscode.Range(
    new vscode.Position(position.line, atIdx),
    position
  );
  let componentEmits: string[] = [];
  if (isComponentTag(getConfig(), tag.name)) {
    const info = componentIndex.getByTag(tag.name);
    if (info && info[0]) componentEmits = info[0].emits || [];
  }
  return buildEventItems(tag.name, entered, replaceRange, componentEmits);
}

function buildDecoratorItems(
  doc: vscode.TextDocument,
  position: vscode.Position,
  entered: string,
  atIdx: number
): vscode.CompletionItem[] {
  const items: vscode.CompletionItem[] = [];
  const replaceRange = new vscode.Range(
    new vscode.Position(position.line, atIdx),
    position
  );
  for (const d of DECORATORS) {
    if (entered && !d.label.startsWith(entered)) continue;
    const item = new vscode.CompletionItem(
      "@" + d.label,
      vscode.CompletionItemKind.Method
    );
    item.detail = d.detail;
    item.insertText = new vscode.SnippetString(d.snippet);
    item.range = replaceRange;
    item.filterText = "@" + d.label;
    item.sortText = "0"; // prioritize over built-in TS completions
    item.additionalTextEdits = buildImportEdits(doc, d.imports);
    items.push(item);
  }
  return items;
}

function buildComponentItems(
  cfg: CompelemConfig,
  entered: string,
  replaceRange?: vscode.Range
): vscode.CompletionItem[] {
  const items: vscode.CompletionItem[] = [];
  const seen = new Set<string>();

  const push = (label: string, kind: vscode.CompletionItemKind): void => {
    if (seen.has(label)) return;
    seen.add(label);
    const item = new vscode.CompletionItem(label, kind);
    item.detail = "compelem component";
    item.insertText = new vscode.SnippetString(
      `<${label}$1></${label}>`
    );
    if (replaceRange) {
      item.range = replaceRange;
      // filterText must include '<' so VSCode's fuzzy matcher can match
      // the completion label against the text in the range (e.g. '<l-').
      item.filterText = `<${label}`;
    }
    items.push(item);
  };

  if (entered.startsWith("l-") || entered === "l") {
    for (const tag of componentIndex.allTags) {
      if (tag.startsWith(entered) || entered === "l") push(tag, vscode.CompletionItemKind.Class);
    }
  } else if (/^[A-Z]/.test(entered)) {
    for (const label of componentIndex.allTags) {
      if (label.startsWith("l-")) continue;
      const cls = label.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      if (cls.startsWith(entered) && cfg.completion.pascalCase) {
        // find the actual class name via index
        const info = componentIndex.getByTag(label);
        const cname = info && info[0] ? info[0].className : cls;
        push(cname, vscode.CompletionItemKind.Class);
      }
    }
  }
  return items;
}

/**
 * Build completion items for a component's props (from its `.d.ts` / `@prop`
 * declarations). Each prop is offered as a `.propName` attribute that expands
 * to `.propName="${this.propName}"` (the value is an editable tab stop).
 * Props already present on the tag are skipped.
 */
function buildPropItems(
  tag: TagInfo,
  replaceRange: vscode.Range
): vscode.CompletionItem[] {
  const props = componentIndex.getProps(tag.name);
  if (!props.length) return [];
  const used = new Set(tag.attrs.map((a) => a.key));
  const items: vscode.CompletionItem[] = [];
  for (const p of props) {
    if (used.has(p.name)) continue; // already present on the tag
    const item = new vscode.CompletionItem(
      "." + p.name,
      vscode.CompletionItemKind.Property
    );
    const from = p.owner ? ` (${p.owner})` : "";
    item.detail = p.type
      ? `compelem prop : ${p.type}${from}`
      : `compelem prop${from}`;
    const docs: string[] = [];
    if (p.description) docs.push(p.description);
    if (p.defaultValue) docs.push("\n\ndefault: `" + p.defaultValue + "`");
    if (docs.length) item.documentation = new vscode.MarkdownString(docs.join(""));
    item.insertText = propSnippet(p.name);
    item.range = replaceRange;
    item.sortText = "0"; // prioritize over built-in TS completions
    items.push(item);
  }
  return items;
}

/**
 * Snippet for a `.prop` attribute. The value is always an *interpolation*
 * expression, e.g. `.color="${this.color}"` — never a plain string.
 *
 * `\\$` escapes the dollar so the snippet engine emits a literal `${`,
 * while `${1:...}` stays a real tab stop around the member expression.
 */
function propSnippet(name: string): vscode.SnippetString {
  return new vscode.SnippetString(
    "." + name + '="\\${' + "${1:this." + name + '}}"'
  );
}

// `this.` members are extracted in `ceSource.ts` (shared with the embedded
// bridge and probed from plain Node). It is only the *fallback* now: for `.ce`
// files the primary source of `this.` completions is the forwarded TypeScript
// language service, which knows types, methods and inherited members.

/**
 * Completion inside a `.ce` section **opening tag** — `<style lang="scss"
 * scope="host inner">`.
 *
 * Two positions are answered, both taken from what the SFC parser actually
 * reads (`vite/sfc/src/parser.ts`, mirrored by `CE_SECTION_ATTRS`):
 *
 *  - attribute **name** inside the tag → `lang` / `scope`, minus the ones
 *    already written on this tag;
 *  - attribute **value** between the quotes → the accepted values: `css` /
 *    `scss` / `sass` for `lang`, `inner` / `host` / `global` for `scope`.
 *    `scope` is whitespace separated, so only the token under the caret is
 *    replaced and values already present are dropped.
 *
 * Returns `undefined` when the caret is not in such a tag (the caller then
 * keeps its normal flow) and an array — possibly empty — when it is.
 */
function buildSectionAttrItems(
  doc: vscode.TextDocument,
  offset: number
): vscode.CompletionItem[] | undefined {
  const text = doc.getText();
  const tag = findCeSectionOpenTag(text, offset);
  if (!tag) return undefined;
  const specs = CE_SECTION_ATTRS[tag.name.toLowerCase() as CeSectionName];
  // `<template>` / `<script>` / `<cssvar>` take no attributes at all.
  if (!specs || !specs.length) return undefined;

  // --- (a) caret inside an attribute *value* ------------------------------
  // `attrValueSpan` owns the "is the closing quote really there" question —
  // `<style lang="` (still typing, no closing quote) must count as inside the
  // value, otherwise the caret falls through to the attribute-name branch and
  // the value list never appears.
  const valueAttr = tag.attrs.find((a) => {
    const span = attrValueSpan(text, a);
    return !!span && offset >= span.start && offset <= span.end;
  });

  if (valueAttr) {
    const spec = specs.find((s) => s.name === valueAttr.key);
    if (!spec || !spec.values) return undefined;
    // Only the token under the caret is replaced (`scope="host in|ner"` →
    // replace `in`), never the whole multi-value.
    const before = text.slice(valueAttr.valueStart, offset);
    const lastWs = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\t"));
    const tokenStart =
      lastWs >= 0 ? valueAttr.valueStart + lastWs + 1 : valueAttr.valueStart;
    const entered = text.slice(tokenStart, offset);
    const used = new Set(
      spec.multi ? valueAttr.value.split(/\s+/).filter(Boolean) : []
    );
    const replaceRange = new vscode.Range(
      doc.positionAt(tokenStart),
      doc.positionAt(offset)
    );
    // The parser only reads a **quoted** value (`parseLangAttr` matches
    // `lang="…"`), so the inserted text must leave a quoted value behind:
    //  - `lang=""`            → bare value (the quotes are already there);
    //  - `lang="` (still typing, no closing quote) → value + closing quote;
    //  - `lang=` (no quotes at all) → quote + value + quote.
    // Landing a bare word in either of the last two would be ignored by the
    // build and silently fall back to `css`.
    const span = attrValueSpan(text, valueAttr)!;
    const wrap = (v: string): string =>
      valueAttr.quoteStart < 0
        ? '"' + v + '"'
        : span.closed
          ? v
          : v + text[valueAttr.quoteStart];

    const items: vscode.CompletionItem[] = [];
    for (const v of spec.values) {
      if (entered && !v.value.startsWith(entered)) continue;
      if (used.has(v.value)) continue;
      const item = new vscode.CompletionItem(
        v.value,
        vscode.CompletionItemKind.EnumMember
      );
      item.detail = v.detail;
      item.documentation = new vscode.MarkdownString(
        `\`<${tag.name} ${spec.name}="${v.value}">\` — ${v.detail}`
      );
      item.insertText = wrap(v.value);
      item.range = replaceRange;
      item.filterText = v.value;
      item.sortText = "0";
      items.push(item);
    }
    return items;
  }

  // --- (b) caret in the attribute area → attribute names ------------------
  // The attribute being typed is not "already used": `<style lan|` parses as
  // the key `lan`, and hiding `lang` right there would make the item vanish
  // exactly when it is needed.
  const used = new Set(
    tag.attrs
      .filter((a) => offset < a.start || offset > a.end)
      .map((a) => a.key)
  );
  // Token under the caret, so a partial `lan` is replaced rather than doubled.
  const tok = /[A-Za-z_][\w-]*$/.exec(text.slice(tag.nameEnd, offset));
  const tokenStart = tok ? offset - tok[0].length : offset;
  const entered = tok ? tok[0] : "";
  const replaceRange = new vscode.Range(
    doc.positionAt(tokenStart),
    doc.positionAt(offset)
  );

  const items: vscode.CompletionItem[] = [];
  for (const spec of specs) {
    if (used.has(spec.name)) continue;
    if (entered && !spec.name.startsWith(entered)) continue;
    const item = new vscode.CompletionItem(
      spec.name,
      vscode.CompletionItemKind.Property
    );
    item.detail = spec.detail;
    if (spec.values) {
      item.documentation = new vscode.MarkdownString(
        spec.values.map((v) => `- \`${v.value}\` — ${v.detail}`).join("\n")
      );
    }
    item.insertText = new vscode.SnippetString(spec.snippet);
    item.range = replaceRange;
    item.filterText = spec.name;
    item.sortText = "0";
    items.push(item);
  }
  return items;
}

/**
 * Completion entry point.
 *
 * Two sources are combined:
 *
 *  - `localCompletionItems` — the extension's own knowledge: directive
 *    functions, component props, global attributes, event names, Tailwind
 *    classes, and the regex-based `this.` fallback;
 *  - `forwardCompletion` — the real TypeScript / CSS language service, reached
 *    through the synthetic documents in `embedded.ts`. This is what restores
 *    IntelliSense inside `<script>` (which used to be dead) and inside
 *    `<template>` expressions (which used to be a regex guess).
 */
export function getCompletionProvider(): vscode.CompletionItemProvider {
  return {
    async provideCompletionItems(
      doc: vscode.TextDocument,
      position: vscode.Position,
      _token: vscode.CancellationToken,
      context: vscode.CompletionContext
    ): Promise<vscode.CompletionItem[] | undefined> {
      // Never react to our own synthetic documents. The bridge opens them with
      // the `compelem-embedded` scheme, so the selector would already filter
      // them out — this is belt and braces against an infinite forward loop.
      if (isEmbeddedUri(doc.uri)) return undefined;

      const cfg = getConfig();
      const local = localCompletionItems(doc, position, cfg);
      if (doc.languageId !== "compelem-ce" || !cfg.completion.embedded) {
        return local;
      }

      const forwarded = await forwardCompletion(
        doc,
        position,
        context?.triggerCharacter
      );
      if (!forwarded || !forwarded.length) return local;
      // Ours first — their `sortText` (usually "0…") still decides the final
      // order inside the widget.
      return local ? [...local, ...forwarded] : forwarded;
    },
  };
}

function localCompletionItems(
  doc: vscode.TextDocument,
  position: vscode.Position,
  cfg: CompelemConfig
): vscode.CompletionItem[] | undefined {
      const offset = doc.offsetAt(position);
      const text = doc.getText();

      const lineText = doc.lineAt(position.line).text;
      const upto = lineText.slice(0, position.character);

      // --- inside `import { ... } from 'compelem'`: the 0.30 signal API and
      // friends (the decorator names are covered by DECORATORS' import edits;
      // here the caret is already inside the braces).
      const importMatch = /import\s*\{([^}]*)$/.exec(upto);
      if (importMatch) {
        const typed = importMatch[1].split(",").pop()!.trim();
        const items: vscode.CompletionItem[] = [];
        const replaceRange = new vscode.Range(
          new vscode.Position(
            position.line,
            position.character - typed.length
          ),
          position
        );
        for (const api of SIGNAL_APIS) {
          if (typed && !api.label.startsWith(typed)) continue;
          const item = new vscode.CompletionItem(
            api.label,
            vscode.CompletionItemKind.Function
          );
          item.detail = api.detail;
          item.insertText = api.label;
          item.range = replaceRange;
          item.filterText = api.label;
          item.sortText = "0";
          items.push(item);
        }
        if (items.length) return items;
      }

      // --- `@` handling: decorators outside templates, event names inside
      const ranges = findTemplateRanges(text);
      const decMatch = /(?:^|[^\w])(@)([a-zA-Z_][\w$]*)?$/.exec(upto);
      if (decMatch) {
        const atIdx = decMatch.index + decMatch[1].length;
        if (!atIsInComment(upto, atIdx)) {
          const inTemplate = ranges.some(
            (r) => offset >= r.start && offset <= r.end + 1
          );
          if (inTemplate) {
            // Inside an h`` template: `@` on a tag starts an event binding
            // (`@click`, `@change`, ...), never a decorator.
            if (cfg.completion.events) {
              const evs = buildTagEventItems(
                text,
                offset,
                position,
                decMatch[2] || "",
                atIdx
              );
              if (evs) return evs;
            }
          } else {
            return buildDecoratorItems(
              doc,
              position,
              decMatch[2] || "",
              atIdx
            );
          }
        }
      }

      // --- event modifiers: `@click.` → .stop/.self/... (chainable) --------
      if (cfg.completion.events) {
        const modMatch =
          /(?:^|[^\w])@([A-Za-z][\w-]*)((?:\.[\w-]*)*\.)$/.exec(upto);
        if (modMatch) {
          const inTemplate = ranges.some(
            (r) => offset >= r.start && offset <= r.end + 1
          );
          if (inTemplate) {
            const used = modMatch[2].split(".").filter(Boolean);
            const lastDot = upto.lastIndexOf(".");
            // Range covers the dot the user already typed (and any partial
            // modifier text), so inserting `.stop` yields `@click.stop`
            // instead of `@click..stop`.
            const replaceRange = new vscode.Range(
              new vscode.Position(position.line, lastDot),
              position
            );
            const items: vscode.CompletionItem[] = [];
            for (const mod of EVENT_MODIFIERS) {
              if (used.includes(mod.name)) continue;
              const item = new vscode.CompletionItem(
                "." + mod.name,
                vscode.CompletionItemKind.Property
              );
              item.detail = mod.detail;
              item.insertText = "." + mod.name;
              item.range = replaceRange;
              item.filterText = "." + mod.name;
              item.sortText = "0";
              items.push(item);
            }
            if (items.length) return items;
          }
        }
      }

      const inTemplate = ranges.some(
        (r) => offset >= r.start && offset <= r.end + 1
      );
      const cssvarRanges = findCssvarRanges(text);
      const inCssvar = cssvarRanges.some(
        (r) => offset >= r.start && offset <= r.end + 1
      );

      // --- `.ce` section tags: `<style lang="scss">` -----------------------
      // Handled before the template/cssvar gate: a section *opening tag* is
      // outside every body range, so without this branch the caret there ends
      // the provider with `undefined` (no attribute help at all).
      if (doc.languageId === "compelem-ce") {
        const sectionItems = buildSectionAttrItems(doc, offset);
        if (sectionItems) return sectionItems;
      }

      if (!inTemplate && !inCssvar) return undefined;

      // --- `this.` completion: suggest fields from the script section -------
      const thisMatch = /this\.([A-Za-z_$][\w$]*)?$/.exec(upto);
      if (thisMatch) {
        const fields = extractThisFields(text);
        if (fields.length) {
          const entered = thisMatch[1] || "";
          const lastDot = upto.lastIndexOf(".");
          const replaceRange = new vscode.Range(
            new vscode.Position(position.line, lastDot),
            position
          );
          const items: vscode.CompletionItem[] = [];
          for (const f of fields) {
            if (entered && !f.startsWith(entered)) continue;
            const item = new vscode.CompletionItem(
              f,
              vscode.CompletionItemKind.Property
            );
            item.detail = "component field";
            item.insertText = f;
            item.range = replaceRange;
            item.sortText = "0";
            items.push(item);
          }
          if (items.length) return items;
        }
      }

      // --- If in cssvar section, stop here (no template-specific completions)
      if (inCssvar) return undefined;

      // --- component completion: <l-xx or <Xxxx
      if (cfg.completion.components) {
        const m = /<([A-Za-z][\w-]*)$/.exec(upto);
        if (m) {
          const entered = m[1];
          // Range from '<' to cursor — so the entire `<l-` prefix is
          // replaced by the snippet (e.g. `<l-form></l-form>`).
          const startPos = new vscode.Position(
            position.line,
            m.index!
          );
          const replaceRange = new vscode.Range(startPos, position);
          const comps = buildComponentItems(cfg, entered, replaceRange);
          if (comps.length) return comps;
        }
      }

      // --- Template context: innermost range, tags, open tag ----------------
      const range = findInnermostTemplateRange(text, offset);
      if (!range) return undefined;

      const interpDepth = interpolationDepthBefore(text, range.start, offset);
      const tags = tokenizeTags(text, range);
      const openTag = tags.find((t) => {
        if (t.kind !== "open") return false;
        if (offset < t.nameEnd) return false;
        // For closed tags (ending with '>'), cursor must be before '>'.
        // For unclosed tags (still being typed), cursor can be at tagEnd.
        const isClosed = text[t.tagEnd - 1] === ">";
        return isClosed ? offset < t.tagEnd : offset <= t.tagEnd;
      });

      // --- Tailwind CSS classes inside a class="..." attribute value ---------
      // Intercepts the attribute area BEFORE attribute-name completion so
      // typing inside the quotes suggests utility classes (px-1/2/3, ...).
      // Per project requirement: no `tailwindcss` in the workspace → no
      // suggestions at all inside the class value.
      if (cfg.completion.tailwind.enabled && openTag) {
        // Value inner span: excludes the closing quote when the value is
        // terminated so a cursor sitting right after the quote is not
        // treated as "inside" the class value.
        const classAttr = openTag.attrs.find((a) => {
          if (a.key !== "class" || !a.hasValue || a.quoteStart < 0) return false;
          // `attrValueSpan` rather than `a.end` — the closing quote must not be
          // counted as part of the value, and an unterminated `class="` (still
          // typing) must still count as inside it.
          const span = attrValueSpan(text, a);
          return !!span && offset >= span.start && offset <= span.end;
        });
        // Cursor inside `${...}` interpolation → leave to TS completions.
        if (classAttr && interpDepth === 0) {
          const valueStart = classAttr.valueStart;
          const before = text.slice(valueStart, offset);
          const lastWs = Math.max(
            before.lastIndexOf(" "),
            before.lastIndexOf("\t")
          );
          const tokenStart =
            lastWs >= 0 ? valueStart + lastWs + 1 : valueStart;
          const entered = text.slice(tokenStart, offset);
          const replaceRange = new vscode.Range(
            doc.positionAt(tokenStart),
            position
          );
          if (!isTailwindInstalled()) return [];
          const items: vscode.CompletionItem[] = [];
          for (const cls of filterTailwindClasses(
            entered,
            cfg.completion.tailwind.customClasses
          )) {
            const item = new vscode.CompletionItem(
              cls,
              vscode.CompletionItemKind.Class
            );
            item.detail = "tailwind css";
            item.insertText = cls;
            item.range = replaceRange;
            item.sortText = "0"; // prioritize over built-in TS completions
            items.push(item);
          }
          return items;
        }
      }

      // --- directive completion
      if (cfg.completion.directives) {
        // Case 1: Inside ${...} interpolation → text-node directives.
        // These are function-call style directives used between HTML tags.
        if (interpDepth > 0) {
          const items: vscode.CompletionItem[] = [];
          for (const fn of cfg.directives.functions) {
            // Element directives are not suggested in text-node context.
            if (ELEMENT_DIRECTIVES.has(fn)) continue;
            // Decorators (@debounced/@throttled) are not text directives.
            if (NON_DIRECTIVE_FUNCTIONS.has(fn)) continue;
            const item = new vscode.CompletionItem(
              fn,
              vscode.CompletionItemKind.Function
            );
            item.detail = "compelem directive";
            item.insertText = directiveSnippet(fn);
            item.sortText = "0"; // prioritize over built-in TS completions
            item.additionalTextEdits = buildImportEdits(doc, [fn]);
            items.push(item);
          }
          return items;
        }

        // Case 2: On an HTML element (tag attribute area) → element-node
        // directives + component props. Directives are interpolation-style
        // (e.g. <div ${show(this.visible)}>); props are `.xx` attributes
        // discovered from the component's `.d.ts` / `@prop` declarations.
        if (openTag) {
          // Range of the attribute token being typed (optional leading '.'
          // so a typed '.' is replaced rather than doubled).
          const tokMatch = /(\.?[A-Za-z_][\w-]*|\.)$/.exec(upto);
          let replaceRange: vscode.Range;
          if (tokMatch) {
            const startPos = new vscode.Position(
              position.line,
              tokMatch.index!
            );
            replaceRange = new vscode.Range(startPos, position);
          } else {
            replaceRange = new vscode.Range(position, position);
          }

          const items: vscode.CompletionItem[] = [];

          // Component props (only for l-xx / PascalCase component tags).
          if (isComponentTag(cfg, openTag.name)) {
            items.push(...buildPropItems(openTag, replaceRange));
          }

          // Element-node directives.
          for (const fn of cfg.directives.functions) {
            if (!ELEMENT_DIRECTIVES.has(fn)) continue;
            const item = new vscode.CompletionItem(
              fn,
              vscode.CompletionItemKind.Function
            );
            item.detail = "compelem directive";
            item.insertText = directiveAttrSnippet(fn);
            item.range = replaceRange;
            item.sortText = "0"; // prioritize over built-in TS completions
            item.additionalTextEdits = buildImportEdits(doc, [fn]);
            items.push(item);
          }

          // Global HTML attributes (offered on every tag, incl. components).
          const entered = tokMatch ? tokMatch[1] : "";
          for (const g of GLOBAL_ATTRS) {
            if (entered && !g.name.startsWith(entered)) continue;
            const item = new vscode.CompletionItem(
              g.name,
              vscode.CompletionItemKind.Property
            );
            item.detail = "html global attribute";
            // Insert `class=""` with the caret between the quotes.
            // (plain string concat — `${1}` must stay literal, not a JS
            // template interpolation)
            item.insertText = new vscode.SnippetString(g.snippet);
            item.range = replaceRange;
            item.filterText = g.name;
            item.sortText = "2"; // after directives (0)
            items.push(item);
          }
          return items;
        }
      }

      return undefined;
}
