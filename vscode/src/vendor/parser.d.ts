// Types for the vendored `vite/sfc/src/parser.ts` build.
//
// Points at the *emitted* declaration (`out/vendor/parser.d.ts`) rather than
// back at the TypeScript source: the source lives outside this project's
// `rootDir`, so `tsc -p ./` rejects it with TS6059 the moment a `.d.ts` here
// forwards to it. `npm run vendor` generates both the JS and the declaration
// in one pass, and `compile` always runs `vendor` first.
export * from "../../out/vendor/parser";
