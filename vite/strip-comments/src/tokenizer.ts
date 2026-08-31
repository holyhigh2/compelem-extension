/**
 * 一个无依赖的递归 tokenizer，用于在 `.ts` / `.tsx` 源码中定位 compelem
 * `h\`\`` 模板内的 HTML 注释范围。
 *
 * 它区分「模板内容层」与「插值表达式层」：
 *
 *  - 模板内容层：只在模板字面量的非插值文本里匹配 `<!-- ... -->`；
 *  - 插值表达式层：跳过 `${ ... }`，但递归进入表达式内部嵌套的 `h\`\``
 *    继续找注释。
 *
 * 由此覆盖两类边界情况：
 *  1. 注释内容包含表达式，如 `<!--<div>${ifTrue('-->')}</div>-->` —— 寻找
 *     闭合 `-->` 时会跳过 `${...}`，插值里字符串的 `-->` 不会误判为闭合。
 *  2. 注释写在插值表达式内的 `h\`\`` 中，如 `${expr(h\`<!--x-->\`)}`。
 *
 * 所有范围均为源码字符偏移。
 */

export interface TemplateRange {
  start: number
  end: number
}

/** 跳过 `'...'` / `"..."` 字符串，返回闭合引号之后的偏移。 */
function skipQuoted(text: string, i: number, q: string): number {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j]
    if (c === "\\") {
      j++
      continue
    }
    if (c === q) return j + 1
  }
  return text.length
}

/**
 * 跳过一段以 `（i 指向反引号）开头的模板字面量，返回闭合反引号之后的偏移。
 * 正确处理转义 `` \` `` 与 `${ ... }` 插值（插值内可再嵌套模板字面量）。
 */
function skipTemplateLiteral(text: string, i: number): number {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j]
    const n = text[j + 1]
    if (c === "\\") {
      j++
      continue
    }
    if (c === "`") return j + 1
    if (c === "$" && n === "{") {
      j = skipTemplateExpr(text, j + 1) - 1
      continue
    }
  }
  return text.length
}

/**
 * 跳过一段 `${ ... }` 表达式（i 指向 '{'），返回匹配 '}' 之后的偏移。
 * 正确处理嵌套花括号、单/双引号字符串与嵌套模板字面量。
 */
function skipTemplateExpr(text: string, i: number): number {
  let depth = 1
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j]
    const n = text[j + 1]
    if (c === "'") {
      j = skipQuoted(text, j, "'") - 1
      continue
    }
    if (c === '"') {
      j = skipQuoted(text, j, '"') - 1
      continue
    }
    if (c === "`") {
      j = skipTemplateLiteral(text, j) - 1
      continue
    }
    if (c === "$" && n === "{") {
      depth++
      j++
      continue
    }
    if (c === "{") {
      depth++
      continue
    }
    if (c === "}") {
      depth--
      if (depth === 0) return j + 1
      continue
    }
  }
  return text.length
}

/**
 * 在模板内容区 [start, end) 内寻找一个补全的 `-->`，并跳过 `${...}` 插值，
 * 以避免把插值字符串里的 `-->` 误当作注释闭合。返回 `-->` 起点，找不到返回 -1。
 */
function findCommentClose(
  text: string,
  from: number,
  end: number
): number {
  let i = from
  while (i < end) {
    if (text[i] === "$" && text[i + 1] === "{") {
      i = skipTemplateExpr(text, i + 1)
      continue
    }
    if (text[i] === "-" && text[i + 1] === "-" && text[i + 2] === ">") {
      return i
    }
    i++
  }
  return -1
}

/** 收集下一轮注释范围的临时结果。 */
const collectInner = (
  text: string,
  start: number,
  end: number,
  out: TemplateRange[]
): void => {
  let i = start
  while (i < end) {
    const c = text[i]
    if (c === "$" && text[i + 1] === "{") {
      // 进入插值表达式层，继续找表达式内的嵌套 h``
      const exprEnd = skipTemplateExpr(text, i + 1)
      collectHWithinExpr(text, i, exprEnd, out)
      i = exprEnd
      continue
    }
    if (c === "<" && text.startsWith("<!--", i)) {
      const close = findCommentClose(text, i + 4, end)
      if (close >= 0) {
        out.push({ start: i, end: close + 3 })
      }
      i = close >= 0 ? close + 3 : i + 4
      continue
    }
    i++
  }
}

/**
 * 在表达式层级 JS 文本 [from, to) 内寻找 `h\`\`` 模板（跳过字符串、模板
 * 字面量与注释），并对每个模板内容递归收集 HTML 注释。这是嵌套 h`` 的入口。
 */
const collectHWithinExpr = (
  text: string,
  from: number,
  to: number,
  out: TemplateRange[]
): void => {
  let i = from
  while (i < to) {
    const c = text[i]
    if (c === "'") {
      i = skipQuoted(text, i, "'")
      continue
    }
    if (c === '"') {
      i = skipQuoted(text, i, '"')
      continue
    }
    if (c === "`") {
      i = skipTemplateLiteral(text, i)
      continue
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i)
      i = nl < 0 ? to : nl + 1
      continue
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2)
      i = e < 0 ? to : e + 2
      continue
    }
    if (
      c === "h" &&
      text[i + 1] === "`" &&
      (i === from || !/[A-Za-z0-9_$]/.test(text[i - 1]))
    ) {
      // 前一个字符不是标识符字符，视为顶层 h`` 模板
      const innerStart = i + 2
      const endOffset = skipTemplateLiteral(text, i + 1)
      collectInner(text, innerStart, endOffset - 1, out)
      i = endOffset
      continue
    }
    i++
  }
}

/**
 * 扫描整份源码，收集所有 `h\`\`` 模板内的、已补齐闭合的 HTML 注释范围，
 * 结果按起始偏移升序返回（已去重）。
 */
export function collectHtmlComments(text: string): TemplateRange[] {
  const out: TemplateRange[] = []
  collectHWithinExpr(text, 0, text.length, out)
  // 去重（理论上线性扫描不会重复，但嵌套递归时保守处理）
  const seen = new Set<number>()
  const sorted = out.sort((a, b) => a.start - b.start)
  const deduped: TemplateRange[] = []
  for (const r of sorted) {
    if (seen.has(r.start)) continue
    seen.add(r.start)
    deduped.push(r)
  }
  return deduped
}