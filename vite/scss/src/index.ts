import MagicString from "magic-string"
import type { Plugin } from "vite"
import { lineOf, scanTaggedTemplates, type TaggedTemplate } from "./scan.js"

export interface CompelemScssPluginOptions {
  /** 仅在开发模式下编译 SCSS（生产构建跳过，假设使用预编译产物）。默认 false */
  onlyDev?: boolean
  /** 文件过滤正则，默认仅处理 .ts/.tsx */
  include?: RegExp
  /** 排除文件正则，默认排除 node_modules */
  exclude?: RegExp
  /** 标签名，默认 `css` */
  tag?: string
  /** 透传给 dart-sass compile 的额外选项 */
  sassOptions?: Record<string, unknown>
}

type CompileString = typeof import("sass")["compileString"]

let cachedCompileString: CompileString | null = null

async function loadSass(): Promise<CompileString> {
  if (cachedCompileString) return cachedCompileString
  cachedCompileString = (await import("sass")).compileString
  return cachedCompileString
}

/**
 * Drop a leading U+FEFF. dart-sass emits one when the output contains
 * non-ASCII characters; inside a tagged template it would glue onto the first
 * selector and void that rule.
 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

interface SassError {
  sassMessage?: string
  span?: { start?: { line?: number; column?: number } }
}

/**
 * 把 sass 报错的模板内相对行列换算成源文件绝对行列，
 * 否则用户只能看到 "1:2" 这种相对于模板的坐标，定位不到真实位置。
 *
 * 注意 dart-sass 的 `span.start.line` 是 0 基，`span.start.column` 是 1 基。
 */
function describeError(e: unknown, code: string, tpl: TaggedTemplate): string {
  const err = e as SassError
  const message = err?.sassMessage ?? (e instanceof Error ? e.message : String(e))
  const startLine = err?.span?.start?.line
  const startColumn = err?.span?.start?.column
  const base = lineOf(code, tpl.bodyStart)
  if (startLine == null) return `${base}: ${message}`
  return `${base + startLine}:${startColumn ?? 1}: ${message}`
}

export function compelemScss(options: CompelemScssPluginOptions = {}): Plugin {
  const {
    onlyDev = false,
    include = /\.[jt]sx?$/,
    exclude = /node_modules/,
    tag = "css",
    sassOptions = {}
  } = options

  return {
    name: "vite-plugin-compelem-scss",
    enforce: "pre",

    async transform(code, id) {
      if (!include.test(id) || exclude.test(id)) return null
      if (onlyDev && process.env.NODE_ENV === "production") return null

      const templates = scanTaggedTemplates(code, tag)
      // 含 `${}` 插值的动态模板无法在构建期交给 sass 编译（原样透传即可），
      // 只有静态模板才是本插件的目标
      const statics = templates.filter(t => !t.dynamic)
      if (statics.length === 0) return null

      let compileString: CompileString
      try {
        compileString = await loadSass()
      } catch {
        this.error(
          `[vite-plugin-compelem-scss] 需要 sass 来编译 ${id} 中的 SCSS，请先安装：npm i -D sass`
        )
        return null
      }

      const s = new MagicString(code)
      let hasChanges = false

      for (const tpl of statics) {
        try {
          const result = compileString(tpl.raw, {
            syntax: "scss",
            style: "compressed",
            sourceMap: false,
            ...sassOptions
          })

          // 只替换模板体（保留 `css` 标签与首尾反引号，运行时零开销）
          // A dart-sass BOM must not reach the template body: it would attach
          // itself to the first selector and void that rule (see the note in
          // vite-plugin-compelem-css). `replaceSync` always reads UTF-8.
          s.overwrite(tpl.bodyStart, tpl.bodyEnd, stripBom(result.css))
          hasChanges = true
        } catch (e) {
          this.warn(
            `[vite-plugin-compelem-scss] SCSS 编译失败 ${id}:${describeError(e, code, tpl)}`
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