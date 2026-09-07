import MagicString from "magic-string"
import type { Plugin } from "vite"

const CSS_TAG_RE = /\bcss\s*`([\s\S]*?)`/g

export interface CompelemScssPluginOptions {
  /** 仅在开发模式下编译 SCSS（生产构建跳过，假设使用预编译产物）。默认 false */
  onlyDev?: boolean
  /** 文件过滤正则，默认仅处理 .ts/.tsx */
  include?: RegExp
  /** 排除文件正则，默认排除 node_modules */
  exclude?: RegExp
  /** 透传给 dart-sass compile 的额外选项 */
  sassOptions?: Record<string, unknown>
}

export function compelemScss(options: CompelemScssPluginOptions = {}): Plugin {
  const {
    onlyDev = false,
    include = /\.[jt]sx?$/,
    exclude = /node_modules/,
    sassOptions = {}
  } = options

  return {
    name: "vite-plugin-compelem-scss",
    enforce: "pre",

    async transform(code, id) {
      if (!include.test(id) || exclude.test(id)) return null
      if (onlyDev && process.env.NODE_ENV === "production") return null

      const s = new MagicString(code)
      let match: RegExpExecArray | null
      let hasChanges = false

      while ((match = CSS_TAG_RE.exec(code)) !== null) {
        const [full, content] = match
        const start = match.index
        const end = start + full.length

        try {
          let compileString: typeof import("sass")["compileString"]
          try {
            ;({ compileString } = await import("sass"))
          } catch {
            this.error(
              `[vite-plugin-compelem-scss] 需要 sass 来编译 ${id} 中的 SCSS，请先安装：npm i -D sass`
            )
          }

          const result = compileString(content, {
            syntax: "scss",
            style: "compressed",
            sourceMap: false,
            ...sassOptions
          })

          // 替换模板内容为编译后的 CSS（保留 css`...` 结构，运行时零开销）
          // "css`" 长度为 4，结尾 "`" 长度为 1
          s.overwrite(start + 4, end - 1, result.css)
          hasChanges = true
        } catch (e) {
          const line = code.substring(0, start).split("\n").length
          this.warn(
            `[vite-plugin-compelem-scss] SCSS 编译失败 ${id}:${line}: ${e instanceof Error ? e.message : String(e)}`
          )
        }
      }

      if (!hasChanges) return null

      return {
        code: s.toString(),
        map: s.generateMap({ hires: true, source: id })
      }
    }
  }
}

export default compelemScss