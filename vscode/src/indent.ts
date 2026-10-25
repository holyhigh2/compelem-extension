/**
 * 缩进的**唯一**来源。
 *
 * ## 为什么需要一个单独模块
 *
 * 一次 `.ce` 格式化的缩进有两个消费者，它们以前各读各的：
 *
 *  - `format.ts` 用「一个缩进单位」重排骨架（`<style>` 段的外层 pad、
 *    `<template>` 的层级），读 `compelem.format.indentSize`；
 *  - `embedded.ts` 把 `<style>` / `<script>` 正文交给 VS Code 内置 CSS / TS
 *    格式化器，要传 `FormattingOptions.tabSize`，读 `editor.tabSize`。
 *
 * 只要这两个数不相等，同一个标签页里就会出现两套缩进。实测（用户设了
 * `"compelem.format.indentSize": 2`、没设 `editor.tabSize`）：
 *
 * ```html
 * <style scope="inner">
 *   ce-panel {          <!-- pad 来自 indentSize = 2 -->
 *       display: block; <!-- 相对缩进 4，来自 editor.tabSize 的默认值 -->
 *   }
 * </style>
 * ```
 *
 * 状态栏显示 `Spaces: 2`，`<style>` 里却是 4 —— 因为状态栏那个数来自
 * `detectIndentation` 的**内容推断**，而 `workspace.getConfiguration("editor")`
 * 只读 settings 文件，**不反映**推断结果、`.editorconfig` 和语言覆盖的最终值。
 *
 * ## 取值优先级
 *
 * 1. `compelem.format.indentSize`（> 0）—— 扩展的显式配置，管的是我们自己
 *    重排的骨架，所以它对两个消费者都生效；
 * 2. 该文档对应编辑器的 `options` —— 这是**状态栏显示的那个值**，已包含
 *    `detectIndentation` / `.editorconfig` / 语言特定覆盖的全部影响；
 * 3. `getConfiguration("editor", uri)` —— 兜底，只有 settings 里的字面值。
 *
 * 三条都只产出 `{ unit, tabSize, insertSpaces }` 这一组自洽的值，调用方
 * 不许再自己拼 `" ".repeat(n)`。
 */
import * as vscode from "vscode";
import { getConfig } from "./config";

export interface EffectiveIndent {
  /** 一个缩进层级：`"\t"` 或若干空格。 */
  unit: string;
  /** 传给外部格式化器的 `FormattingOptions.tabSize`。 */
  tabSize: number;
  insertSpaces: boolean;
}

/**
 * 该文档实际生效的缩进。`doc` 省略时退化为「纯 settings」—— 只有在拿不到
 * 文档（例如启动期预热）时才这样，正常格式化路径都应传文档。
 */
export function effectiveIndent(doc?: vscode.TextDocument): EffectiveIndent {
  const size = getConfig().format.indentSize;
  if (size > 0) {
    // 显式「几个空格」：不论编辑器用什么，两个消费者都按这个数缩进。
    return { unit: " ".repeat(size), tabSize: size, insertSpaces: true };
  }

  const editor = doc
    ? vscode.window.visibleTextEditors.find((e) => e.document === doc)
    : undefined;
  const opts = editor?.options;
  // `tabSize` 可以是 `"auto"`（detectIndentation 尚未定论时），此时不能用。
  if (opts && typeof opts.tabSize === "number") {
    // `insertSpaces` is optional on `TextEditorOptions`; VS Code's default is true.
    const insertSpaces = opts.insertSpaces !== false;
    return {
      unit: insertSpaces ? " ".repeat(opts.tabSize) : "\t",
      tabSize: opts.tabSize,
      insertSpaces,
    };
  }

  const cfg = vscode.workspace.getConfiguration("editor", doc?.uri);
  const tabSize = cfg.get<number>("tabSize") ?? 2;
  const insertSpaces = cfg.get<boolean>("insertSpaces") ?? true;
  return {
    unit: insertSpaces ? " ".repeat(tabSize) : "\t",
    tabSize,
    insertSpaces,
  };
}

/** `compelem.format.indentSize` 与编辑器自己的缩进不一致时的两个数。 */
export interface IndentOverrideConflict {
  /** `compelem.format.indentSize` 的值。 */
  configured: number;
  /** 该文档编辑器状态栏上显示的 `Spaces: N`。 */
  editorTabSize: number;
}

/**
 * `compelem.format.indentSize` 是否**压住了**编辑器自己的缩进。
 *
 * 返回 `null` 表示没有冲突：设置是 `0`（跟随编辑器），或恰好与编辑器相同。
 *
 * ## 为什么需要单独暴露这个判断
 *
 * `indentSize > 0` 时 `effectiveIndent` 直接返回它，**压根不看编辑器**。于是
 * 状态栏上的 `Spaces: 4` 变成一句假信息：用户看到 4，格式化出来的却是 2，
 * 而且任何「我再改一下状态栏」的操作都不会有任何反应 —— 因为那个值根本不参与
 * 计算。实测踩过：用户把状态栏从 2 改到 4、重新格式化，`<style>` 里还是 2。
 *
 * 覆盖本身是合理需求（在一个 4 空格的项目里强制 `.ce` 用 2），所以不砍掉它，
 * 而是让 `format.ts` 在冲突时提示一次，把「隐形」变成「可见」。
 */
export function indentOverrideConflict(
  doc?: vscode.TextDocument
): IndentOverrideConflict | null {
  const configured = getConfig().format.indentSize;
  if (configured <= 0) return null;

  const editor = doc
    ? vscode.window.visibleTextEditors.find((e) => e.document === doc)
    : undefined;
  const editorTabSize = editor?.options.tabSize;
  // `"auto"`：编辑器还没定论，谈不上冲突。
  if (typeof editorTabSize !== "number") return null;
  if (editorTabSize === configured) return null;

  return { configured, editorTabSize };
}
