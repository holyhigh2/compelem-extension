# Compelem VSCode 扩展

一个为 [compelem](https://github.com/holyhigh2/compelem) 组件框架提供
丰富编辑支持的 VS Code 扩展，特别针对组件 `render()` 函数内
``` h`...` ``` 标签模板中编写的 HTML 风格标记。

## 功能特性

### 1. 语法高亮
- ``` h`...` ```函数中的HTML字符会进行高亮显示
- ```css`...` ```模板函数中的css字符会进行高亮显示
- 所有 compelem 指令函数（`show / ifTrue / ifElse / forEach / when /
  slot / html / classes / styles / model / bind ...`）可配置独立颜色
- 光标位于标签上时，会高亮显示匹配的开启 / 闭合标签名
- 成对标签可以折叠

### 2. 格式化
- 支持右键格式化``` h`...` ``` 函数中的HTML字符模板
- 长标签会被拆分成每行一个属性；短元素（如 `<span>Hello</span>`）保持单行
- 当你希望保留内置 TypeScript 格式化器作为默认文档格式化器时，可使用
  `Compelem: Format h`\` templates` 命令。
- 可通过 `compelem.format.indentSize` 设置缩进空格数（默认 `0` 表示跟随编辑器的 `tabSize`）

### 3. IntelliSense 与补全
- 在 ``` h`...` ```函数内输入 `<l-`（或 PascalCase 前缀）会列出工作区中已注册的
  组件。
- 在组件标签上输入 `.` 会列出组件的 **props** —— 包括通过 `extends`
  继承而来的属性（例如来自基类的 `color` / `size` / `disabled`）
  ——并显示其类型、默认值以及 `@attrs` 文档
- 输入 `<div>` 这类开始标签时会自动插入 `</div>`，并将光标移动到元素内部。
- 在组件标签上输入`<xx 属性名=` 会自动插入 `"${this.value}"`
- 在任意标签上输入（`show / bind / classes / styles / model / html`）
  会被建议为标签指令片段，如 `${show(this.visible)}` ；而在 `${ ... }` 内部，则会建议
  文本指令（`forEach / when / ifTrue / ifElse / slot`）

### 4. 代码片段
- `render` → 生成 `render()` 并返回包含根 `<div>` 的 ```h`...` ```函数模板。
- `@watch` → 生成一个空的 `@watch(...)` 方法。
- `@computed` → 生成一个空的 `@computed` 取值器。

### 5. 诊断
- `ref` 属性必须是一个 `createRef` 成员的插值，例如
  `ref="${this.xxRef}"`
- `.xx` 指令属性只允许用于 `l-xx` 或 PascalCase 组件（例如
  `<l-input .value="${this.xx}">`）
- `.native` 事件修饰符仅允许用于 `l-xx` 组件；`<div
  @click.native="...">` 会被标记错误。

### 6. 导航
- 按住 Ctrl 并点击组件标签（`l-xx` / PascalCase）可跳转到其 `@tag` 类定义。
- 按住 Ctrl 并点击 `this.xxx` 引用可跳转到该成员声明
- 按住 Ctrl 并点击 CSS 类可在样式文件中找到其 `.class` 选择器。
- 对于跨文件查找，会回退到 VS Code 的工作区符号搜索。

## 许可证
[Copyright (c) 2026 holyhigh2](./LICENSE)
