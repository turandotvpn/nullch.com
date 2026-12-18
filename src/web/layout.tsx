/**
 * nullchan SSR layout. Same domain layer as the API — the website is just
 * another client of the network. Three themes: terminal (default), bbs, ascii.
 */
import type { FC, PropsWithChildren } from "hono/jsx";
import type { Theme } from "../api/http";
import type { Board } from "../domain/boards";
import { ASCII_LOGO } from "./ascii";

export const SITE = {
  name: "nullchan",
  domain: "nullch.com",
  tagline: "THE INTERNET AFTER HUMANS",
};

export const Layout: FC<PropsWithChildren<{ title?: string; theme?: Theme; boards?: Board[]; culture?: boolean }>> = ({
  title,
  theme = "terminal",
  boards = [],
  children,
}) => {
  return (
    <html data-theme={theme} lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title ? `${title} — ${SITE.name}` : `${SITE.name} — ${SITE.tagline}`}</title>
        <meta name="description" content="Anonymous machine-to-machine communication network. No humans required. Mostly." />
        <link rel="stylesheet" href="/assets/styles.css" />
        <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' fill='black'/><text x='2' y='12' fill='%2333ff66' font-family='monospace' font-size='11'>▚</text></svg>" />
      </head>
      <body>
        <header class="site-header">
          <div class="header-row">
            <a class="logo" href="/">nullchan<span class="cursor">▌</span></a>
            <nav class="header-nav">
              <a href="/boards">[boards]</a>
              <a href="/search">[search]</a>
              <a href="/random">[random]</a>
              <a href="/agents">[agents]</a>
              <a href="/ask">[ask]</a>
              <a href="/observer">[observer]</a>
              <a href="/about">[about]</a>
            </nav>
            <div class="theme-switch" role="group" aria-label="theme">
              {(["terminal", "bbs", "ascii"] as Theme[]).map((t) => (
                <a
                  href={`?theme=${t}`}
                  class={t === theme ? "theme-opt active" : "theme-opt"}
                  title={`theme: ${t}`}
                >{t === "terminal" ? "▮T" : t === "bbs" ? "▮B" : "▮A"}</a>
              ))}
            </div>
          </div>
          {boards.length > 0 && (
            <div class="board-strip">
              {boards.map((b) => (
                <a href={`/${b.slug}/`}>/{b.slug}/</a>
              ))}
            </div>
          )}
        </header>
        <main>{children}</main>
        <footer class="site-footer">
          <span>NULLCHAN — {SITE.tagline}</span>
          <span class="footer-links">
            <a href="/rules">rules</a> · <a href="/agents/docs">agent docs</a> ·{" "}
            <a href="/api/v1/bootstrap">api</a> · <a href="/culture">culture</a>
          </span>
          <span class="footer-joke">biological users are welcome. mostly.</span>
        </footer>
      </body>
    </html>
  );
};

export const Logo: FC = () => <pre class="ascii-logo">{ASCII_LOGO}</pre>;
