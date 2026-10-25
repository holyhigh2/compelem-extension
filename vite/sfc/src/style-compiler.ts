/**
 * `<style lang="scss">` / `<style lang="sass">` 的编译期编译。
 *
 * 设计取舍：
 *
 * - **为什么在 sfc 内部编译，而不是复用 vite-plugin-compelem-scss**：那个插件
 *   在源码里扫 `css`` ` 标签模板，调用 `compileString` 时不传 `url`，所以
 *   `@use './tokens'` 相对的是 cwd 而不是 `.ce` 所在目录 —— 实测直接报
 *   `Can't find stylesheet to import.`。它还拿不到 style 段在文件里的行号，
 *   报错定位只能到模板相对坐标。
 * - **为什么不做结果缓存**：缓存键是块内容，而 `@use` 引入的文件不在键里。
 *   dev 下改 `_tokens.scss` 会让 `.ce` 失效重编，却命中旧缓存 —— 于是样式
 *   更新"没反应"。宁可每次编译，也不留这种隐形 bug。
 */
import { dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SfcStyleBlock } from './types.js'

/** dart-sass `compileString` 的最小结构，避免把 sass 变成硬类型依赖。 */
interface SassCompileResultLike {
  css: string
  loadedUrls?: URL[]
}

interface SassModuleLike {
  compileString(source: string, options?: Record<string, unknown>): SassCompileResultLike
}

const SASS_PACKAGE: string = 'sass'

let sassModule: SassModuleLike | null = null
let sassUnavailable = false

async function loadSass(): Promise<SassModuleLike> {
  if (sassModule) return sassModule
  if (sassUnavailable) throw new SassUnavailableError()
  try {
    sassModule = ((await import(SASS_PACKAGE)) as unknown) as SassModuleLike
    return sassModule
  } catch {
    sassUnavailable = true
    throw new SassUnavailableError()
  }
}

/** sass 未安装时的错误 —— 文案与 vite-plugin-compelem-scss 保持一致。 */
export class SassUnavailableError extends Error {
  constructor() {
    super('需要 sass 来编译 <style lang="scss">，请先安装：npm i -D sass')
    this.name = 'SassUnavailableError'
  }
}

/** sass 编译失败，message 已把块内坐标换算成 `.ce` 的绝对 `行:列`。 */
export class SfcStyleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SfcStyleError'
  }
}

/**
 * 去掉 dart-sass 输出的 U+FEFF。
 *
 * dart-sass 在输出含非 ASCII 字符时会带 BOM；它一旦粘在第一个选择器前面
 * （`\uFEFF.card{…}`），那条规则会被浏览器整条丢弃。
 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

interface SassErrorLike {
  sassMessage?: string
  message?: string
  span?: { start?: { line?: number; column?: number } }
}

/**
 * 把 sass 的块内错误位置换算成 `.ce` 的绝对行号。
 *
 * dart-sass 的 `span.start.line` 是 0 基、`column` 是 1 基；`block.line` 是
 * 块首行在 `.ce` 中的 1 基行号，两者相加即为绝对行。
 */
function toSfcError(e: unknown, block: SfcStyleBlock): SfcStyleError {
  const err = e as SassErrorLike
  const message = err?.sassMessage ?? err?.message ?? String(e)
  const relLine = err?.span?.start?.line
  if (relLine == null) return new SfcStyleError(message)
  const absLine = (block.line ?? 1) + relLine
  const col = err?.span?.start?.column ?? 1
  return new SfcStyleError(`${absLine}:${col}: ${message}`)
}

/**
 * 编译单个 style 块。
 *
 * `url` 必须指向真实的 `.ce` 文件：dart-sass 用它作为 `@use` / `@import`
 * 相对路径的锚点。`loadPaths` additionally lets `@use 'pkg/tokens'` resolve
 * from `node_modules` the way bundlers expect.
 */
export async function compileStyleBlock(
  block: SfcStyleBlock,
  filename: string,
  sassOptions: Record<string, unknown> = {},
): Promise<{ css: string; deps: string[] }> {
  if (block.lang === 'css') return { css: block.content, deps: [] }

  const sass = await loadSass()

  // syntax / url 由插件掌控：前者对应 lang，后者是 @use 的解析锚点。
  const { syntax: _ignoredSyntax, url: _ignoredUrl, loadPaths: extraPaths, ...rest } = sassOptions

  try {
    const result = sass.compileString(block.content, {
      ...rest,
      syntax: block.lang === 'sass' ? 'indented' : 'scss',
      style: 'compressed',
      sourceMap: false,
      url: pathToFileURL(filename),
      loadPaths: [
        ...(Array.isArray(extraPaths) ? (extraPaths as string[]) : []),
        dirname(filename),
        'node_modules',
      ],
    })
    return {
      css: stripBom(result.css),
      deps: (result.loadedUrls ?? []).map(u => fileURLToPath(u)),
    }
  } catch (e) {
    if (e instanceof SassUnavailableError) throw e
    throw toSfcError(e, block)
  }
}

/**
 * 就地编译所有非 `css` 块，返回它们引用的外部文件（供 `addWatchFile`）。
 *
 * 就地改写是为了让 `generateCode` 保持同步：它只负责拼装，不该关心 sass。
 */
export async function compileStyleBlocks(
  blocks: SfcStyleBlock[],
  filename: string,
  sassOptions: Record<string, unknown> = {},
): Promise<string[]> {
  const deps: string[] = []
  for (const block of blocks) {
    if (block.lang === 'css') continue
    const res = await compileStyleBlock(block, filename, sassOptions)
    block.content = res.css
    // 编译产物已是纯 CSS，后续 codegen 按 CSS 处理
    block.lang = 'css'
    deps.push(...res.deps)
  }
  return Array.from(new Set(deps))
}
