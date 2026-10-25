import assert from "node:assert/strict"
import test from "node:test"

import { compelemScss } from "../dist/index.js"

const ID = "F:/fake/File.ts"

async function transform(code) {
  const warns = [];
  const ctx = {
    warn: (m) => warns.push(m),
    error: (m) => {
      throw new Error(m);
    }
  };
  const result = await compelemScss().transform.call(ctx, code, ID);
  return { code: result?.code ?? null, warns };
}

test("静态 SCSS 被编译为压缩 CSS", async () => {
  const { code, warns } = await transform(
    "static get css(){ return css`$c: #f00; .a{ color: $c; &:hover{ color: blue } }` }"
  );
  assert.deepEqual(warns, []);
  // sass compressed 会把 #f00 进一步压成 red
  assert.equal(code, "static get css(){ return css`.a{color:red}.a:hover{color:blue}` }");
});

test("动态模板原样透传且不告警", async () => {
  const source = "css`${this.getRowStyle()}`";
  const { code, warns } = await transform(source);
  assert.deepEqual(warns, []);
  assert.equal(code, null, "没有可编译内容时应返回 null，避免无谓的 transform");
});

test("选择器/值里含插值的模板同样不告警", async () => {
  for (const source of [
    "css`.a[data-x=\"${v}\"]{ color: red }`",
    "css`.a, .b{ ${cssText} }`",
    "css`${colLinkStyles}`"
  ]) {
    const { warns } = await transform(source);
    assert.deepEqual(warns, [], `应无告警: ${source}`);
  }
});

test("同文件内静态与动态模板并存：只编译静态部分", async () => {
  const { code, warns } = await transform("css`${x}` css`$c:red; .a{color:$c}`");
  assert.deepEqual(warns, []);
  assert.equal(code, "css`${x}` css`.a{color:red}`");
});

test("插值中的内层静态 css 模板仍会被编译（逃生通道）", async () => {
  const { code, warns } = await transform("css`${css`.a{ color: red }`}`");
  assert.deepEqual(warns, []);
  assert.equal(code, "css`${css`.a{color:red}`}`");
});

test("标签与反引号之间的空白不会破坏替换", async () => {
  const { code } = await transform("css  `.a{ color: red }`");
  assert.equal(code, "css  `.a{color:red}`");
});

test("成员访问 theme.css`` 不被误改", async () => {
  const source = "theme.css`.a{ color: red }`";
  const { code, warns } = await transform(source);
  assert.deepEqual(warns, []);
  assert.equal(code, null);
});

test("真实 SCSS 错误仍告警，且行列是源文件绝对位置", async () => {
  const source = ["css`", "  .a {", "    color: red;", "    &:hover {", "      color: $undefined;", "    }", "  }", "`"].join("\n");
  const { warns } = await transform(source);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /File\.ts:5:13: Undefined variable\./);
});

test("动态模板里的 SCSS 语法错误不算错误", async () => {
  const { warns } = await transform("css`.a{ ${x} &: {`");
  assert.deepEqual(warns, []);
});

test("排除 include / exclude 过滤", async () => {
  const warns = [];
  const ctx = { warn: (m) => warns.push(m), error: (m) => { throw new Error(m); } };
  const out = await compelemScss({ exclude: /skipme/ }).transform.call(ctx, "css`.a{ .b{} }`", "F:/skipme/x.ts");
  assert.equal(out, null);
  assert.deepEqual(warns, []);
});