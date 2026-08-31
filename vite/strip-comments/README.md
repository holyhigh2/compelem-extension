# vite-plugin-compelem-strip-comments

一个 Vite 插件：在编译 `.ts` / `.tsx` 源码时，删除 compelem `h\`\` ` 模板内部的 HTML 注释（`<!-- ... -->\`），并生成 sourcemap，保持开发态调试定位不漂移。

```ts
// 编译前
const tpl = h`
  <div>
    <!-- 生命周期内不再生效的旧文案 -->
    <span>Hello</span>
  </div>
`

// 编译后（注释整体移除）
const tpl = h`
  <div>
    <span>Hello</span>
  </div>
`
```

## 安装

```bash
npm i -D vite-plugin-compelem-strip-comments
```

## 用法

`vite.config.ts`：

```ts
import { defineConfig } from "vite"
import { stripHtmlComments } from "vite-plugin-compelem-strip-comments"

export default defineConfig({
  plugins: [stripHtmlComments()]
})
```

## 行为边界

仅处理 `h\`\`\` 标记模板内部的、**已闭合**的 HTML 注释，支持两种嵌套场景：

```ts
// 1) 注释内容包含 ${...} 表达式（表达式字符串里的 `-->` 不会被误判为闭合）
const a = h`<!--<div>${ifTrue('-->')}</div>-->`

// 2) 注释位于插值表达式内部嵌套的 h`` 中
const b = h`${ifTrue(h`<!-- remove me -->`)}`
```

不处理：其他任意模板字符串、普通 TS 注释（`//` `/* */`）、模板之外的代码、
以及未闭合的 `<!--`（可能仍在书写或存在条件拼接）。

## 选项

```ts
stripHtmlComments({
  // 额外文件过滤；返回 false 则跳过该文件（默认仅处理 .ts/.tsx）
  filter: (id, code) => id.endsWith("app.ts")
})
```

## 许可证

MIT
