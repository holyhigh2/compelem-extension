# vite-plugin-compelem-scss

一个 Vite 插件：在构建时将 compelem 组件中 `css\`...\`` 模板内的 SCSS 语法编译为纯 CSS。

**零运行时开销** —— 编译后的代码直接包含纯 CSS 字符串，运行时 `CssTemplate.getCssText()` 直接返回已编译结果。

## 安装

```bash
npm i -D vite-plugin-compelem-scss
# 编译 SCSS 需要 sass
npm i -D sass
# 运行时依赖（使用方项目必须已安装）
npm i compelem
```

> 本插件把 `compelem`、`sass`、`vite` 声明为 peerDependencies（`sass` 为可选）。

## 用法

`vite.config.ts`：

```ts
import { defineConfig } from "vite"
import { compelemScss } from "vite-plugin-compelem-scss"

export default defineConfig({
  plugins: [
    compelemScss({
      // onlyDev: true, // 设为 true 时生产构建跳过编译（适合预编译场景）
    })
  ]
})
```

组件中直接写 SCSS：

```ts
import { CompElem, tag, csscope, Csscope, css } from "compelem"

@tag("my-button")
@csscope(Csscope.INNER)
export class MyButton extends CompElem {
  static get css() {
    return css`
      $primary: #3b82f6;
      $spacing: 1rem;

      .btn {
        padding: $spacing;
        color: $primary;
        border: none;
        border-radius: 4px;
        background: transparent;

        &:hover {
          color: darken($primary, 10%);
        }

        @media (max-width: 768px) {
          padding: $spacing / 2;
        }
      }
    `
  }

  render() {
    return this.h`<button class="btn"><slot /></button>`
  }
}
```

构建后输出的代码将包含纯 CSS：

```ts
static get css() {
  return css`.btn{padding:1rem;color:#3b82f6;border:none;border-radius:4px;background:transparent}.btn:hover{color:rgb(4.37%,38.87%,95.23%)}@media(max-width: 768px){.btn{padding:.5rem}}`
}
```

## 选项

```ts
compelemScss({
  // 仅在开发模式下编译 SCSS（生产构建跳过）。
  // 设为 true 适合：生产环境使用预编译的 CSS 产物，开发时才编译。
  // 默认 false：开发和生产构建都编译。
  onlyDev: false,

  // 处理的文件匹配正则
  include: /\.[jt]sx?$/,

  // 排除的文件匹配正则
  exclude: /node_modules/,

  // 标签名，默认 `css`
  tag: "css",

  // 透传给 dart-sass compile 的额外选项
  sassOptions: {
    style: "compressed",        // 输出风格：compressed | expanded | compact
    loadPaths: ["src/styles"],  // @import 查找路径
    // 其他 dart-sass 编译选项...
  }
})
```

## 静态模板 vs 动态模板

模板里**含 `${}` 插值**的称为动态模板：

```ts
// 静态模板：交给 sass 编译，可用嵌套、变量、mixin、`&` 等 SCSS 语法
css`
  $c: #f00;
  .a { color: $c; &:hover { color: blue } }
`

// 动态模板：构建期无法编译 sass，原样透传，运行时由 `${}` 求值后拼接
css`.a[data-x="${x}"]{ color: ${c} }`
```

- **动态模板不会产生编译告警**。它们不是 SCSS，也不是错误，只是构建期不可编译。
- 动态模板中的静态片段不会走 sass 预处理（`$var` / 嵌套等按原样输出）。
- 需要在动态模板里用 SCSS 时，把 SCSS 放进**嵌套的静态模板**，内层会被正常编译：

  ```ts
  css`
    .a { color: red }
    ${css`
      $c: #f00;
      .b { color: $c }
    `}
  `
  ```

## 原理

1. **扫描** 阶段用逐字符扫描（`src/scan.ts`）定位 `css` 标签模板的精确区间，
   正确处理注释、字符串、转义反引号、`${}` 内的嵌套模板与花括号配对
2. 过滤出**静态模板**，用 `sass.compileString()` 编译为压缩 CSS
3. 用 `magic-string` 只替换模板体，保留 `` css`...` `` 结构
4. 生成 sourcemap 保持调试定位不漂移

运行时 `src/render/CssTemplate.ts` 完全不变，只是字符串拼接，性能零损耗。

## 注意事项

- 仅支持 `css\`...\`` 标签模板（`css` 函数调用形式不支持），默认标签名可用 `tag` 改
- 静态模板内必须是可以被 dart-sass 编译的合法 SCSS；写错会告警，报错行列已换算成**源文件绝对位置**
- `@import` 相对路径按源文件所在目录解析，可用 `sassOptions.loadPaths` 配置
- 生产构建建议设置 `onlyDev: false`，或配合预编译流程使用

## 许可证

MIT