import { marked, type Tokens } from "marked";
import DOMPurify from "dompurify";

// Custom marked extension: ++underline++
const underlineExtension = {
  extensions: [
    {
      name: "underline",
      level: "inline" as const,
      start(src: string) {
        return src.indexOf("++");
      },
      tokenizer(this: { lexer: { inlineTokens(src: string): Tokens.Generic[] } }, src: string): Tokens.Generic | undefined {
        const match = src.match(/^\+\+(.+?)\+\+/);
        if (!match) return;
        const text = match[1]?.trim() ?? "";
        return {
          type: "underline",
          raw: match[0],
          text,
          tokens: this.lexer.inlineTokens(text),
        };
      },
      renderer(this: { parser: { parseInline(tokens: Tokens.Generic[]): string } }, token: Tokens.Generic) {
        const tokens = Array.isArray(token.tokens) ? (token.tokens as Tokens.Generic[]) : [];
        return `<u>${this.parser.parseInline(tokens)}</u>`;
      },
    },
  ],
};

marked.use(underlineExtension);

/** Override renderer to strip images only; code blocks and inline code render as normal Markdown. */
const safeRenderer = new marked.Renderer();
safeRenderer.image = (token: Tokens.Image): string => {
  // Strip image, keep alt text only
  return token.text || "";
};

// DOMPurify 配置：只允许基本的文本格式化标签，禁止 script、事件处理器等
export function renderMarkdown(text: string): string {
  const raw = marked.parse(text, {
    gfm: true,
    breaks: true,
    renderer: safeRenderer,
  }) as string;

  return DOMPurify.sanitize(raw, {
    ALLOWED_TAGS: [
      "p", "br", "strong", "em", "u", "s", "del", "ins",
      "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6",
      "pre", "code", "hr", "span", "div",
    ],
    ALLOWED_ATTR: [],
    ALLOW_DATA_ATTR: false,
  });
}
