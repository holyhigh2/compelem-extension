import * as vscode from "vscode";
import { getConfig, isComponentTag } from "./config";
import { checkDecorators } from "./decoratorChecks";
import {
  findInterpolations,
  findTemplateRanges,
  tokenizeTags,
} from "./htmlParser";
import { docRangeAt, escapeRegExp } from "./utils";

let collection: vscode.DiagnosticCollection;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Tag-type directives: must be standalone directive attributes on tags. */
const TAG_DIRECTIVES = new Set(["show", "bind", "classes", "styles", "model", "html"]);
/** Text-type directives: must appear inside tag body, not as attributes. */
const TEXT_DIRECTIVES = new Set(["forEach", "when", "ifTrue", "ifElse", "slot", "html"]);

export function initDiagnostics(context: vscode.ExtensionContext): void {
  collection = vscode.languages.createDiagnosticCollection("compelem");
  context.subscriptions.push(collection);
}

export function scheduleDiagnostics(doc: vscode.TextDocument): void {
  if (!collection) return;
  const cfg = getConfig();
  if (!cfg.diagnostics.enabled) {
    collection.delete(doc.uri);
    return;
  }
  const key = doc.uri.toString();
  const t = timers.get(key);
  if (t) clearTimeout(t);
  timers.set(key, setTimeout(() => runDiagnostics(doc), 300));
}

function push(
  diags: vscode.Diagnostic[],
  severity: vscode.DiagnosticSeverity | null,
  range: vscode.Range,
  message: string
): void {
  if (severity === null) return;
  diags.push(new vscode.Diagnostic(range, message, severity));
}

/**
 * Whether a class member is a function reference: a method (`onClick(...)`),
 * an arrow-function field (`onClick = (...) => ...` / `onClick = fn => ...`)
 * or a `function` field (`onClick = function ...`).
 */
function isFunctionMember(text: string, member: string): boolean {
  const re = new RegExp(
    "\\b" +
    escapeRegExp(member) +
    "\\s*(?:\\(|=\\s*(?:\\([^)]*\\)|\\w+)\\s*=>|=\\s*(?:async\\s+)?function\\b)"
  );
  return re.test(text);
}

/**
 * Status of an event-handler reference `this.<member>`:
 *  - "ok" — the member exists and is a function;
 *  - "missing" — no such member declaration;
 *  - "not-function" — a member exists but is not a function.
 */
function handlerStatus(text: string, member: string): string {
  if (isFunctionMember(text, member)) return "ok";
  const id = escapeRegExp(member);
  // A field declaration: `name = ...`, `name: Type = ...` (typed fields),
  // `name: Type;` (type-only) or a `@prop`-decorated field.
  const fieldRe = new RegExp(
    "\\b" + id + "\\s*(?::\\s*[\\w$<>.\\[\\]|&]+\\s*)?="
  );
  const typedRe = new RegExp(
    "\\b" + id + "\\s*:\\s*[\\w$<>.\\[\\]|&]+\\s*(?:;|$)"
  );
  const propRe = new RegExp("@prop\\b[\\s\\S]{0,80}?\\b" + id + "\\b");
  if (fieldRe.test(text) || typedRe.test(text) || propRe.test(text)) {
    return "not-function";
  }
  // If the file has a class that extends another class, the member might be
  // inherited from the parent — don't report it as missing.
  if (/\bclass\s+\w+(?:\s*<[^{}]*?>)?\s+extends\s+\w+/.test(text)) {
    return "ok";
  }
  return "missing";
}

/** Run the diagnostics for a document (exported for testing). */
export function runDiagnostics(doc: vscode.TextDocument): void {
  const cfg = getConfig();
  if (!cfg.diagnostics.enabled) {
    collection.delete(doc.uri);
    return;
  }
  const text = doc.getText();
  const diags: vscode.Diagnostic[] = [];
  const sevError = cfg.diagnostics.severity.error;
  const sevWarn = cfg.diagnostics.severity.warning;

  for (const range of findTemplateRanges(text)) {
    const tags = tokenizeTags(text, range);
    for (const tag of tags) {
      if (tag.kind !== "open") continue;
      const isComponent = isComponentTag(cfg, tag.name);

      for (const a of tag.attrs) {
        // D1: ref must be an interpolation of a createRef member.
        if (a.key === "ref" && cfg.diagnostics.rules.ref) {
          const m = /^\$\{\s*this\s*\.\s*([\w$]+)\s*\}$/.exec(a.value);
          const range = docRangeAt(doc, a.start, Math.max(0, a.end - a.start));
          if (!m) {
            push(
              diags,
              sevError,
              range,
              "ref must be an interpolation of a createRef member, e.g. ref=\"${this.xxRef}\""
            );
          } else {
            const ident = m[1];
            const re = new RegExp(
              "\\b" + escapeRegExp(ident) + "\\s*=\\s*createRef"
            );
            if (!re.test(text)) {
              push(
                diags,
                sevWarn,
                range,
                `ref target '${ident}' was not detected as a createRef(...) member in this file`
              );
            }
          }
        }

        // D2: .xx attribute only on an l-xx / PascalCase component, or on
        // <slot> (slots may carry .prop bindings like components).
        if (
          a.prefix === "." &&
          cfg.diagnostics.rules.dotAttrs &&
          !isComponent &&
          tag.name.toLowerCase() !== "slot"
        ) {
          push(
            diags,
            sevError,
            docRangeAt(doc, a.start, a.keyStart - a.start + a.key.length),
            `"${a.prefix}${a.key}" directive attribute is only allowed on a component (l-xx / dashed name like ce-xx / PascalCase)`
          );
        }

        // D6: @event handler values must be function references
        // (`@click="${this.onClick}"`) — the referenced member must exist and
        // be a method / arrow-function / function field.
        if (
          a.prefix === "@" &&
          cfg.diagnostics.rules.eventHandler
        ) {
          const m = /^\$\{\s*this\.\s*([\w$]+)\s*\}$/.exec(a.value);
          if (m) {
            const member = m[1];
            const status = handlerStatus(text, member);
            if (status !== "ok") {
              const range = docRangeAt(doc, a.start, Math.max(0, a.end - a.start));
              push(
                diags,
                sevError,
                range,
                status === "missing"
                  ? `Event handler "this.${member}" was not found in this file`
                  : `Event handler "this.${member}" must be a function reference`
              );
            }
          }
        }
      }

      // D4: duplicate directive on the same element.
      // Each directive type (show, bind, classes, etc.) may only appear
      // once per HTML element.
      if (cfg.diagnostics.rules.duplicateDirective) {
        const directiveSet = new Set(cfg.directives.functions);
        const seen = new Map<string, number>(); // directiveName → first offset
        for (const expr of tag.directiveExprs) {
          // Extract the expression text (without ${ and }).
          const inner = text.slice(expr.start + 2, expr.end - 1);
          const m = /^\s*([\w$]+)\s*\(/.exec(inner);
          if (!m) continue;
          const fnName = m[1];
          if (!directiveSet.has(fnName)) continue;

          if (seen.has(fnName)) {
            push(
              diags,
              sevError,
              docRangeAt(doc, expr.start, expr.end - expr.start),
              `Duplicate directive "${fnName}" — each directive may only appear once per element`
            );
          } else {
            seen.set(fnName, expr.start);
          }
        }
      }

      // D7: tag-type directives in quoted attribute values
      if (cfg.diagnostics.rules.tagDirectivePlacement) {
        for (const a of tag.attrs) {
          if (!a.hasValue) continue;
          const val = a.value;
          for (const fn of TAG_DIRECTIVES) {
            const re = new RegExp("\\b" + fn + "\\s*\\(");
            if (re.test(val)) {
              push(
                diags,
                sevError,
                docRangeAt(doc, a.start, Math.max(0, a.end - a.start)),
                `"${fn}()" is a tag-type directive and must be a standalone attribute, not inside a quoted attribute value. Use \`\${${fn}(...)}\` on the tag instead.`
              );
            }
          }
        }
      }

      // D8: text-type directives as standalone directive attributes
      if (cfg.diagnostics.rules.textDirectivePlacement) {
        for (const expr of tag.directiveExprs) {
          const inner = text.slice(expr.start + 2, expr.end - 1);
          const m = /^\s*([\w$]+)\s*\(/.exec(inner);
          if (!m) continue;
          if (TEXT_DIRECTIVES.has(m[1])) {
            push(
              diags,
              sevError,
              docRangeAt(doc, expr.start, expr.end - expr.start),
              `"${m[1]}()" is a text-type directive and must appear inside the tag body, not as a standalone attribute.`
            );
          }
        }
        // D8: text-type directives inside quoted attribute values
        for (const a of tag.attrs) {
          if (!a.hasValue) continue;
          const val = a.value;
          for (const fn of TEXT_DIRECTIVES) {
            const re = new RegExp("\\b" + fn + "\\s*\\(");
            if (re.test(val)) {
              push(
                diags,
                sevError,
                docRangeAt(doc, a.start, Math.max(0, a.end - a.start)),
                `"${fn}()" is a text-type directive and must appear inside the tag body, not inside a quoted attribute value.`
              );
            }
          }
        }
      }
    }

    // D7: tag-type directives in tag body — runs once per template range,
    // NOT per tag, to avoid duplicate errors.
    if (cfg.diagnostics.rules.tagDirectivePlacement) {
      const allExprs = findInterpolations(text, range);
      for (const expr of allExprs) {
        const inTagArea = tags.some(
          (t) => t.kind === "open" && expr.start >= t.start && expr.end <= t.tagEnd
        );
        if (inTagArea) continue;
        const inner = text.slice(expr.start + 2, expr.end - 1);
        const m = /^\s*([\w$]+)\s*\(/.exec(inner);
        if (!m) continue;
        if (TAG_DIRECTIVES.has(m[1])) {
          push(
            diags,
            sevError,
            docRangeAt(doc, expr.start, expr.end - expr.start),
            `"${m[1]}()" is a tag-type directive and must be a standalone attribute on a tag, not in the tag body. Move it to the tag as \`\${${m[1]}(...)}\`.`
          );
        }
      }
    }
  }

  // D5+: decorator usage checks (@csscope/@watch/@computed/@emits/@tag
  // placement and this.emit(...) vs @emits(...) declarations).
  diags.push(
    ...checkDecorators(doc, sevError, sevWarn, {
      decoratorUsage: cfg.diagnostics.rules.decoratorUsage,
      emitEvents: cfg.diagnostics.rules.emitEvents,
    })
  );

  collection.set(doc.uri, diags);
}

/** Re-validate every open TS document (used after a settings change). */
export function revalidateOpenDocuments(): void {
  if (!collection) return;
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.languageId === "typescript") scheduleDiagnostics(doc);
  }
}
