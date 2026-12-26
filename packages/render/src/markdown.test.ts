import { expect, test } from "bun:test";

import { renderPostMarkdown } from "./index";

test("renders Markdown code blocks and inline code as escaped code", () => {
  const html = renderPostMarkdown("网页投稿：`<img src=x onerror=alert(1)>`\n\n```html\n<script>alert(1)</script>\n```");

  expect(html).toContain("<code>&lt;img src=x onerror=alert(1)&gt;</code>");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<img src=x");
  expect(html).not.toContain("<script>alert(1)</script>");
});

test("underline extension parses nested inline tokens instead of emitting raw HTML", () => {
  const html = renderPostMarkdown("++`<img src=x onerror=alert(1)>`++");

  expect(html).toContain("<u><code>&lt;img src=x onerror=alert(1)&gt;</code></u>");
  expect(html).not.toContain("<img src=x");
});

test("underline extension escapes plain HTML inside underline", () => {
  const html = renderPostMarkdown("++<img src=x onerror=alert(1)>++");

  expect(html).not.toContain("<img src=x");
});

test("card renderer escapes Markdown image alt text", () => {
  for (const input of ["![`\" onerror=\"alert(1)`](x)", "++![`\" onerror=\"alert(1)`](x)++"]) {
    const html = renderPostMarkdown(input);

    expect(html).not.toContain("<img");
    expect(html).not.toContain("onerror=\"");
  }
});
