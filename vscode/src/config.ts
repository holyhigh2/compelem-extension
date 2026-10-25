import * as vscode from "vscode";

export interface CompelemConfig {
  highlight: { enabled: boolean };
  colors: {
    directiveFunction: string;
    tagMatch: string;
    htmlComment: string;
  };
  completion: {
    components: boolean;
    directives: boolean;
    events: boolean;
    pascalCase: boolean;
    autoCloseTags: boolean;
    autoInsertPropValue: boolean;
    autoInsertAttrQuotes: boolean;
    /**
     * Forward `.ce` requests to the real TypeScript / CSS language services
     * (see `embedded.ts`). Off → the extension falls back to its own regex
     * based `this.` completion only.
     */
    embedded: boolean;
    tailwind: { enabled: boolean; customClasses: string[] };
  };
  diagnostics: {
    enabled: boolean;
    rules: {
      ref: boolean;
      dotAttrs: boolean;
      duplicateDirective: boolean;
      decoratorUsage: boolean;
      emitEvents: boolean;
      eventHandler: boolean;
      /** E-STATE-ARG: `@state(...)` only accepts StateOption keys. */
      stateArg: boolean;
      /** E-PROP-ARG: `@prop(...)` only accepts PropOption keys. */
      propArg: boolean;
      /** E-PROP-ASSIGN: non-model props must not be assigned inside the component. */
      propAssignment: boolean;
      /** E-MUTATE-MODIFIER: `@mutate` needs one of .attr/.child/.char/.tree. */
      mutateModifier: boolean;
      /** E-SUPER-IN-TEMPLATE: no `super` expressions inside render() templates. */
      superInTemplate: boolean;
      tagDirectivePlacement: boolean;
      textDirectivePlacement: boolean;
      /** Type-check the `<script>` section of a `.ce` file with a real language service. */
      ceTypeCheck: boolean;
      /**
       * E-CE-CLASS-*: a `.ce` with a `<template>` must declare exactly one
       * exported CompElem subclass in `<script>`. Runs the build's own rule.
       */
      scriptShape: boolean;
    };
    severity: { error: vscode.DiagnosticSeverity | null; warning: vscode.DiagnosticSeverity | null };
  };
  folding: { enabled: boolean };
  navigation: { enabled: boolean };
  /**
   * Indentation of the `<script>` / `<style>` / `<cssvar>` bodies in a `.ce`
   * file: `tag` puts them one level below the section tag (matching
   * `<template>`), `flush` leaves them at column 0.
   */
  format: {
    enabled: boolean;
    indentSize: number;
    embeddedSections: boolean;
    embeddedIndent: "tag" | "flush";
  };
  directives: { functions: string[] };
  componentIndex: { patterns: string[] };
}

function toSeverity(
  v: string | undefined
): vscode.DiagnosticSeverity | null {
  switch (v) {
    case "error":
      return vscode.DiagnosticSeverity.Error;
    case "warning":
      return vscode.DiagnosticSeverity.Warning;
    case "info":
      return vscode.DiagnosticSeverity.Information;
    case "hint":
      return vscode.DiagnosticSeverity.Hint;
    case "off":
    default:
      return null;
  }
}

/**
 * Default globs for the component index (`l-xx` tags → completions / go to
 * definition). `!`-prefixed entries are exclusions.
 *
 * ⚠️ 这是**唯一**一份默认值。历史上 `componentIndex.ts` 的 `scan()` 与
 * `startWatching()` 各内联一份、`package.json` 的 `contributes` 又声明一份，
 * 三者互不相同：
 *
 *   scan():            ts            （缺 .tsx / .ce）
 *   startWatching():   ts, tsx, ce
 *   package.json:      ts, ce        （缺 .tsx —— 且它才是生效的那份，
 *                                     因为 `get(key, default)` 只在设置
 *                                     完全未定义时才用代码默认值，而
 *                                     contributes 已经把默认值定义了）
 *
 * 结论：`.tsx` 组件从来没进过索引，`.ce` 只靠 watcher 增量补。改默认值只改这里。
 */
export const DEFAULT_COMPONENT_INDEX_PATTERNS = [
  "**/src/**/*.ts",
  "**/src/**/*.tsx",
  "**/src/**/*.ce",
  "!**/node_modules/**",
];

const DEFAULT_DIRECTIVE_FUNCTIONS = [
  "show",
  "ifTrue",
  "ifElse",
  "forEach",
  "when",
  "slot",
  "html",
  "classes",
  "styles",
  "model",
  "bind",
];

/**
 * Read the "compelem.*" settings from the VS Code configuration. This is
 * called each time a feature runs, so changing a setting is picked up
 * immediately (no restart needed).
 */
export function getConfig(): CompelemConfig {
  const c = vscode.workspace.getConfiguration("compelem");

  const rawSeverity = c.get<{ error?: string; warning?: string }>(
    "diagnostics.severity",
    { error: "error", warning: "warning" }
  );

  return {
    highlight: {
      enabled: c.get<boolean>("highlight.enabled", true),
    },
    colors: {
      directiveFunction: c.get<string>("colors.directiveFunction", "#e5c07b"),
      tagMatch: c.get<string>("colors.tagMatch", "#3a86ff"),
      htmlComment: c.get<string>("colors.htmlComment", "#6a737d"),
    },
    completion: {
      components: c.get<boolean>("completion.components", true),
      directives: c.get<boolean>("completion.directives", true),
      events: c.get<boolean>("completion.events", true),
      pascalCase: c.get<boolean>("completion.pascalCase", true),
      autoCloseTags: c.get<boolean>("completion.autoCloseTags", true),
      autoInsertPropValue: c.get<boolean>(
        "completion.autoInsertPropValue",
        true
      ),
      autoInsertAttrQuotes: c.get<boolean>(
        "completion.autoInsertAttrQuotes",
        true
      ),
      embedded: c.get<boolean>("completion.embedded", true),
      tailwind: {
        enabled: c.get<boolean>("completion.tailwind.enabled", true),
        customClasses: c.get<string[]>("completion.tailwind.customClasses", []),
      },
    },
    diagnostics: {
      enabled: c.get<boolean>("diagnostics.enabled", true),
      rules: {
        ref: c.get<boolean>("diagnostics.rules.ref", true),
        dotAttrs: c.get<boolean>("diagnostics.rules.dotAttrs", true),
        duplicateDirective: c.get<boolean>(
          "diagnostics.rules.duplicateDirective",
          true
        ),
        decoratorUsage: c.get<boolean>(
          "diagnostics.rules.decoratorUsage",
          true
        ),
        emitEvents: c.get<boolean>("diagnostics.rules.emitEvents", true),
        eventHandler: c.get<boolean>("diagnostics.rules.eventHandler", true),
        stateArg: c.get<boolean>("diagnostics.rules.stateArg", true),
        propArg: c.get<boolean>("diagnostics.rules.propArg", true),
        propAssignment: c.get<boolean>(
          "diagnostics.rules.propAssignment",
          true
        ),
        mutateModifier: c.get<boolean>(
          "diagnostics.rules.mutateModifier",
          true
        ),
        superInTemplate: c.get<boolean>(
          "diagnostics.rules.superInTemplate",
          true
        ),
        tagDirectivePlacement: c.get<boolean>(
          "diagnostics.rules.tagDirectivePlacement",
          true
        ),
        textDirectivePlacement: c.get<boolean>(
          "diagnostics.rules.textDirectivePlacement",
          true
        ),
        ceTypeCheck: c.get<boolean>("diagnostics.rules.ceTypeCheck", true),
        scriptShape: c.get<boolean>("diagnostics.rules.scriptShape", true),
      },
      severity: {
        error: toSeverity(rawSeverity.error),
        warning: toSeverity(rawSeverity.warning),
      },
    },
    folding: { enabled: c.get<boolean>("folding.enabled", true) },
    navigation: { enabled: c.get<boolean>("navigation.enabled", true) },
    format: {
      enabled: c.get<boolean>("format.enabled", true),
      indentSize: c.get<number>("format.indentSize", 0),
      embeddedSections: c.get<boolean>("format.embeddedSections", true),
      embeddedIndent: c.get<"tag" | "flush">("format.embeddedIndent", "tag"),
    },
    directives: {
      functions: c.get<string[]>(
        "directives.functions",
        DEFAULT_DIRECTIVE_FUNCTIONS
      ),
    },
    componentIndex: {
      patterns: c.get<string[]>(
        "componentIndex.patterns",
        DEFAULT_COMPONENT_INDEX_PATTERNS
      ),
    },
  };
}

/**
 * A component tag is any of:
 *  - any dashed (custom-element-style) tag name such as `ce-xx` or
 *    `a-b-c` — by the HTML custom-element spec these always contain a
 *    hyphen and are not native HTML tags, so `.xx` directive attributes
 *    are valid on them,
 *  - when enabled, any PascalCase identifier (e.g. `<ProgressLinear>`).
 */
export function isComponentTag(cfg: CompelemConfig, name: string): boolean {
  // Any dashed (custom-element-style) tag, e.g. `ce-xx`, `a-b-c`.
  if (/^[a-z][a-z0-9]*-[a-z0-9-]*$/.test(name)) return true;
  if (cfg.completion.pascalCase && /^[A-Z][A-Za-z0-9]*$/.test(name)) return true;
  return false;
}
