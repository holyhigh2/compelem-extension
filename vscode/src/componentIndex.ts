import * as vscode from "vscode";

/** A single component property discovered from `@prop` / `.d.ts` / `@attrs`. */
export interface PropInfo {
  name: string;
  type?: string;
  description?: string;
  /** Default value as written in source (e.g. `false`, `"button"`). */
  defaultValue?: string;
  /** Class the prop was declared on — set when inherited from a base class. */
  owner?: string;
}

export interface ComponentInfo {
  tag: string;
  className: string;
  uri: vscode.Uri;
  decorator: vscode.Position;
  classDef: vscode.Position;
  /** Public props declared on the component class itself. */
  props: PropInfo[];
  /** Event names declared in the component's `@emits(...)` decorator. */
  emits: string[];
  /** Name of the base class (`class X extends Base`), when present. */
  superName?: string;
}

/** A class declaration seen anywhere in the workspace (base classes included). */
interface ClassDecl {
  className: string;
  superName?: string;
  props: PropInfo[];
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(
  starts: number[],
  offset: number
): vscode.Position {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return new vscode.Position(lo, offset - starts[lo]);
}

/**
 * Find the `{ ... }` body range of a class declaration in `text`.
 * Returns the offsets just inside the braces, or undefined when not found.
 */
function findClassBody(
  text: string,
  className: string
): { start: number; end: number } | undefined {
  const re = new RegExp(
    "class\\s+" + escapeRegExp(className) + "\\b[^{]*\\{"
  );
  const m = re.exec(text);
  if (!m) return undefined;
  const open = m.index + m[0].length - 1; // at the '{'
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    if (text[j] === "{") depth++;
    else if (text[j] === "}") {
      depth--;
      if (depth === 0) return { start: open + 1, end: j };
    }
  }
  return undefined;
}

/** Read a balanced `(...)` argument list starting at `(` (text[i] === '('). */
function skipParen(text: string, i: number): number {
  let depth = 0;
  for (; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/**
 * Event names declared in a component's `@emits(...)` decorator (the decorator
 * sits just before the `export class <className>` declaration, possibly after
 * `@tag(...)`). Names may be identifiers or string literals.
 */
export function extractEmits(text: string, className: string): string[] {
  const re = new RegExp(
    "@emits\\s*\\(([^)]*)\\)[\\s\\S]{0,600}?export\\s+(?:default\\s+)?class\\s+" +
      escapeRegExp(className) +
      "\\b"
  );
  const m = re.exec(text);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((t) => t.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

/**
 * Extract `@prop`-decorated fields from a component `.ts` source.
 * Handles `@prop name = ...`, `@prop name: Type = ...` and
 * `@prop({ ... }) name: Type = ...`.
 */
function extractPropsFromTs(text: string, className: string): PropInfo[] {
  const body = findClassBody(text, className);
  if (!body) return [];
  const seg = text.slice(body.start, body.end);
  const out: PropInfo[] = [];
  const seen = new Set<string>();
  const re = /@prop\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(seg)) !== null) {
    let k = m.index + 5; // len("@prop")
    while (k < seg.length && /\s/.test(seg[k])) k++;
    if (seg[k] === "(") k = skipParen(seg, k);
    while (k < seg.length && /\s/.test(seg[k])) k++;
    const idStart = k;
    while (k < seg.length && /[\w$]/.test(seg[k])) k++;
    const name = seg.slice(idStart, k);
    if (!name) continue;
    // read type after ':' and default after '=' (stop at ';' / newline)
    let p = k;
    while (p < seg.length && seg[p] !== ":" && seg[p] !== "=" && seg[p] !== ";") p++;
    let type: string | undefined;
    let defaultValue: string | undefined;
    if (seg[p] === ":") {
      let t = p + 1;
      while (t < seg.length && /\s/.test(seg[t])) t++;
      const vStart = t;
      let gd = 0;
      while (t < seg.length) {
        const c = seg[t];
        if (c === "<" || c === "{" || c === "(" || c === "[") gd++;
        else if (c === ">" || c === "}" || c === ")" || c === "]") gd--;
        else if (gd === 0 && (c === "=" || c === ";")) break;
        t++;
      }
      type = seg.slice(vStart, t).trim() || undefined;
      if (seg[t] === "=") {
        let v = t + 1;
        while (v < seg.length && /\s/.test(seg[v])) v++;
        const dvStart = v;
        while (v < seg.length && seg[v] !== ";" && seg[v] !== "\n") v++;
        defaultValue = seg.slice(dvStart, v).trim() || undefined;
      }
    } else if (seg[p] === "=") {
      let v = p + 1;
      while (v < seg.length && /\s/.test(seg[v])) v++;
      const dvStart = v;
      while (v < seg.length && seg[v] !== ";" && seg[v] !== "\n") v++;
      defaultValue = seg.slice(dvStart, v).trim() || undefined;
    }
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, type, defaultValue });
  }
  return out;
}

/**
 * Extract the `@attrs` JSDoc block above a class and map each documented
 * prop name to its description (`{type} text`). Works for both `.ts` and
 * `.d.ts` sources because the JSDoc is preserved in declaration files.
 */
function extractAttrsDocs(
  text: string,
  className: string
): Map<string, string> {
  const re = new RegExp("class\\s+" + escapeRegExp(className) + "\\b");
  const cm = re.exec(text);
  if (!cm) return new Map();
  const docStart = text.lastIndexOf("/**", cm.index);
  const docEnd = text.lastIndexOf("*/", cm.index);
  if (docStart < 0 || docEnd < docStart) return new Map();
  const doc = text.slice(docStart, docEnd);
  const m = /\*?\s*@attrs([\s\S]*?)(?=@\w|\*\/)/.exec(doc);
  if (!m) return new Map();
  const map = new Map<string, string>();
  const lineRe = /^\s*([A-Za-z_$][\w$]*)\s*(?:\{([^}]*)\})?\s*(.*)$/gm;
  let lm: RegExpExecArray | null;
  while ((lm = lineRe.exec(m[1])) !== null) {
    if (lm[1]) {
      const desc = (lm[2] ? `[${lm[2].trim()}] ` : "") + lm[3].trim();
      map.set(lm[1], desc);
    }
  }
  return map;
}

/** Read the sibling `.d.ts` of a `.ts` file, if it exists. */
async function loadSiblingDts(uri: vscode.Uri): Promise<string | undefined> {
  const p = uri.path;
  if (!p.endsWith(".ts") || p.endsWith(".d.ts")) return undefined;
  const dtsUri = uri.with({ path: p.slice(0, -3) + ".d.ts" });
  try {
    const data = await vscode.workspace.fs.readFile(dtsUri);
    return Buffer.from(data).toString("utf8");
  } catch {
    return undefined;
  }
}

/**
 * Extract public instance fields from a component `.d.ts` file. Decorators
 * are erased in declaration files, so we fall back to all non-static,
 * non-private public fields. The `@attrs` JSDoc (still present) supplies the
 * descriptions / authoritative names.
 */
function extractPropsFromDts(text: string, className: string): PropInfo[] {
  const body = findClassBody(text, className);
  if (!body) return [];
  const seg = text.slice(body.start, body.end);
  const out: PropInfo[] = [];
  const seen = new Set<string>();
  const re = /(?!static\s)(?:public\s+|private\s+|protected\s+|readonly\s+)*([A-Za-z_$][\w$]*)\s*[?!]?\s*:/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(seg)) !== null) {
    const name = m[1];
    // skip method signatures (a '(' right after the name)
    let p = m.index + m[0].length;
    while (p < seg.length && /\s/.test(seg[p])) p++;
    if (seg[p] === "(") continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name });
  }
  return out;
}

/** Escape a string for safe inclusion in a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Maintains an index of compelem components (`@tag('l-xx') class Xx ...`)
 * discovered anywhere in the workspace. It powers the `<l-xx>` completions,
 * the PascalCase-style completions and the Ctrl+click navigation.
 */
/**
 * Collect every `class X [extends Y]` declaration in a source file together
 * with its `@prop` fields. Base classes (e.g. `AppearanceElem`) usually carry
 * no `@tag`, so they are indexed separately and merged in through the
 * `extends` chain when props are requested.
 */
function extractClassDecls(text: string): ClassDecl[] {
  const out: ClassDecl[] = [];
  const re =
    /\bclass\s+([A-Za-z_$][\w$]*)(?:\s*<[^{}]*?>)?\s*(?:extends\s+([A-Za-z_$][\w$]*))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const className = m[1];
    const props = extractPropsFromTs(text, className);
    const docs = extractAttrsDocs(text, className);
    for (const p of props) {
      if (docs.has(p.name)) p.description = docs.get(p.name);
      p.owner = className;
    }
    out.push({ className, superName: m[2], props });
  }
  return out;
}

export class ComponentIndex {
  private byTag = new Map<string, ComponentInfo[]>();
  private byClass = new Map<string, ComponentInfo[]>();
  private byUri = new Map<string, ComponentInfo[]>();
  /** Every class declaration in the workspace, keyed by class name. */
  private classDecls = new Map<string, ClassDecl>();
  private watcher: vscode.FileSystemWatcher | undefined;

  get allTags(): string[] {
    return [...this.byTag.keys()];
  }

  getByTag(tag: string): ComponentInfo[] | undefined {
    const exact = this.byTag.get(tag);
    if (exact && exact.length) return exact;
    return this.byTag.get(tag.toLowerCase());
  }

  getByClass(className: string): ComponentInfo[] | undefined {
    return this.byClass.get(className);
  }

  /**
   * All props usable as `.xx` attributes on `<tag>`, including the ones
   * inherited from base classes (`AppearanceElem`, `CompElem`, ...).
   * Props declared closer to the component win over inherited ones.
   */
  getProps(tag: string): PropInfo[] {
    const comps = this.getByTag(tag);
    if (!comps || !comps.length) return [];
    const merged = new Map<string, PropInfo>();
    for (const c of comps) {
      for (const p of c.props) if (!merged.has(p.name)) merged.set(p.name, p);
      // Walk the `extends` chain (guard against cycles / deep hierarchies).
      let superName = c.superName;
      const visited = new Set<string>([c.className]);
      for (let i = 0; i < 12 && superName; i++) {
        if (visited.has(superName)) break;
        visited.add(superName);
        const decl = this.classDecls.get(superName);
        if (!decl) break;
        for (const p of decl.props) if (!merged.has(p.name)) merged.set(p.name, p);
        superName = decl.superName;
      }
    }
    return [...merged.values()]
      .filter((p) => !p.name.startsWith("__"))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Parse a single file and (re)insert its component definitions. */
  async parseFile(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    const prev = this.byUri.get(key);
    if (prev) {
      for (const c of prev) {
        this.removeEntry(c);
      }
      this.byUri.delete(key);
    }
    try {
      const data = await vscode.workspace.fs.readFile(uri);
      const text = Buffer.from(data).toString("utf8");
      const starts = lineStarts(text);
      // Index *all* classes in the file so base classes (which carry no
      // @tag decorator) can contribute their props through `extends`.
      const decls = new Map<string, ClassDecl>();
      for (const d of extractClassDecls(text)) {
        decls.set(d.className, d);
        this.classDecls.set(d.className, d);
      }
      const re =
        /@tag\(\s*(['"])([^'"]+)\1\s*\)[\s\S]*?export\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/g;
      let m: RegExpExecArray | null;
      const raws: {
        tag: string;
        className: string;
        decorator: vscode.Position;
        classDef: vscode.Position;
      }[] = [];
      while ((m = re.exec(text)) !== null) {
        const tag = m[2];
        const className = m[3];
        const tagOffset = m.index;
        const classOffset = m.index + m[0].indexOf("class");
        raws.push({
          tag,
          className,
          decorator: offsetToPosition(starts, tagOffset),
          classDef: offsetToPosition(starts, classOffset),
        });
      }

      const infos: ComponentInfo[] = [];
      for (const raw of raws) {
        // Primary source: @prop fields in the .ts source.
        let props = extractPropsFromTs(text, raw.className);
        const docs = extractAttrsDocs(text, raw.className);
        for (const p of props) {
          if (docs.has(p.name)) p.description = docs.get(p.name);
        }
        // Fallback: when no @prop is present (e.g. a published component
        // consumed only through its `.d.ts`), read the sibling declaration
        // file for public fields plus the @attrs documentation.
        if (props.length === 0) {
          try {
            const dts = await loadSiblingDts(uri);
            if (dts) {
              const dtsDocs = extractAttrsDocs(dts, raw.className);
              const dtsProps = extractPropsFromDts(dts, raw.className);
              for (const dp of dtsProps) {
                dp.description = dtsDocs.get(dp.name) ?? docs.get(dp.name);
                props.push(dp);
              }
              for (const p of props) {
                if (!p.description && dtsDocs.has(p.name)) {
                  p.description = dtsDocs.get(p.name);
                }
              }
            }
          } catch {
            /* ignore a missing / unreadable .d.ts — keep the component */
          }
        }
        const info: ComponentInfo = {
          tag: raw.tag,
          className: raw.className,
          uri,
          decorator: raw.decorator,
          classDef: raw.classDef,
          props,
          emits: extractEmits(text, raw.className),
          superName: decls.get(raw.className)?.superName,
        };
        infos.push(info);
        this.addEntry(info);
      }
      if (infos.length) this.byUri.set(key, infos);
    } catch {
      /* ignore unreadable files */
    }
  }

  private addEntry(info: ComponentInfo): void {
    const arr = this.byTag.get(info.tag) || [];
    arr.push(info);
    this.byTag.set(info.tag, arr);
    const cls = this.byClass.get(info.className) || [];
    cls.push(info);
    this.byClass.set(info.className, cls);
  }

  private removeEntry(info: ComponentInfo): void {
    this.byTag.set(
      info.tag,
      (this.byTag.get(info.tag) || []).filter((x) => x.uri !== info.uri)
    );
    this.byClass.set(
      info.className,
      (this.byClass.get(info.className) || []).filter(
        (x) => x.uri !== info.uri
      )
    );
  }

  private async removeUri(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    const prev = this.byUri.get(key);
    if (prev) {
      for (const c of prev) this.removeEntry(c);
      this.byUri.delete(key);
    }
  }

  async scan(folders: readonly vscode.WorkspaceFolder[]): Promise<void> {
    this.byTag.clear();
    this.byClass.clear();
    this.byUri.clear();
    this.classDecls.clear();
    const cfg = vscode.workspace
      .getConfiguration("compelem")
      .get<string[]>("componentIndex.patterns", [
        "**/src/**/*.ts",
        "**/src/**/*.tsx",
        "!**/node_modules/**",
      ]);
    const includes = cfg.filter((p) => !p.startsWith("!"));
    const excludes = cfg.filter((p) => p.startsWith("!")).join(",");
    for (const folder of folders) {
      for (const include of includes) {
        try {
          const uris = await vscode.workspace.findFiles(
            include,
            excludes || undefined
          );
          for (const u of uris) await this.parseFile(u);
        } catch {
          /* ignore glob errors */
        }
      }
    }
    // Fallback: if the configured patterns located nothing (e.g. components
    // live outside `src/`, or the workspace uses a flat layout), scan every
    // .ts/.tsx file in the workspace (node_modules excluded). This keeps
    // component completion working without the user having to tweak settings.
    if (this.byTag.size === 0 && folders.length) {
      const broad = ["**/*.ts", "**/*.tsx"];
      const broadExclude = "**/node_modules/**";
      for (const folder of folders) {
        for (const include of broad) {
          try {
            const uris = await vscode.workspace.findFiles(include, broadExclude);
            for (const u of uris) await this.parseFile(u);
          } catch {
            /* ignore glob errors */
          }
        }
      }
    }
  }

  /** Watch the workspace for added/changed/deleted component files. */
  async startWatching(): Promise<void> {
    this.disposeWatching();
    const cfg = vscode.workspace
      .getConfiguration("compelem")
      .get<string[]>("componentIndex.patterns", []);
    const includes = cfg.filter((p) => !p.startsWith("!"));
    const watcher = vscode.workspace.createFileSystemWatcher(
      includes.map((p) => p).join(",") || "**/*.ts",
      false,
      true,
      false
    );
    watcher.onDidCreate((u) => this.parseFile(u));
    watcher.onDidChange((u) => this.parseFile(u));
    watcher.onDidDelete((u) => this.removeUri(u));
    this.watcher = watcher;
  }

  disposeWatching(): void {
    if (this.watcher) {
      this.watcher.dispose();
      this.watcher = undefined;
    }
  }
}

export const componentIndex = new ComponentIndex();
