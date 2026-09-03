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
      tagDirectivePlacement: boolean;
      textDirectivePlacement: boolean;
    };
    severity: { error: vscode.DiagnosticSeverity | null; warning: vscode.DiagnosticSeverity | null };
  };
  folding: { enabled: boolean };
  navigation: { enabled: boolean };
  format: { enabled: boolean; indentSize: number };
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
        tagDirectivePlacement: c.get<boolean>(
          "diagnostics.rules.tagDirectivePlacement",
          true
        ),
        textDirectivePlacement: c.get<boolean>(
          "diagnostics.rules.textDirectivePlacement",
          true
        ),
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
    },
    directives: {
      functions: c.get<string[]>(
        "directives.functions",
        DEFAULT_DIRECTIVE_FUNCTIONS
      ),
    },
    componentIndex: {
      patterns: c.get<string[]>("componentIndex.patterns", [
        "**/src/**/*.ts",
        "**/src/**/*.tsx",
        "!**/node_modules/**",
      ]),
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
