/**
 * Generates src/tailwindData.ts — a static list of Tailwind CSS default
 * utility class names (Tailwind v3 default theme, base utilities only; no
 * `hover:`/`md:` variants and no arbitrary values).
 *
 * The generator is data-driven: it mirrors the corePlugin → value mappings of
 * the Tailwind default config so the list can be regenerated / extended by
 * editing the tables below (run: `npm run generate:tailwind`).
 *
 * Output is a TypeScript module (not JSON) so the extension keeps the
 * existing tsconfig and avoids resolveJsonModule.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "..", "src", "tailwindData.ts");

// ---------------------------------------------------------------------------
// Tailwind v3 default theme data (subset needed to build utility class names)
// ---------------------------------------------------------------------------

/** Default spacing scale (theme.spacing). */
const SPACING = [
  "0", "px", "0.5", "1", "1.5", "2", "2.5", "3", "3.5", "4", "5", "6", "7",
  "8", "9", "10", "11", "12", "14", "16", "20", "24", "28", "32", "36", "40",
  "44", "48", "52", "56", "60", "64", "72", "80", "96",
];

/** Fractional values (w-1/2, col-span-1/3, ...). */
const FRACTIONS = [];
for (let d = 2; d <= 12; d++) {
  for (let n = 1; n < d; n++) FRACTIONS.push(`${n}/${d}`);
}

/** Named default palette colors (each with 50…950 shades). */
const COLOR_NAMES = [
  "slate", "gray", "zinc", "neutral", "stone",
  "red", "orange", "amber", "yellow", "lime",
  "green", "emerald", "teal", "cyan", "sky",
  "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
];
const COLOR_SHADES = ["50","100","200","300","400","500","600","700","800","900","950"];
const SPECIAL_COLORS = ["inherit", "current", "transparent", "black", "white"];

const OPACITY = ["0","5","10","15","20","25","30","35","40","45","50","55","60","65","70","75","80","85","90","95","100"];

const ROUNDED = ["none","sm","md","lg","xl","2xl","3xl","full"];
const BORDER_W = ["0","2","4","8"];
const FONT_SIZE = ["xs","sm","base","lg","xl","2xl","3xl","4xl","5xl","6xl","7xl","8xl","9xl"];
const FONT_WEIGHT = ["thin","extralight","light","normal","medium","semibold","bold","extrabold","black"];
const TRACKING = ["tighter","tight","normal","wide","wider","widest"];
const LEADING = ["none","tight","snug","normal","relaxed","loose","3","4","5","6","7","8","9","10"];
const SHADOW = ["sm","md","lg","xl","2xl","inner","none"];
const DROP_SHADOW = ["sm","md","lg","xl","2xl","none"];
const BLUR = ["none","sm","md","lg","xl","2xl","3xl"];
const MAX_W = ["none","xs","sm","md","lg","xl","2xl","3xl","4xl","5xl","6xl","7xl","full","min","max","fit","prose","screen-sm","screen-md","screen-lg","screen-xl","screen-2xl"];
const TRANSITION_DUR = ["75","100","150","200","300","500","700","1000"];
const EASING = ["linear","in","out","in-out"];
const ANIMATION = ["none","spin","ping","pulse","bounce"];
const MIX_BLEND = ["normal","multiply","screen","overlay","darken","lighten","color-dodge","color-burn","hard-light","soft-light","difference","exclusion","hue","saturation","color","luminosity","plus-lighter"];
const CURSORS = ["auto","default","pointer","wait","text","move","help","not-allowed","none","context-menu","progress","cell","crosshair","vertical-text","alias","copy","no-drop","grab","grabbing","all-scroll","col-resize","row-resize","n-resize","e-resize","s-resize","w-resize","ne-resize","nw-resize","se-resize","sw-resize","ew-resize","ns-resize","nesw-resize","nwse-resize","zoom-in","zoom-out"];

// ---------------------------------------------------------------------------

const cls = new Set();
const add = (...names) => { for (const n of names) cls.add(n); };
const addVal = (prefix, vals) => { for (const v of vals) cls.add(`${prefix}-${v}`); };
/** Non-zero spacing values, used to build negative classes (`-mt-4`). */
const negatableSpacing = () => SPACING.filter((s) => s !== "0");
const colors = () => {
  const out = [...SPECIAL_COLORS];
  for (const n of COLOR_NAMES) for (const s of COLOR_SHADES) out.push(`${n}-${s}`);
  return out;
};

// --- Layout ---------------------------------------------------------------
add("container");
addVal("aspect", ["auto", "square", "video"]);
add("box-border", "box-content", "box-decoration-clone", "box-decoration-slice");
add("block","inline-block","inline","flex","inline-flex","table","inline-table","table-caption","table-cell","table-column","table-column-group","table-footer-group","table-header-group","table-row-group","table-row","flow-root","grid","inline-grid","contents","list-item","hidden");
add("float-right","float-left","float-none");
add("clear-left","clear-right","clear-both","clear-none");
add("isolate","isolation-auto");
addVal("object", ["contain","cover","fill","none","scale-down"]);
addVal("object", ["bottom","center","left","left-bottom","left-top","right","right-bottom","right-top","top"]);
addVal("overflow", ["auto","hidden","clip","visible","scroll"]);
addVal("overflow-x", ["auto","hidden","clip","visible","scroll"]);
addVal("overflow-y", ["auto","hidden","clip","visible","scroll"]);
addVal("overscroll", ["auto","contain","none"]);
addVal("overscroll-x", ["auto","contain","none"]);
addVal("overscroll-y", ["auto","contain","none"]);
add("static","fixed","absolute","relative","sticky");
add("visible","invisible","collapse");

const INSET_VALS = [...SPACING, ...FRACTIONS, "auto", "full"];
for (const axis of ["inset","inset-x","inset-y","top","right","bottom","left"]) {
  addVal(axis, INSET_VALS);
}
for (const axis of ["inset","inset-x","inset-y","top","right","bottom","left"]) {
  addVal(`-${axis}`, [...negatableSpacing(), ...FRACTIONS, "full"]);
}

// --- Flexbox & Grid -------------------------------------------------------
add("flex-1","flex-auto","flex-initial","flex-none");
add("flex-row","flex-row-reverse","flex-col","flex-col-reverse");
add("flex-wrap","flex-wrap-reverse","flex-nowrap");
add("grow","grow-0","shrink","shrink-0");
add("order-first","order-last","order-none");
addVal("order", ["1","2","3","4","5","6","7","8","9","10","11","12"]);
add("grid-cols-none","grid-cols-subgrid");
addVal("grid-cols", ["1","2","3","4","5","6","7","8","9","10","11","12"]);
add("col-auto","col-span-full");
addVal("col-span", ["1","2","3","4","5","6","7","8","9","10","11","12"]);
addVal("col-start", ["1","2","3","4","5","6","7","8","9","10","11","12","13","auto"]);
addVal("col-end", ["1","2","3","4","5","6","7","8","9","10","11","12","13","auto"]);
add("grid-rows-none","grid-rows-subgrid");
addVal("grid-rows", ["1","2","3","4","5","6"]);
add("row-auto","row-span-full");
addVal("row-span", ["1","2","3","4","5","6"]);
addVal("row-start", ["1","2","3","4","5","6","7","auto"]);
addVal("row-end", ["1","2","3","4","5","6","7","auto"]);
add("grid-flow-row","grid-flow-col","grid-flow-dense","grid-flow-row-dense","grid-flow-col-dense");
addVal("auto-cols", ["auto","min","max","fr"]);
addVal("auto-rows", ["auto","min","max","fr"]);
addVal("gap", SPACING);
addVal("gap-x", SPACING);
addVal("gap-y", SPACING);
addVal("justify", ["normal","start","end","center","between","around","evenly","stretch"]);
addVal("justify-items", ["start","end","center","stretch"]);
addVal("justify-self", ["auto","start","end","center","stretch"]);
addVal("content", ["normal","center","start","end","between","around","evenly","baseline","stretch"]);
addVal("items", ["start","end","center","baseline","stretch"]);
addVal("self", ["auto","start","end","center","stretch","baseline"]);
addVal("place-content", ["center","start","end","between","around","evenly","baseline","stretch"]);
addVal("place-items", ["start","end","center","baseline","stretch"]);
addVal("place-self", ["auto","start","end","center","baseline","stretch"]);

// --- Spacing --------------------------------------------------------------
for (const axis of ["p","px","py","pt","pr","pb","pl"]) addVal(axis, SPACING);
for (const axis of ["m","mx","my","mt","mr","mb","ml"]) {
  addVal(axis, [...SPACING, "auto"]);
  addVal(`-${axis}`, negatableSpacing());
}
for (const axis of ["space-x","space-y"]) {
  addVal(axis, SPACING);
  addVal(`-${axis}`, negatableSpacing());
}
add("space-x-reverse","space-y-reverse");
for (const axis of ["divide-x","divide-y"]) {
  add(axis);
  addVal(axis, BORDER_W);
}

// --- Sizing ---------------------------------------------------------------
addVal("w", [...SPACING, ...FRACTIONS, "auto","full","screen","min","max","fit"]);
addVal("min-w", ["0","full","min","max","fit"]);
addVal("max-w", MAX_W);
addVal("h", [...SPACING, ...FRACTIONS, "auto","full","screen","min","max","fit"]);
addVal("min-h", ["0","full","screen","min","max","fit"]);
addVal("max-h", [...SPACING, "none","full","screen","min","max","fit"]);
addVal("size", [...SPACING, "auto","full","min","max","fit"]);
addVal("basis", [...SPACING, ...FRACTIONS, "auto","full"]);

// --- Typography -----------------------------------------------------------
addVal("font", ["sans","serif","mono"]);
addVal("text", FONT_SIZE);
add("antialiased","subpixel-antialiased");
add("italic","not-italic");
addVal("font", FONT_WEIGHT);
add("normal-nums","ordinal","slashed-zero","lining-nums","oldstyle-nums","proportional-nums","tabular-nums","diagonal-fractions","stacked-fractions");
addVal("tracking", TRACKING);
addVal("leading", LEADING);
add("list-none","list-disc","list-decimal","list-inside","list-outside");
addVal("text", ["left","center","right","justify","start","end"]);
add("underline","overline","line-through","no-underline");
add("decoration-solid","decoration-double","decoration-dotted","decoration-dashed","decoration-wavy");
addVal("decoration", ["auto","from-font","0","1","2","4","8"]);
addVal("underline-offset", ["auto","0","1","2","4","8"]);
add("uppercase","lowercase","capitalize","normal-case");
add("truncate","text-ellipsis","text-clip");
add("text-wrap","text-nowrap","text-balance","text-pretty");
addVal("indent", SPACING);
add("align-baseline","align-top","align-middle","align-bottom","align-text-top","align-text-bottom","align-sub","align-super");
add("whitespace-normal","whitespace-nowrap","whitespace-pre","whitespace-pre-line","whitespace-pre-wrap","whitespace-break-spaces");
add("break-normal","break-words","break-all","break-keep");
add("hyphens-none","hyphens-manual","hyphens-auto");
add("content-none");

// --- Colors (shared across color-capable plugins) -------------------------
const COLORS = colors();
addVal("text", COLORS);
addVal("bg", COLORS);
addVal("border", COLORS);
addVal("divide", COLORS);
addVal("ring", COLORS);
addVal("ring-offset", COLORS);
addVal("accent", COLORS);
addVal("caret", COLORS);
addVal("fill", COLORS);
addVal("stroke", COLORS);
addVal("outline", COLORS);
addVal("decoration", COLORS);
addVal("shadow", COLORS);
addVal("placeholder", COLORS);
addVal("from", COLORS);
addVal("via", COLORS);
addVal("to", COLORS);

// --- Backgrounds ----------------------------------------------------------
add("bg-fixed","bg-local","bg-scroll");
add("bg-clip-border","bg-clip-padding","bg-clip-content","bg-clip-text");
add("bg-none","bg-gradient-to-t","bg-gradient-to-tr","bg-gradient-to-r","bg-gradient-to-br","bg-gradient-to-b","bg-gradient-to-bl","bg-gradient-to-l","bg-gradient-to-tl");
add("bg-origin-border","bg-origin-padding","bg-origin-content");
add("bg-bottom","bg-center","bg-left","bg-left-bottom","bg-left-top","bg-right","bg-right-bottom","bg-right-top","bg-top");
add("bg-repeat","bg-no-repeat","bg-repeat-x","bg-repeat-y","bg-repeat-round","bg-repeat-space");
add("bg-auto","bg-cover","bg-contain");

// --- Borders --------------------------------------------------------------
for (const base of ["rounded","rounded-t","rounded-r","rounded-b","rounded-l","rounded-tr","rounded-tl","rounded-br","rounded-bl"]) {
  addVal(base, ROUNDED);
  add(base);
}
addVal("border", BORDER_W);
add("border","border-x","border-y","border-t","border-r","border-b","border-l");
addVal("border-x", BORDER_W);
addVal("border-y", BORDER_W);
addVal("border-t", BORDER_W);
addVal("border-r", BORDER_W);
addVal("border-b", BORDER_W);
addVal("border-l", BORDER_W);
add("border-solid","border-dashed","border-dotted","border-double","border-hidden","border-none");
add("divide-solid","divide-dashed","divide-dotted","divide-double","divide-none");
addVal("outline", ["0","1","2","4","8"]);
add("outline-none","outline","outline-dashed","outline-dotted","outline-double");
addVal("outline-offset", ["0","1","2","4","8"]);
add("ring","ring-inset");
addVal("ring", ["0","1","2","4","8"]);
addVal("ring-offset", ["0","1","2","4","8"]);

// --- Effects --------------------------------------------------------------
addVal("shadow", SHADOW);
addVal("opacity", OPACITY);
addVal("mix-blend", MIX_BLEND);
addVal("bg-blend", MIX_BLEND);

// --- Filters --------------------------------------------------------------
addVal("blur", BLUR);
addVal("brightness", ["0","50","75","90","95","100","105","110","125","150","200"]);
addVal("contrast", ["0","50","75","100","125","150","200"]);
addVal("drop-shadow", DROP_SHADOW);
add("grayscale","grayscale-0");
addVal("hue-rotate", ["0","15","30","60","90","180"]);
add("invert","invert-0");
addVal("saturate", ["0","50","100","150","200"]);
add("sepia","sepia-0");

// --- Tables ---------------------------------------------------------------
add("border-collapse","border-separate");
addVal("border-spacing", SPACING);
addVal("border-spacing-x", SPACING);
addVal("border-spacing-y", SPACING);
add("table-auto","table-fixed");
add("caption-top","caption-bottom");

// --- Transitions & Animation ---------------------------------------------
add("transition-none","transition-all","transition","transition-colors","transition-opacity","transition-shadow","transition-transform");
add("duration");
addVal("duration", TRANSITION_DUR);
addVal("ease", EASING);
addVal("delay", TRANSITION_DUR);
addVal("animate", ANIMATION);

// --- Transforms -----------------------------------------------------------
add("transform","transform-cpu","transform-gpu","transform-none");
addVal("scale", ["0","50","75","90","95","100","105","110","125","150"]);
addVal("scale-x", ["0","50","75","90","95","100","105","110","125","150"]);
addVal("scale-y", ["0","50","75","90","95","100","105","110","125","150"]);
addVal("rotate", ["0","1","2","3","6","12","45","90","180"]);
for (const axis of ["translate-x","translate-y"]) {
  addVal(axis, [...SPACING, ...FRACTIONS, "full"]);
  addVal(`-${axis}`, [...negatableSpacing(), ...FRACTIONS, "full"]);
}
addVal("skew-x", ["0","1","2","3","6","12"]);
addVal("skew-y", ["0","1","2","3","6","12"]);
addVal("origin", ["center","top","top-right","right","bottom-right","bottom","bottom-left","left","top-left"]);

// --- Interactivity --------------------------------------------------------
addVal("cursor", CURSORS);
add("pointer-events-none","pointer-events-auto");
add("resize-none","resize-y","resize-x","resize");
add("scroll-auto","scroll-smooth");
for (const axis of ["scroll-m","scroll-mx","scroll-my","scroll-mt","scroll-mr","scroll-mb","scroll-ml"]) {
  addVal(axis, SPACING);
  addVal(`-${axis}`, negatableSpacing());
}
for (const axis of ["scroll-p","scroll-px","scroll-py","scroll-pt","scroll-pr","scroll-pb","scroll-pl"]) {
  addVal(axis, SPACING);
}
add("snap-start","snap-end","snap-center","snap-align-none");
add("snap-normal","snap-always");
add("snap-none","snap-x","snap-y","snap-both","snap-mandatory","snap-proximity");
add("touch-auto","touch-none","touch-pan-x","touch-pan-left","touch-pan-right","touch-pan-y","touch-pan-up","touch-pan-down","touch-pinch-zoom","touch-manipulation");
add("select-none","select-text","select-all","select-auto");
add("will-change-auto","will-change-scroll","will-change-contents","will-change-transform");
addVal("z", ["0","10","20","30","40","50"]);
add("z-auto");
add("appearance-none","appearance-auto");
addVal("columns", ["1","2","3","4","5","6","7","8","9","10","11","12","auto","3xs","2xs","xs","sm","md","lg","xl","2xl","3xl","4xl","5xl","6xl","7xl"]);
add("break-after-auto","break-after-avoid","break-after-all","break-after-avoid-page","break-after-page","break-after-left","break-after-right","break-after-column");
add("break-before-auto","break-before-avoid","break-before-all","break-before-avoid-page","break-before-page","break-before-left","break-before-right","break-before-column");
add("break-inside-auto","break-inside-avoid","break-inside-avoid-page","break-inside-avoid-column");

// --- SVG ------------------------------------------------------------------
addVal("stroke", ["0","1","2"]);

// ---------------------------------------------------------------------------

const sorted = [...cls].sort();
const body = sorted
  .map((c) => `  ${JSON.stringify(c)},`)
  .join("\n");

const out =
  "// Auto-generated by scripts/generate-tailwind-data.mjs — DO NOT EDIT.\n" +
  "// Regenerate with: npm run generate:tailwind\n" +
  "export const TAILWIND_CLASSES: readonly string[] = [\n" +
  body +
  "\n];\n";

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, out, "utf8");
console.log(`Wrote ${sorted.length} classes -> ${OUT}`);
