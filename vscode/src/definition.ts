import * as vscode from "vscode";
import { getConfig } from "./config";
import {
  findTemplateRanges,
  tokenizeTags,
} from "./htmlParser";
import { componentIndex } from "./componentIndex";
import { escapeRegExp } from "./utils";

/** Extract the identifier currently under a document offset. */
function wordAt(
  text: string,
  offset: number
): { word: string; start: number; end: number } | undefined {
  const re = /[A-Za-z_$][\w$]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (offset >= m.index && offset <= m.index + m[0].length) {
      return { word: m[0], start: m.index, end: m.index + m[0].length };
    }
  }
  return undefined;
}

/** Locate a class member (this.xxx) definition inside the current document. */
function findMember(
  doc: vscode.TextDocument,
  ident: string
): vscode.Location[] | undefined {
  const text = doc.getText();
  const lines = text.split(/\r?\n/);
  const i = escapeRegExp(ident);

  // #private fields
  const privRe = new RegExp("#" + i + "\\b");
  const priv = privRe.exec(text);
  if (priv) {
    return [new vscode.Location(doc.uri, doc.positionAt(priv.index))];
  }

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const decl = new RegExp(
      "(?:^|[\\s;])(?:readonly\\s+|public\\s+|private\\s+|protected\\s+|declare\\s+|static\\s+)*(?:get\\s+|set\\s+)?#?" +
        i +
        "\\s*!?\\s*[=(:]"
    );
    if (decl.test(line)) {
      const idx = line.search(new RegExp("#?" + i + "\\b"));
      if (idx >= 0) {
        return [
          new vscode.Location(
            doc.uri,
            new vscode.Position(li, Math.max(0, idx))
          ),
        ];
      }
    }
  }
  return undefined;
}

/** Search workspace style files for a `.className` selector. */
async function findCssClass(
  className: string
): Promise<vscode.Location[] | undefined> {
  const uris = await vscode.workspace.findFiles(
    "**/*.{scss,css,less}",
    "**/node_modules/**",
    2000
  );
  const out: vscode.Location[] = [];
  const re = new RegExp("\\." + escapeRegExp(className) + "\\b", "g");
  for (const u of uris) {
    try {
      const data = await vscode.workspace.fs.readFile(u);
      const text = Buffer.from(data).toString("utf8");
      const starts = [0];
      for (let k = 0; k < text.length; k++)
        if (text[k] === "\n") starts.push(k + 1);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (starts[mid] <= m.index) lo = mid;
          else hi = mid - 1;
        }
        out.push(
          new vscode.Location(
            u,
            new vscode.Position(lo, m.index + 1 - starts[lo])
          )
        );
        if (out.length >= 20) return out;
      }
    } catch {
      /* ignore */
    }
  }
  return out.length ? out : undefined;
}

/**
 * Ctrl+click navigation inside `h\`\`` templates:
 *   - l-xx / PascalCase component tags -> the @tag class declaration
 *   - this.xxx interpolations          -> the member declaration
 *   - css classes (class= / classes(...)) -> the .class selector in style files
 * Falls back to VS Code's workspace symbol search when nothing else matches.
 */
export function getDefinitionProvider(): vscode.DefinitionProvider {
  return {
    async provideDefinition(
      doc: vscode.TextDocument,
      position: vscode.Position
    ): Promise<vscode.Definition | undefined> {
      const cfg = getConfig();
      if (!cfg.navigation.enabled) return undefined;
      const text = doc.getText();
      const offset = doc.offsetAt(position);

      const range = findTemplateRanges(text).find(
        (r) => offset >= r.start && offset <= r.end + 1
      );
      if (!range) return undefined;

      const tags = tokenizeTags(text, range);

      // 1. Component tag name.
      for (const tag of tags) {
        if (offset >= tag.nameStart && offset <= tag.nameEnd) {
          if (/^l-/.test(tag.name) || /^[A-Z]/.test(tag.name)) {
            const byTag = componentIndex.getByTag(tag.name);
            if (byTag && byTag.length) {
              return byTag.map((c) => new vscode.Location(c.uri, c.classDef));
            }
            const byClass = componentIndex.getByClass(tag.name);
            if (byClass && byClass.length) {
              return byClass.map((c) => new vscode.Location(c.uri, c.classDef));
            }
          }
          return undefined;
        }
      }

      // 2. Member reference inside ${ this.xxx }.
      const word = wordAt(text, offset);
      if (word) {
        const inExpr = text.slice(range.start, offset);
        if (/\$\{\s*this\s*\.\s*$/.test(inExpr)) {
          const member = findMember(doc, word.word);
          if (member) return member;
        }

        // 3. CSS class under cursor.
        const lineText = doc.lineAt(position.line).text;
        const nearClass =
          lineText.includes("class=") ||
          lineText.includes("classes(") ||
          /\./.test(word.word) ||
          lineText.includes("styles(");
        if (nearClass) {
          const css = await findCssClass(word.word);
          if (css) return css;
        }
      }

      // 4. Fallback: workspace symbol search.
      if (word) {
        const symbols = await vscode.commands.executeCommand<
          vscode.SymbolInformation[]
        >("vscode.executeWorkspaceSymbolProvider", word.word);
        if (symbols && symbols.length) {
          return symbols.map(
            (s) => new vscode.Location(s.location.uri, s.location.range.start)
          );
        }
      }

      return undefined;
    },
  };
}

