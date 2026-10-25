import { readFileSync } from "node:fs"
import * as path from "node:path"
import type { Plugin } from "vite"

/**
 * vite-plugin-compelem-css
 */

export interface CompelemCssPluginOptions {
  /** 触发转换的 query 后缀，默认 tmpl（即 import x from "./a.scss?tmpl"） */
  query?: string
  /** 透传给 dart-sass compile 的额外选项（loadPaths / style 等） */
  sassOptions?: Record<string, unknown>
}

/**
 * Drop a leading U+FEFF.
 *
 * dart-sass prefixes a byte-order mark when the output contains non-ASCII
 * characters. That is correct for a `.css` file, but this text is embedded in
 * a tagged template and later handed to `CSSStyleSheet.replaceSync`, where the
 * BOM is no longer an encoding hint — it glues itself to the first selector
 * (`\uFEFF.card { … }` matches nothing) and silently drops that rule.
 * `replaceSync` always decodes as UTF-8, so removing it loses nothing.
 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function compelemCss(options: CompelemCssPluginOptions = {}): Plugin {
  const query = options.query ?? "tmpl"
  const qMark = `?${query}`
  const sassOptions = options.sassOptions ?? {}
  // NUL 前缀是 Vite 识别虚拟模块的标准做法
  const PREFIX = "\u0000compelem-css:"
  // vite 的 Plugin 类型把 resolveId 的 this 声明为 rollup 的 PluginContext
  // （其上没有 config），运行时才有；经 configResolved 缓存 root，
  // 供 dev 下 URL 风格路径折算成真实绝对路径。
  let root = process.cwd()

  return {
    name: "vite-plugin-compelem-css",
    enforce: "pre",

    configResolved(config) {
      root = config.root
    },

    resolveId(source, importer) {
      if (!source.includes(qMark)) return
      const qIdx = source.indexOf(qMark)
      let file = source.slice(0, qIdx)
      // dev 下 importer 是 root-relative URL 风格（/pages/t1/Panel.ce），
      // 浏览器直接请求 ?tmpl 时 source 同样如此；win32 的 path.resolve 会把
      // 开头的 "/" 解释成盘根（F:\pages\...），必须先折算成真实绝对路径。
      // build 下 rollup 传绝对路径 importer，走 isAbsolute 分支保持原行为。
      const importerFile = importer ? importer.split("?")[0] : ""
      let baseDir: string
      if (file.startsWith("/")) {
        baseDir = root
        file = file.slice(1)
      } else if (path.isAbsolute(importerFile)) {
        baseDir = path.dirname(importerFile)
      } else if (importerFile) {
        baseDir = path.dirname(path.resolve(root, `.${importerFile}`))
      } else {
        baseDir = root
      }
      // 归一化为正斜杠，保证虚拟 id 在 dev（URL）下稳定
      const realPath = path.resolve(baseDir, file).split(path.sep).join("/")
      // 保留原扩展名并追加 .gen.js：
      // - 原扩展名让 load 能还原出真实文件；
      // - .gen.js 后缀让 Vite css 插件忽略该虚拟模块。
      const vid = `${PREFIX}${realPath}.gen.js`
      return vid
    },

    async load(id) {
      if (!id.startsWith(PREFIX)) return null
      // 从虚拟 id 还原真实路径（去掉虚拟前缀与 .gen.js 后缀）
      const encoded = id.slice(PREFIX.length).replace(/\.gen\.js$/, "")
      if (!/\.(scss|sass|css)$/i.test(encoded)) return null
      // path.resolve 同时归一化正/反斜杠，得到可用于读文件/编译的本地绝对路径
      const realPath = path.resolve(encoded)

      let cssText: string

      if (/\.(scss|sass)$/i.test(realPath)) {
        // 懒加载 sass，避免未安装时报错影响其它构建路径
        let compile: typeof import("sass")["compile"]
        try {
          ; ({ compile } = await import("sass"))
        } catch {
          this.error(
            `[vite-plugin-compelem-css] 需要 sass 来编译 ${realPath}，请先安装：npm i -D sass`
          )
        }
        const result = compile(realPath, {
          loadPaths: [path.dirname(realPath)],
          ...sassOptions
        })
        cssText = stripBom(result.css)
      } else {
        cssText = stripBom(readFileSync(realPath, "utf-8"))
      }

      // 让 Vite 监听原文件，修改后触发重新编译（虚拟模块需手动监听）
      this.addWatchFile?.(realPath)

      // JSON.stringify 已处理引号/反斜杠/换行；再转义 U+2028/2029（JSON 合法但 JS 字面量非法）
      const jsonCss = JSON.stringify(cssText)
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029")

      const code =
        `import { css } from "compelem";
` +
        `const __compelemCss = ${jsonCss};
` +
        `const __compelemCssTpl = css([__compelemCss]);
` +
        `export default __compelemCssTpl;
`

      return { code, map: null }
    }
  }
}

export default compelemCss
