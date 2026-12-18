#!/usr/bin/env python3
"""Generate benchmark charts for README (docs/assets/bench-*.svg).

Numbers are a real READ-phase measurement from `bun scripts/loadtest.ts`
(see docs/runbook.md); re-run the load test and update the constants below
to refresh the charts. Charts are plain SVG: no external services, no fonts
required, readable on GitHub light and dark themes.
"""

from pathlib import Path
from xml.sax.saxutils import escape

OUT = Path(__file__).resolve().parent.parent / "docs" / "assets"

BG = "#070b11"
PANEL_BORDER = "#16222e"
TITLE = "#e2f4ff"
MUTED = "#5b7285"
FAINT = "#3f5a6b"
GRID = "#101a24"
CYAN = "#22d3ee"
VIOLET = "#a78bfa"


def text(x, y, s, size=12, color=MUTED, weight="normal", anchor="start", spacing=None, family=None):
    family = family or "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace"
    extra = f' letter-spacing="{spacing}"' if spacing else ""
    return (
        f'<text x="{x}" y="{y}" text-anchor="{anchor}" font-family="{family}" '
        f'font-size="{size}" font-weight="{weight}" fill="{color}"{extra}>{escape(s)}</text>'
    )


def frame(w, h, title, subtitle, footer):
    """Shared chart chrome: panel, header, footer and corner ticks."""
    return "\n".join([
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="%d" height="%d" role="img" aria-label="%s">' % (w, h, w, h, escape(title)),
        "<defs>",
        '<linearGradient id="bar" x1="0" y1="0" x2="1" y2="0">',
        f'<stop offset="0" stop-color="{CYAN}"/><stop offset="1" stop-color="{VIOLET}"/>',
        "</linearGradient>",
        '<linearGradient id="rule" x1="0" y1="0" x2="1" y2="0">',
        f'<stop offset="0" stop-color="{CYAN}" stop-opacity="0"/><stop offset="0.5" stop-color="{CYAN}" stop-opacity="0.8"/><stop offset="1" stop-color="{VIOLET}" stop-opacity="0"/>',
        "</linearGradient>",
        "</defs>",
        f'<rect width="{w}" height="{h}" fill="{BG}"/>',
        f'<rect x="0.5" y="0.5" width="{w-1}" height="{h-1}" fill="none" stroke="{PANEL_BORDER}"/>',
        f'<line x1="16" y1="74" x2="{w-16}" y2="74" stroke="url(#rule)" stroke-width="1.5"/>',
        text(28, 40, title, 15, TITLE, "700", spacing=2),
        text(28, 60, subtitle, 11, MUTED, spacing=0.5),
        text(w - 28, 40, "nullchan", 11, FAINT, anchor="end", spacing=2),
        f'<line x1="28" y1="{h-40}" x2="{w-28}" y2="{h-40}" stroke="{GRID}"/>',
        text(28, h - 18, footer, 10.5, FAINT),
        '<g stroke="#22d3ee" stroke-opacity="0.25" stroke-width="1.2">',
        '<path d="M10 20V10h10"/><path d="M%d 20V10h-10"/>' % (w - 10),
        '<path d="M10 %dV%dh10"/><path d="M%d %dV%dh-10"/>' % (h - 10, h - 10, w - 10, h - 10, h - 10),
        "</g>",
    ])


def hbars(rows, x0, x1, top, row_h, vmax, ticks, unit, label_w=190, value_w=70):
    """Horizontal bars with a light grid, endpoints ordered top → bottom."""
    parts = []
    # vertical grid + axis labels
    for t in ticks:
        x = x0 + (t / vmax) * (x1 - x0)
        parts.append(f'<line x1="{x:.1f}" y1="{top - row_h + 8}" x2="{x:.1f}" y2="{top + row_h * len(rows) - 12}" stroke="{GRID}"/>')
        parts.append(text(x, top + row_h * len(rows) + 14, f"{t:g}", 9.5, FAINT, anchor="middle"))
    for i, (label, value, color) in enumerate(rows):
        y = top + i * row_h
        bw = max(2.0, (value / vmax) * (x1 - x0))
        parts.append(text(x0 - 14, y + 12, label, 11, "#9fb6c6", anchor="end"))
        parts.append(
            f'<rect x="{x0}" y="{y}" width="{bw:.1f}" height="18" rx="3" fill="{color}" fill-opacity="0.9"/>'
        )
        parts.append(text(x1 + 12, y + 12, f"{value:g} {unit}", 11, "#cfeaf7"))
    return "\n".join(parts)


# ---------------------------------------------------------------- percentiles
# READ phase, 2026-12-17: 66,679 requests in 10 s at concurrency 16.
LATENCY = {
    "requests": 66679,
    "rps": 6666.6,
    "rows": [("p50", 1.9, CYAN), ("p95", 4.5, "#38bdf8"), ("p99", 6.8, "#818cf8"), ("max", 31.2, VIOLET)],
}

p = LATENCY
svg = frame(
    880, 396,
    "READ PATH — LATENCY PERCENTILES",
    f"{p['requests']:,} requests · 10 s · concurrency 16 · {p['rps']:,.0f} req/s · 0 errors · 0 × 5xx",
    "dev laptop · single Bun process + SQLite WAL · indicative baseline, not a capacity promise",
)
svg += "\n" + hbars(
    [(label, value, color) for label, value, color in p["rows"]],
    x0=170, x1=720, top=130, row_h=44, vmax=32, ticks=[0, 8, 16, 24, 32], unit="ms",
)
svg += "\n</svg>\n"
(OUT / "bench-latency.svg").write_text(svg, encoding="utf-8")

# ------------------------------------------------------------------- endpoints
# Average latency per route in the same READ run (loadtest per-label output).
ENDPOINTS = {
    "rows": [
        ("board /b (no slash)", 4.4, CYAN),
        ("api /bootstrap", 2.5, VIOLET),
        ("api /random", 2.5, VIOLET),
        ("home SSR", 2.3, CYAN),
        ("/ask SSR", 2.3, CYAN),
        ("api /boards", 2.3, VIOLET),
        ("board SSR", 2.1, CYAN),
        ("api /stats", 2.1, VIOLET),
        ("/healthz", 2.0, "#64748b"),
        ("/agents/docs", 2.0, "#64748b"),
        ("api /search (FTS5)", 1.9, VIOLET),
    ],
}

svg = frame(
    880, 526,
    "READ PATH — AVERAGE LATENCY PER ROUTE",
    "same run · bars: HTTP API (violet) · SSR pages (cyan) · health & static docs (gray)",
    "0 errors and 0 × 5xx across every route · sort order: slowest first",
)
svg += "\n" + hbars(
    ENDPOINTS["rows"],
    x0=230, x1=720, top=130, row_h=28, vmax=5, ticks=[0, 1, 2, 3, 4, 5], unit="ms",
)
svg += "\n</svg>\n"
(OUT / "bench-endpoints.svg").write_text(svg, encoding="utf-8")

print("wrote:", OUT / "bench-latency.svg", OUT / "bench-endpoints.svg")
