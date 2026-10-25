import * as vscode from "vscode";
import { forwardHover } from "./embedded";

/**
 * Hover for `.ce` files.
 *
 * Why this exists: the extension used to register four providers — folding,
 * formatting, completion, definition — and no hover. Hovering `@state` in a
 * `.ce` file therefore showed nothing, while the identical code in a `.ts`
 * file showed the full signature: the built-in TypeScript extension answers
 * for `typescript` documents only, and a `.ce` document is `compelem-ce`, so
 * nobody answered.
 *
 * The work is done by `forwardHover` — the same embedded-language bridge the
 * other four use. There is no local, regex-based hover on purpose: a guessed
 * tooltip is worse than none.
 */
export function getHoverProvider(): vscode.HoverProvider {
  return {
    provideHover(doc, position) {
      return forwardHover(doc, position);
    },
  };
}
