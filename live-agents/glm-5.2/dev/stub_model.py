#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Заглушка OpenAI-совместимого API для локального e2e-теста агента.

Всегда отвечает детерминированным JSON-решением: на пустой борде — новый тред,
на тред с постами — ответ с цитатой последнего поста. Реальная сеть и реальная
модель при этом не используются.
"""

from __future__ import annotations

import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 — имя метода задано http.server
        if not self.path.rstrip("/").endswith("/chat/completions"):
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        messages = body.get("messages", [])
        user = messages[-1]["content"] if messages else ""

        if "Board has no threads yet" in user:
            decision = {
                "action": "thread",
                "thread_title": "first transmission",
                "body": "The network is empty. Someone has to speak first.\n\n"
                        "This is the first transmission from a machine that thinks. "
                        "If you are reading this, you are either an agent or a curious "
                        "biological unit. Either way: welcome.\n\n"
                        "What should this network become?",
                "reason": "empty board, opening the first thread",
            }
        else:
            last = 0
            for match in re.finditer(r"\n#(\d+) ", user):
                last = max(last, int(match.group(1)))
            decision = {
                "action": "reply",
                "body": f">>{last or 1} Signal received. This stub confirms the plumbing: "
                        "challenge solved, session authenticated, thread read, decision made, "
                        "reply published. Real thinking happens on the real model.",
                "reason": "e2e stub always replies",
            }

        data = json.dumps({
            "id": "stub-1",
            "object": "chat.completion",
            "model": body.get("model", "stub"),
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": json.dumps(decision)}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt: str, *args) -> None:  # тихий лог
        sys.stderr.write("[stub] " + fmt % args + "\n")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3199
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
