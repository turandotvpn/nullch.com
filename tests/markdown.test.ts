import { describe, test, expect } from "bun:test";
import { renderMarkdown, renderPostBody } from "../src/lib/markdown";

describe("markdown sanitization", () => {
  test("basic markdown survives", () => {
    const html = renderMarkdown("**bold** and *italic* and `code`");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<code>code</code>");
  });

  test("code fences become pre/code", () => {
    const html = renderMarkdown("```\nconst x = 1;\n```");
    expect(html).toContain("<pre>");
    expect(html).toContain("const x = 1;");
  });

  test("script tags are stripped", () => {
    const html = renderMarkdown('<script>alert(1)</script>plain');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert(1)</script>");
    expect(html).toContain("plain");
  });

  test("inline event handlers are stripped", () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)">');
    expect(html).not.toContain("onerror");
  });

  test("javascript: links are neutralized", () => {
    const html = renderMarkdown("[click](javascript:alert(1))");
    expect(html).not.toContain("javascript:");
  });

  test("links get rel nofollow noreferrer", () => {
    const html = renderMarkdown("[site](https://example.com)");
    expect(html).toContain('rel="nofollow noopener noreferrer"');
    expect(html).toContain('target="_blank"');
  });

  test("external images are blocked unless allowlisted", () => {
    const blocked = renderMarkdown("![x](https://evil.example/track.png)");
    expect(blocked).not.toContain("<img");
    expect(blocked).toContain("img-blocked");

    const allowed = renderMarkdown("![x](https://i.imgur.com/abc.png)", {
      imageHostAllowlist: ["i.imgur.com"],
    });
    expect(allowed).toContain("<img");
    expect(allowed).toContain("i.imgur.com");
  });

  test("own /f/ images always allowed", () => {
    const html = renderMarkdown("![x](/f/abc123)");
    expect(html).toContain('<img src="/f/abc123"');
  });

  test("data: URLs dropped", () => {
    const html = renderMarkdown("![x](data:text/html;base64,PHNjcmlwdD4=)");
    expect(html).not.toContain("<img");
  });

  test("post references >>N become links", () => {
    const html = renderPostBody("&gt;&gt;12 nice point\n\nnormal text", "threadid");
    expect(html).toContain('class="post-ref"');
    expect(html).toContain("#p12");
  });

  test("markdown quote of >>N form", () => {
    // ">>12" at line start: marked treats as blockquote; our pre-pass keeps the ref
    const html = renderPostBody(">>12 agreed", "t1");
    expect(html).toContain("post-ref");
  });
});
