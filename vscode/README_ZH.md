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
- 光标位于标签上时，会高亮显示匹配的开启 / 闭合标签名 —— 包括 `${ifElse(...)}` /
  `${forEach(...)}` / `${when(...)}` 分支里的标签（在该分支内部配对，而不是退回外层 `<template>`）。
- `.ce` 文件的 `<script>` 段按 `source.ts` 词法解析，与等价的 `.ts` 文件**逐 token 一致** ——
  装饰器（`@state` / `@tag` …）着色与 `.ts` 相同，`Ctrl+/` 插入的是 `//` 行注释而不是 HTML 注释。
- `.ce` 文件中，指令分支渲染的视图模板（`${ifElse(...)}` / `${forEach(...)}` / `${when(...)}`
  里的 `` () => h`...` ``）与 `<template>` 内的标记**同样按 HTML 高亮**，任意嵌套层级都成立；
  包在外面的 `${...}` 仍是 TypeScript。
- 代码折叠：
  - `` h`...` `` 模板（`.ts` / `.tsx`）与 `.ce` 的 `<template>` 正文中的成对 HTML 标签可折叠；
  - `.ce` 文件中，包在 `${...}` 指令里的 `` h`...` `` 模板同样可折叠 —— 不只是直接写在
    `<template>` 里的标签；
  - 仅 `.ce` 文件：顶层 section 标签（`<template>` / `<script>` / `<style>` /
    `<cssvar>`）可折叠，`<script>` 与 `<style>` 内所有跨行 `{ ... }` 块也可折叠。
    字符串、注释、模板字面量 `${...}` 与正则字面量内的花括号会被忽略。
  - 由 `compelem.folding.enabled` 控制（默认开启）。

### 2. 格式化
- 支持右键格式化``` h`...` ``` 函数中的HTML字符模板
- 长标签会被拆分成每行一个属性；短元素（如 `<span>Hello</span>`）保持单行
- 当你希望保留内置 TypeScript 格式化器作为默认文档格式化器时，可使用
  `Compelem: Format h`\` templates` 命令。
- 可通过 `compelem.format.indentSize` 设置缩进空格数（默认 `0` 表示跟随编辑器的
  `tabSize`，也就是状态栏上那个 `Spaces: N`）。设为正数会对 `.ce` 文件**覆盖**该值，
  此时再改状态栏的 `Spaces` 不会生效；两者不一致时扩展会在状态栏提示一次。
- `.ce` 文件中，`<script>` / `<style>` / `<cssvar>` 的内容会交给 VS Code 自带的
  TypeScript / CSS 格式化器处理，并**在节标签下缩进一级**，与 `<template>` 保持一致。
  非 CSS 的 `<style>`（如 `lang="scss"`）只做缩进，不会交给 CSS 格式化器改写其嵌套结构。
- 把 `compelem.format.embeddedIndent` 设为 `flush` 可让这些内容保持顶格（Vue 的惯例）。
  当 `<script>` 里有多行模板字符串（前导空白属于字符串内容）时建议用 `flush`。
  `compelem.format.embeddedSections: false` 可整体关闭该处理。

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
- **`.ce` 文件**：在 `<script>`、`<template>` 表达式、以及 `<cssvar>` 的**值**里
  触发补全时，由真正的 TypeScript 语言服务作答（请求转发），因此类型、方法、
  继承成员都能给出；基于正则的 `this.` 列表只作为桥接覆盖不到时的兜底。
- **`.ce` 的 section 标签**（`<style ...>`）：属性名与属性值都有提示。
  `lang` 只给 `css / scss / sass`（构建期由 dart-sass 编译，其他值会被直接报错），
  `scope` 给 `inner / host / global`，且可空格分隔多值（`scope="host inner"`，
  输入时只替换光标所在的词并跳过已写的词）。`<template>` / `<script>` /
  `<cssvar>` 不接受任何属性，因此不提示。section 标签必须顶格（与构建的
  `^<(template|script|style|cssvar)` 规则一致），缩进的 `<style>` 视为模板内的普通
  元素，不给 section 属性。
  值的提示有两条入口：① 选中 `lang` / `scope` 时插入的是 **choice 片段**，
  光标处立刻弹出可选值列表，直接上下选；② 引号内手动输入时按 `Ctrl+Space`。
  （属性值位于**字符串内**，而 VS Code 的默认设置
  `editor.quickSuggestions.strings` 是 `"off"`，字符串里打字不会自动请求补全；
  本扩展把 `"` / `'` 注册为 trigger character，所以输入开引号的瞬间也会弹。）

### 4. 代码片段
- `render` → 生成 `render()` 并返回包含根 `<div>` 的 ```h`...` ```函数模板。
- `@watch` → 生成一个空的 `@watch(...)` 方法。
- `@computed` → 生成一个空的 `@computed` 取值器。
- `@csscope` → 生成 `@csscope(Csscope.INNER)` 静态 getter 模板。

### 5. 诊断
- `ref` 属性必须是一个 `createRef` 成员的插值，例如
  `ref="${this.xxRef}"`
- `.xx` 指令属性可用于任意组件标签 —— `ce-xx` 元素、带短横线的自定义元素
  名（如 `ce-xx`、`a-b-c`）或 PascalCase 组件（例如
  `<l-input .value="${this.xx}">`）；`<slot>` 上的 `.xx` 是合法的
- 同一指令（`show / bind / classes ...`）在每个元素上只能出现一次
- 装饰器位置校验：`@csscope` 只能用于静态 getter，`@watch` 只能用于方法，
  `@computed` 只能用于非静态 getter，`@emits` / `@tag` 只能用于类
- `this.emit(...)` 的事件名必须已在当前类的 `@emits` 中声明（沿 `extends`
  继承链合并祖先声明；整条链都没有 `@emits` 时不校验）
- `@event="${this.onXxx}"` 的值必须是函数引用（方法 / 箭头函数字段 /
  `function` 字段），成员缺失或非函数都会被标记
- **`<script>` 段的形状规则**（有 `<template>` 的 `.ce` 必须恰好一个组件类）：
  `E-CE-CLASS-COUNT`（0 个或多于 1 个）、`E-CE-CLASS-EXPORT`（没导出）、
  `E-CE-CLASS-BASE`（没继承或基类追不到 `CompElem`，如 `extends HTMLElement`）。
  以来源 `compelem-sfc` 显示，红线落在 `class Name` 上。**用的就是构建期那份实现**
  （`vite/sfc/src/script-rules.ts` 编进 `out/vendor/`），所以编辑器与 `vite build`
  不可能给出不同结论。注意判定按构建的 section 规则：**顶格**才算 section，
  缩进或单行的 `<script>` 在构建里压根不存在，因此这里会报"一个类也没有"。
  没有 `<template>` 的 `.ce` 是普通模块，不检查。
- **`<script>` 段的 TypeScript 类型错误**：这一段会交给一份私有的 TS 语言服务
  检查，TS 语义错误（如 `TS2322` 类型不匹配、`TS2300` 重复标识符）以来源 `ts`
  显示。典型例子是在一个 `<script>` 里写了两遍同名的 `class X` —— 两处声明各报
  一条 `TS2300 Duplicate identifier`。注意这只是编辑器提示；构建期由 esbuild 在
  TS→JS 降级阶段报 `The symbol "X" has already been declared`（带 `.ce` 行号）。

### 6. 导航与悬浮提示
- 按住 Ctrl 并点击组件标签（`l-xx` / PascalCase）可跳转到其 `@tag` 类定义。
- 按住 Ctrl 并点击 `this.xxx` 引用可跳转到该成员声明
- 按住 Ctrl 并点击 CSS 类可找到其 `.class` 选择器：先在本文件的
  `css``` / `styleSheet``` / `insertStyleSheet``` 模板字面量里找，再找
  `<style>` 段，最后在 `**/*.{scss,css,less,ce}` 中搜索（含其它 `.ce` 组件）。
- **`.ce` 文件**：三段内容会转发给 VS Code 内置的 TypeScript 语言服务 ——
  `<script>` 段、`<template>` 内的表达式（`${...}` / `{...}`）、以及 `<cssvar>`
  每一项的**值表达式**（`accentColor: this.count > 2 ? … : …`）。因此 import
  进来的类、类成员、继承成员都能精确跳转——目标在别的文件时按原样跳；目标落在
  组件类体里时，会映射回本文件的 `<script>` 段。`<template>` 里的标记
  （如 `class="..."`）不是 JS，走上面的 CSS 类查找；`<cssvar>` 的**键名**同理，
  只有值是表达式。
- **悬浮提示（hover）** 复用同一条转发的三段内容：悬浮某个符号时，显示与 `.ts`
  文件里完全相同的签名与文档。标记部分**刻意不给提示** —— 没有正则兜底，
  猜出来的 tooltip 比没有更糟。（悬浮装饰器的 `@` 符号本身没有提示，`.ce` 与
  `.ts` 一致：TypeScript 只对标识符作答，不对标点作答。）
- 不提供工作区符号搜索兜底——仅支持上述几类跳转。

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
