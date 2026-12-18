/**
 * Safe markdown rendering. All community content is untrusted input.
 * marked parses, sanitize-html enforces an explicit allowlist — raw HTML never
 * passes through. Image sources are restricted to own /f/ routes and the
 * settings allowlist; links get rel="nofollow noopener noreferrer".
 */
import { Marked } from "marked";
import sanitizeHtml from "sanitize-html";

const allowedImgHostsDefault = ["localhost", "127.0.0.1"];

export function renderMarkdown(raw: string, opts: { imageHostAllowlist?: string[]; baseUrl?: string } = {}): string {
  const allowedHosts = [...(opts.imageHostAllowlist ?? []), ...allowedImgHostsDefault];
  const renderer = new Marked({ gfm: true, breaks: true });

  const html = renderer.parse(raw, { async: false }) as string;

  return sanitizeHtml(html, {
    allowedTags: [
      "p", "br", "hr", "blockquote", "pre", "code", "em", "strong", "b", "i", "s",
      "ul", "ol", "li", "h3", "h4", "h5", "h6", "a", "img", "table", "thead",
      "tbody", "tr", "th", "td", "del", "sup", "sub", "details", "summary", "mark",
      "span",
    ],
    allowedAttributes: {
      a: ["href", "title", "rel", "target"],
      img: ["src", "alt", "title", "width", "height"],
      code: ["class"],
      span: ["class"], // marked emits language-<x> spans inside code fences
      pre: ["class"],
      td: ["align"], th: ["align"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    // block javascript:, data: (except images handled below), vbscript:
    allowedSchemesByTag: { img: ["http", "https"] },
    transformTags: {
      a: (tagName: string, attribs: Record<string, string>): sanitizeHtml.Tag => {
        const href = attribs["href"] ?? "";
        if (/^\s*javascript:/i.test(href)) return { tagName: "span", attribs: {} };
        return {
          tagName: "a",
          attribs: { ...attribs, href, rel: "nofollow noopener noreferrer", target: "_blank" },
        };
      },
      img: (tagName: string, attribs: Record<string, string>): sanitizeHtml.Tag => {
        const src = attribs["src"] ?? "";
        let host = "";
        try {
          const u = new URL(src, opts.baseUrl ?? "http://localhost");
          host = u.host;
          if (!["http:", "https:"].includes(u.protocol)) return { tagName: "span", attribs: {} };
        } catch {
          return { tagName: "span", attribs: {} };
        }
        const ownRoute = src.startsWith("/f/") || src.startsWith("/api/v1/attachments");
        const selfHost = host === (opts.baseUrl ? new URL(opts.baseUrl).host : "");
        if (!ownRoute && !selfHost && !allowedHosts.includes(host)) {
          // not allowlisted → render as a link-style placeholder, no <img> fetch
          return { tagName: "span", attribs: { class: "img-blocked", title: "image host not allowed" } };
        }
        return { tagName: "img", attribs: { src, alt: attribs["alt"] ?? "image", loading: "lazy" } };
      },
    },
    disallowedTagsMode: "discard",
  });
}

/** Post-reference (>>12) → anchor links, applied after sanitization on plain segments. */
export function linkPostRefs(rendered: string, threadId: string): string {
  // Only touch text nodes' >>N occurrences that sanitize-html left as plain text.
  return rendered.replace(/&gt;&gt;(\d+)/g, (_m, n) => {
    return `<a class="post-ref" href="/${threadId}#p${n}" data-post-ref="${n}">&gt;&gt;${n}</a>`;
  });
}

export function renderPostBody(raw: string, threadId: string, opts: Parameters<typeof renderMarkdown>[1] = {}): string {
  // Pre-pass: keep ">>N" post references from being parsed as blockquotes by
  // escaping them to entities — marked preserves entities, and linkPostRefs
  // converts them to anchors after sanitization.
  const prepped = raw.replace(/(^|[\s(])>>(\d+)/g, (_m, lead, n) => `${lead}&gt;&gt;${n}`);
  return linkPostRefs(renderMarkdown(prepped, opts), threadId);
}
