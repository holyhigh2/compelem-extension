import assert from "node:assert/strict"
import test from "node:test"

import { lineOf, scanTaggedTemplates } from "../dist/scan.js"

const scan = (code) => scanTaggedTemplates(code).map((t) => ({
  raw: t.raw,
  dynamic: t.dynamic,
  holes: t.holes.length,
  rebuilt: code.slice(t.tagStart, t.bodyEnd + 1)
}))

test("静态模板：定位准确", () => {
  assert.deepEqual(scan("css`.a{color:red}`"), [
    { raw: ".a{color:red}", dynamic: false, holes: 0, rebuilt: "css`.a{color:red}`" }
  ])
})

test("标签与反引号之间允许空白，且不吞掉开引号", () => {
  const tpls = scanTaggedTemplates("css  `.a{}`")
  assert.equal(tpls.length, 1)
  assert.equal(tpls[0].raw, ".a{}")
})

test("动态模板：标记 dynamic，不产生 holes 误判", () => {
  assert.deepEqual(scan("css`${this.getRowStyle()}`"), [
    { raw: "${this.getRowStyle()}", dynamic: true, holes: 1, rebuilt: "css`${this.getRowStyle()}`" }
  ])
})

test("插值内的嵌套反引号不会提前截断模板", () => {
  const code = "css`${fn(`a${b}c`)} .d{}`"
  const tpls = scanTaggedTemplates(code)
  assert.equal(tpls.length, 1)
  assert.equal(tpls[0].raw, "${fn(`a${b}c`)} .d{}")
})

test("插值内的注释与花括号不影响配对", () => {
  const tpls = scanTaggedTemplates("css`${a /* } */ + {x:1}} .d{}`")
  assert.equal(tpls.length, 1)
  assert.equal(tpls[0].raw, "${a /* } */ + {x:1}} .d{}")
})

test("多层静态模板", () => {
  const code = "static get css(){ return css`$c:red; .a{color:$c}` }\ncss`.b{}`"
  assert.deepEqual(scan(code).map((t) => t.raw), ["$c:red; .a{color:$c}", ".b{}"])
})

test("注释与字符串里的 css` 不是标签", () => {
  assert.equal(scan("// css`.a{}`\n/* css`.b{}` */\nconst s = \"css`.c{}`\"").length, 0)
})

test("标识符前缀不同的不匹配：mycss / .css / cssFile", () => {
  assert.equal(scan("mycss`.a{}`").length, 0)
  assert.equal(scan("theme.css`.a{}`").length, 0)
  assert.equal(scan("cssFile`.a{}`").length, 0)
})

test("非 css 模板整体跳过，内部同名的 css 文本不误报", () => {
  assert.equal(scan("other`.a{ css\\`.b{}` }`").length, 0)
})

test("转义反引号不当作闭引号", () => {
  const tpls = scanTaggedTemplates("css`.a::after{content:\"\\`\"}`")
  assert.equal(tpls.length, 1)
  assert.equal(tpls[0].raw, ".a::after{content:\"\\`\"}")
})

test("动态模板插值里的内层静态 css 模板仍被收集（逃生通道）", () => {
  const code = "css`${css`.a{ .b{} }`}`"
  const tpls = scanTaggedTemplates(code)
  assert.equal(tpls.length, 2)
  assert.equal(tpls[0].dynamic, true)
  assert.equal(tpls[1].dynamic, false)
  assert.equal(tpls[1].raw, ".a{ .b{} }")
})

test("未闭合模板安全退出，不抛错", () => {
  assert.equal(scan("css`.a{").length, 0)
})

test("区间互不重叠，可安全交给 magic-string 覆写", () => {
  const code = "css`.a{}` css`${x}` css`.b{}`"
  const tpls = scanTaggedTemplates(code)
  for (let i = 1; i < tpls.length; i++) {
    assert.ok(tpls[i].tagStart > tpls[i - 1].bodyEnd)
  }
})

test("自定义标签名", () => {
  assert.equal(scan("scss`.a{}`").length, 0)
  assert.equal(scanTaggedTemplates("scss`.a{}`", "scss").length, 1)
})

test("lineOf", () => {
  assert.equal(lineOf("a\nbb\nccc", 0), 1)
  assert.equal(lineOf("a\nbb\nccc", 2), 2)
  assert.equal(lineOf("a\nbb\nccc", 5), 3)
})