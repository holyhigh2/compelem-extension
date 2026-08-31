import MagicString from "magic-string"
import type { Plugin } from "vite"
import { collectHtmlComments } from "./tokenizer.js"

/**
 * vite-plugin-compelem-strip-comments
 *
 * 在 TS/TSX 编译阶段删除 `h\`\`` 模板内部的 HTML 注释（`<!-- ... -->`），
 * 并生成 sourcemap，保持开发态调试定位不漂移。
 *
 * 覆盖两种边界情况：
 *  - 注释内容包含 `${...}` 表达式，如 `<!--<div>${ifTrue('-->')}</div>-->`；
 *  - 注释位于插值表达式内部嵌套的 `h\`\`` 中。
 */

export interface StripHtmlCommentsOptions {
  /** 额外文件过滤：返回 false 则跳过该文件。默认自动仅处理 .ts/.tsx。 */
  filter?: (id: string, code: string) => boolean
}

export function stripHtmlComments(
  options: StripHtmlCommentsOptions = {}
): Plugin {
  const { filter } = options

  return {
    name: "vite-plugin-compelem-strip-comments",
    enforce: "pre",

    transform(code, id) {
      // 只处理 TypeScript 源码；其余交给后续插件
      if (!/\.(ts|tsx)$/.test(id)) return null
      if (filter && !filter(id, code)) return null

      const ranges = collectHtmlComments(code)
      if (!ranges.length) return null

      const s = new MagicString(code)
      for (const r of ranges) s.remove(r.start, r.end)

      return {
        code: s.toString(),
        map: s.generateMap({ hires: true, source: id })
      }
    }
  }
}

export default stripHtmlComments