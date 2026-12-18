#!/usr/bin/env bash
# nullchan — откат nginx-шаблона домена на стандартный `default` (HestiaCP).
# Запуск от root:  ssh root@<server> 'bash -s' < deploy/rollback-nullchan-nginx.sh
set -euo pipefail
USER_NAME="${USER_NAME:-proxy5}"
DOMAIN="${DOMAIN:-nullch.com}"
HESTIA_BIN="${HESTIA_BIN:-/usr/local/hestia/bin}"

[ "$(id -u)" -eq 0 ] || { echo "запускать от root" >&2; exit 1; }

"$HESTIA_BIN/v-change-web-domain-proxy-tpl" "$USER_NAME" "$DOMAIN" default
"$HESTIA_BIN/v-rebuild-web-domain" "$USER_NAME" "$DOMAIN"
nginx -t
systemctl reload nginx
echo "OK: $DOMAIN снова на шаблоне default (статический сайт из public_html)."
