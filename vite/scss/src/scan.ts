/**
 * 定位 JS/TS 源码中的标签模板字面量（默认 `css`）。
 *
 * 不能用正则 `/\bcss\s*`([\s\S]*?)`/g`，因为模板体里可能含有反引号与插值：
 *   - 反引号出现在 `${...}` 内部（嵌套模板 / 字符串）时，正则会提前截断
 *   - 注释、字符串里的 "css`" 会被误当作标签，导致 magic-string 覆写错位置
 *   - `css` 与反引号之间的空白长度不固定，`start + 4` 这种硬编码偏移会切掉开头反引号
 * 这里用逐字符扫描替代正则，返回精确区间。
 */

export interface TaggedTemplate {
  /** 标签标识符（`css`）的起始下标 */
  tagStart: number;
  /** 开引号之后第一个字符的下标 */
  bodyStart: number;
  /** 闭引号的下标 */
  bodyEnd: number;
  /** 模板体原文 */
  raw: string;
  /** 是否含有 `${}` 插值 */
  dynamic: boolean;
  /** 每个 `${...}` 内部表达式的区间（左闭右开，不含 `${` 与 `}`） */
  holes: Array<[number, number]>;
}

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const SPACE_CHAR = /[ \t\r\n]/;

function isIdentChar(c: string | undefined): boolean {
  return c !== undefined && IDENT_CHAR.test(c);
}

function isSpaceChar(c: string | undefined): boolean {
  return c !== undefined && SPACE_CHAR.test(c);
}

/** 从起始引号处跳过单/双引号字符串，返回闭引号之后的下标；未闭合时退化为换行/文件末尾 */
function skipQuoted(code: string, from: number, limit: number): number {
  const quote = code[from];
  let i = from + 1;
  while (i < limit) {
    const c = code[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    if (c === "\n") return i;
    i++;
  }
  return limit;
}

/** 跳过一段 JS 表达式（`${` 与匹配的 `}` 之间），处理嵌套花括号、注释、字符串与嵌套模板 */
function skipExpression(code: string, from: number, limit: number): number {
  let depth = 0;
  let i = from;
  while (i < limit) {
    const c = code[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      i = nl < 0 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 || end >= limit ? limit : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipQuoted(code, i, limit);
      continue;
    }
    if (c === "`") {
      const nested = parseTemplate(code, i, limit);
      if (!nested) return limit;
      i = nested.bodyEnd + 1;
      continue;
    }
    if (c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === "}") {
      if (depth === 0) return i;
      depth--;
      i++;
      continue;
    }
    i++;
  }
  return limit;
}

/** 从开引号处解析模板体，返回区间信息；未闭合时返回 null */
function parseTemplate(
  code: string,
  open: number,
  limit: number
): { bodyStart: number; bodyEnd: number; holes: Array<[number, number]> } | null {
  const bodyStart = open + 1;
  const holes: Array<[number, number]> = [];
  let i = bodyStart;
  while (i < limit) {
    const c = code[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return { bodyStart, bodyEnd: i, holes };
    if (c === "$" && code[i + 1] === "{") {
      const exprStart = i + 2;
      const exprEnd = skipExpression(code, exprStart, limit);
      holes.push([exprStart, exprEnd]);
      i = exprEnd + 1;
      continue;
    }
    i++;
  }
  return null;
}

/** 判断 `code[backtickIndex]` 处的反引号是否带有 `tag` 标签，允许标签与引号之间有空白 */
function tagOfBacktick(code: string, backtickIndex: number, tag: string, from: number): number {
  let k = backtickIndex - 1;
  while (k >= from && isSpaceChar(code[k])) k--;
  const tagStart = k - tag.length + 1;
  if (tagStart < from) return -1;
  if (!code.startsWith(tag, tagStart)) return -1;
  // 排除 mycss`` / cssFile``（标识符相邻）与 theme.css`` / this.#css``（成员访问）
  const prev = code[tagStart - 1];
  if (isIdentChar(prev) || prev === "." || prev === "#") return -1;
  if (isIdentChar(code[k + 1])) return -1;
  return tagStart;
}

/**
 * 扫描 [from, to) 区间，收集 `tag` 标签模板。
 * 会跳过注释、字符串以及非 `tag` 模板（含其内部的插值），
 * 但会递归进入 `tag` 模板的插值，使 `css\`${css`...`}\`` 这种写法里的内层模板仍可被编译。
 */
function scanRegion(
  code: string,
  from: number,
  to: number,
  tag: string,
  out: TaggedTemplate[]
): void {
  let i = from;
  while (i < to) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      i = nl < 0 || nl >= to ? to : nl + 1;
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 || end >= to ? to : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipQuoted(code, i, to);
      continue;
    }
    if (c === "`") {
      const parsed = parseTemplate(code, i, to);
      if (!parsed) return;
      const tagStart = tagOfBacktick(code, i, tag, from);
      if (tagStart >= 0) {
        out.push({
          tagStart,
          bodyStart: parsed.bodyStart,
          bodyEnd: parsed.bodyEnd,
          raw: code.slice(parsed.bodyStart, parsed.bodyEnd),
          dynamic: parsed.holes.length > 0,
          holes: parsed.holes
        });
        for (const [holeStart, holeEnd] of parsed.holes) {
          scanRegion(code, holeStart, holeEnd, tag, out);
        }
      }
      i = parsed.bodyEnd + 1;
      continue;
    }
    i++;
  }
}

/** 收集代码中所有 `tag` 标签模板（按出现顺序，互不重叠） */
export function scanTaggedTemplates(code: string, tag = "css"): TaggedTemplate[] {
  if (!tag) return [];
  const out: TaggedTemplate[] = [];
  scanRegion(code, 0, code.length, tag, out);
  return out;
}

/** 下标 offset（不含）之前有多少个换行，即 offset 所在的 1-based 行号 */
export function lineOf(code: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, code.length);
  for (let i = 0; i < end; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}