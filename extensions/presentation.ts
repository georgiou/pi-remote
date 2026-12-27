/** Pi supplies these imports to extensions, not to the detached hub or browser. */
import { Marked, colorToHex, type Token, type Tokens } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Text or [kind, children/text, optional scalar]. Never forward raw token trees,
// HTML renderers, arbitrary attributes, image targets or the link definition map.
type Part = string | [string] | [string, Part[] | string, value?: string | number | boolean | null];
const parser = new Marked({ gfm: true });

/** Only finalized, already projected assistant and displayed custom content. */
export function markdown(content: string | unknown[]): Part[] | null {
  const text = typeof content === "string" ? content : content.map(item => {
    const block = item as { type: string; text?: string };
    return block.type === "image" ? "[image omitted]" : block.type === "text" ? block.text : "";
  }).join("");
  if (text.length > 65_536) return null;
  if (!text.trim()) return [];
  // GFM pads ragged rows to the header width *during* lexing. Bound the
  // possible expansion before the lexer allocates a rectangular table.
  if (text.includes("|")) {
    const lines = text.split(/\r\n?|\n/);
    if (lines.some(line => (line.split("|").length * lines.length) > 65_536)) return null;
  }

  let remaining = 4096, links = 65_536;
  function project(tokens: Token[], depth: number): Part[] {
    if (depth > 24) throw new Error("deep markdown");
    const parts: Part[] = [];
    for (const t of tokens) {
      if (--remaining < 0) throw new Error("large markdown");
      const children = () => project("tokens" in t ? t.tokens ?? [] : [], depth + 1);
      switch (t.type) {
        case "space": case "def": break;
        case "paragraph": parts.push(["p", children()]); break;
        case "heading": parts.push([`h${t.depth}`, children()]); break;
        case "blockquote": case "strong": case "em": case "del": parts.push([t.type, children()]); break;
        case "hr": case "br": parts.push([t.type]); break;
        case "code": parts.push(["pre", t.text, t.lang?.split(/\s/, 1)[0]?.slice(0, 40)]); break;
        case "codespan": parts.push(["code", t.text]); break;
        case "checkbox": parts.push(["check", "", t.checked === true]); break;
        case "list": parts.push(t.ordered ? ["ol", project(t.items, depth + 1), t.start] : ["ul", project(t.items, depth + 1)]); break;
        case "list_item": parts.push(["li", children()]); break;
        case "table": {
          const row = (cells: Tokens.TableCell[]): Part => {
            remaining -= cells.length + 1;
            if (remaining < 0) throw new Error("large table");
            return ["tr", cells.map(c => [c.header ? "th" : "td", project(c.tokens, depth + 1), c.align])];
          };
          parts.push(["table", [["thead", [row(t.header)]], ["tbody", t.rows.map(row)]]]);
          break;
        }
        case "image": parts.push("[image omitted]"); break;
        case "link":
          // Bound the expansion of repeated references to one long definition.
          if (/^(?:https?:\/\/|ftp:\/\/|\/(?!\/))[^\s\\\p{Cc}]*$/iu.test(t.href) && (links -= t.href.length) >= 0) {
            parts.push(["a", children(), t.href]);
          } else parts.push(...children());
          break;
        case "text":
          if (t.tokens) parts.push(...children());
          else parts.push(t.text);
          break;
        case "escape": parts.push(t.text); break;
        default: parts.push(t.raw); // including HTML, rendered strictly as text
      }
    }
    return parts;
  }
  try { return project(parser.lexer(text), 0); } catch { return null; }
}

/** No theme names, paths, ANSI strings, configuration or arbitrary CSS. */
export function palette(ctx: ExtensionContext) {
  try {
    const { appearance, colors } = ctx.ui.theme;
    if (appearance !== "dark" && appearance !== "light") return null;
    const result = {
      text: colorToHex(colors.text), dim: colorToHex(colors.muted), accent: colorToHex(colors.accent),
      ok: colorToHex(colors.success), err: colorToHex(colors.error), warn: colorToHex(colors.warning),
      tool: colorToHex(colors.toolTitle), link: colorToHex(colors.mdLink),
      selected: colorToHex(colors.selectedBg), bubble: colorToHex(colors.userMessageBg),
      user: colorToHex(colors.userMessageText),
    };
    if (Object.values(result).every(v => /^#[\da-f]{6}$/i.test(v))) return { appearance, ...result };
  } catch { /* No interactive theme in this mode. */ }
  return null;
}
