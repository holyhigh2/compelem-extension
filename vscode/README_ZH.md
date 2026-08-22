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
- 在任意标签的属性区会提示 **通用 HTML 属性**：`class / style / name / id /
  title / hidden / tabindex / role / aria-label / aria-hidden / lang / dir /
  slot` 以及 `data-*`（回车插入 `class=""`，光标位于引号之间）
- 在标签上输入 `@` 会提示**事件名**：普通标签按类型提示专属事件
  （`<slot>` → `slotchange`，`<input>` → `input` / `change`，`<form>` →
  `submit` 等），组件标签额外提示其 `@emits` 中声明的事件；选中仅插入事件名，
  便于继续输入修饰符
- 在事件后输入 `.` 会提示**事件修饰符**（`self / stop / prevent / once /
  capture / passive / left / right / middle / ctrl / alt / shift / meta / esc /
  debounce / throttle`），支持链式书写（`@click.stop.self`），已用修饰符自动去重
- 事件后输入 `=` 会自动插入处理器引用（`@click=` → `@click="${this.onClick}"`，
  修饰符不会泄漏进方法名）；`@` 完整绑定也可通过补全一步完成
- 输入 `<div>` 这类开始标签时会自动插入 `</div>`，并将光标移动到元素内部。
- 在组件标签上输入`<xx 属性名=` 会自动插入 `"${this.value}"`
- 在任意标签上输入（`show / bind / classes / styles / model / html`）
  会被建议为标签指令片段，如 `${show(this.visible)}` ；而在 `${ ... }` 内部，则会建议
  文本指令（`forEach / when / ifTrue / ifElse / slot`）
- 输入 `@`（模板外）会提示**装饰器**：`@computed / @watch / @query / @tag /
  @prop / @csscope`，选择后自动补全

### 4. 代码片段
- `render` → 生成 `render()` 并返回包含根 `<div>` 的 ```h`...` ```函数模板。
- `@watch` → 生成一个空的 `@watch(...)` 方法。
- `@computed` → 生成一个空的 `@computed` 取值器。
- `@csscope` → 生成 `@csscope(Csscope.INNER)` 静态 getter 模板。

### 5. 诊断
- `ref` 属性必须是一个 `createRef` 成员的插值，例如
  `ref="${this.xxRef}"`
- `.xx` 指令属性只允许用于 `l-xx` 或 PascalCase 组件（例如
  `<l-input .value="${this.xx}">`）；`<slot>` 上的 `.xx` 是合法的
- `.native` 事件修饰符仅允许用于 `l-xx` 组件；`<div
  @click.native="...">` 会被标记错误。
- 同一指令（`show / bind / classes ...`）在每个元素上只能出现一次
- 装饰器位置校验：`@csscope` 只能用于静态 getter，`@watch` 只能用于方法，
  `@computed` 只能用于非静态 getter，`@emits` / `@tag` 只能用于类
- `this.emit(...)` 的事件名必须已在当前类的 `@emits` 中声明（沿 `extends`
  继承链合并祖先声明；整条链都没有 `@emits` 时不校验）
- `@event="${this.onXxx}"` 的值必须是函数引用（方法 / 箭头函数字段 /
  `function` 字段），成员缺失或非函数都会被标记

### 6. 导航
- 按住 Ctrl 并点击组件标签（`l-xx` / PascalCase）可跳转到其 `@tag` 类定义。
- 按住 Ctrl 并点击 `this.xxx` 引用可跳转到该成员声明
- 按住 Ctrl 并点击 CSS 类可在样式文件中找到其 `.class` 选择器。
- 对于跨文件查找，会回退到 VS Code 的工作区符号搜索。

### 7. HTML 注释切换
在 `h\`\`` 模板内，`Ctrl+/` 默认插入的是 JS 行注释（`//`）。本扩展已将
`Ctrl+/`（macOS 为 `Cmd+/`）与 `Ctrl+Shift+/`（macOS 为 `Cmd+Shift+/`）
绑定到命令 `compelem.toggleComment` / `compelem.toggleBlockComment`（仅限
TypeScript / TypeScript React 文件），改为 HTML 注释，开箱即用。如需
调整，可在 `keybindings.json` 覆盖：

```json
{
  "key": "ctrl+/",
  "command": "compelem.toggleComment",
  "when": "editorTextFocus && (editorLangId == typescript || editorLangId == typescriptreact)"
}
```

- 行注释（`Ctrl+/`）：未选择文本时，将光标所在行包裹为 `<!-- ... -->`
  （再次按下取消）；选择了文本时，对选区覆盖的**每一行**逐行包裹
  （保留各行缩进），已注释的行取消。
- 块注释（`Ctrl+Shift+/`）：将选中内容整体包裹为 `<!-- ... -->`
  （多行时跨行包裹；再次按下取消）；无选区时插入空的 `<!--  -->`。
- 模板以外的代码保持 VS Code 原生的 `//` / `/* */` 注释行为。

## 许可证
[Copyright (c) 2026 holyhigh2](./LICENSE)
