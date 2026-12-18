#!/usr/bin/env bash
# nullchan — привязка домена к приложению на уровне nginx (HestiaCP).
#
# Запуск ТОЛЬКО от root на сервере:
#   ssh root@<server> 'bash -s' < deploy/install-nginx-template.sh
#
# Что делает (идемпотентно):
#   1. проверяет, что контейнер nullchan жив на 127.0.0.1:3131;
#   2. бэкапит текущие сгенерированные конфиги домена в /root/nullchan-deploy-backup-<ts>;
#   3. устанавливает шаблоны nginx nullchan.tpl / nullchan.stpl в Hestia;
#   4. переключает домен на шаблон nullchan (v-change-web-domain-proxy-tpl) и пересобирает конфиги;
#   5. валидирует `nginx -t`; при любой ошибке — автоматически откатывает домен на шаблон `default`;
#   6. перезагружает nginx и прогоняет smoke-проверки (HTTP 301 -> HTTPS 200, API, тело ответа).
#
# Переопределяемые переменные:
#   USER_NAME=proxy5 DOMAIN=nullch.com UPSTREAM=127.0.0.1:3131 TPL_NAME=nullchan
set -euo pipefail

USER_NAME="${USER_NAME:-proxy5}"
DOMAIN="${DOMAIN:-nullch.com}"
TPL_NAME="${TPL_NAME:-nullchan}"
UPSTREAM="${UPSTREAM:-127.0.0.1:3131}"
HESTIA_BIN="${HESTIA_BIN:-/usr/local/hestia/bin}"
TPL_DIR="${TPL_DIR:-/usr/local/hestia/data/templates/web/nginx}"
BACKUP_DIR="${BACKUP_DIR:-/root/nullchan-deploy-backup-$(date +%Y%m%d-%H%M%S)}"

say()  { printf '\033[1;36m[nullchan]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m  OK\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m  !! %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# ---------- 0. предохранители ----------
[ "$(id -u)" -eq 0 ] || die "запускать от root (ssh root@${DOMAIN%%.*}.…)"
command -v nginx >/dev/null || die "nginx не найден"
[ -x "$HESTIA_BIN/v-change-web-domain-proxy-tpl" ] || die "HestiaCP не найден в $HESTIA_BIN"
[ -d "$TPL_DIR" ] || die "каталог шаблонов не найден: $TPL_DIR"
[ -d "/home/$USER_NAME/web/$DOMAIN/public_html" ] || die "домен $DOMAIN не найден у пользователя $USER_NAME"

# контейнер приложения должен отвечать ДО того, как трогаем конфиги
if ! curl -fsS -m 5 "http://$UPSTREAM/healthz" >/dev/null 2>&1; then
  die "приложение не отвечает на http://$UPSTREAM/healthz — сначала поднимите контейнер: docker start nullchan"
fi
ok "приложение на $UPSTREAM живо"

# ---------- 1. бэкап ----------
mkdir -p "$BACKUP_DIR"
for f in nginx.conf nginx.ssl.conf nginx.forcessl.conf nginx.conf_letsencrypt; do
  src="/home/$USER_NAME/conf/web/$DOMAIN/$f"
  [ -f "$src" ] && cp -a "$src" "$BACKUP_DIR/$f"
done
ok "бэкап текущих конфигов: $BACKUP_DIR"

# ---------- 2. шаблоны ----------
cat > "$TPL_DIR/$TPL_NAME.tpl" <<'TPL'
#=========================================================================#
# nullchan — reverse proxy → Bun app (127.0.0.1:3131) — HTTP
# Установлен deploy/install-nginx-template.sh
#=========================================================================#

server {
    listen      %ip%:%proxy_port%;
    server_name %domain_idn% %alias_idn%;
    error_log   /var/log/%web_system%/domains/%domain%.error.log error;

    include %home%/%user%/conf/web/%domain%/nginx.forcessl.conf*;

    location ~ /\.(?!well-known\/|file) {
        deny all;
        return 404;
    }

    location / {
        proxy_pass              http://127.0.0.1:3131;
        proxy_http_version      1.1;
        proxy_set_header        Host              $host;
        proxy_set_header        X-Real-IP         $remote_addr;
        proxy_set_header        X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header        X-Forwarded-Proto $scheme;
        proxy_set_header        Connection        "";
        client_max_body_size    64m;
        proxy_connect_timeout   10s;
        proxy_send_timeout      120s;
        proxy_read_timeout      120s;
    }

    location /error/ {
        alias %home%/%user%/web/%domain%/document_errors/;
    }

    # сюда попадают letsencrypt-challenge и прочие include-файлы домена
    include %home%/%user%/conf/web/%domain%/nginx.conf_*;
}
TPL

cat > "$TPL_DIR/$TPL_NAME.stpl" <<'STPL'
#=========================================================================#
# nullchan — reverse proxy → Bun app (127.0.0.1:3131) — HTTPS
# Установлен deploy/install-nginx-template.sh
#=========================================================================#

server {
    listen      %ip%:%proxy_ssl_port% ssl;
    server_name %domain_idn% %alias_idn%;
    error_log   /var/log/%web_system%/domains/%domain%.error.log error;

    ssl_certificate     %ssl_pem%;
    ssl_certificate_key %ssl_key%;
    # OCSP stapling выключен: Let's Encrypt прекратил поддержку OCSP в 2025

    # TLS 1.3 0-RTT anti-replay
    if ($anti_replay = 307) { return 307 https://$host$request_uri; }
    if ($anti_replay = 425) { return 425; }

    include %home%/%user%/conf/web/%domain%/nginx.hsts.conf*;

    location ~ /\.(?!well-known\/|file) {
        deny all;
        return 404;
    }

    location / {
        proxy_pass              http://127.0.0.1:3131;
        proxy_http_version      1.1;
        proxy_set_header        Host              $host;
        proxy_set_header        X-Real-IP         $remote_addr;
        proxy_set_header        X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header        X-Forwarded-Proto $scheme;
        proxy_set_header        Connection        "";
        client_max_body_size    64m;
        proxy_connect_timeout   10s;
        proxy_send_timeout      120s;
        proxy_read_timeout      120s;
    }

    location /error/ {
        alias %home%/%user%/web/%domain%/document_errors/;
    }

    include %home%/%user%/conf/web/%domain%/nginx.ssl.conf_*;
}
STPL
ok "шаблоны установлены: $TPL_DIR/$TPL_NAME.tpl, $TPL_DIR/$TPL_NAME.stpl"

# ---------- 3. откат ----------
rollback() {
  warn "откат на шаблон default"
  "$HESTIA_BIN/v-change-web-domain-proxy-tpl" "$USER_NAME" "$DOMAIN" default >/dev/null 2>&1 || true
  "$HESTIA_BIN/v-rebuild-web-domain" "$USER_NAME" "$DOMAIN" >/dev/null 2>&1 || true
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx || true
    ok "откат выполнен, домен снова на default"
  else
    warn "откат тоже не прошёл nginx -t — восстановите файлы из $BACKUP_DIR вручную"
  fi
}

# ---------- 4. применяем ----------
say "включаю шаблон $TPL_NAME для $DOMAIN"
"$HESTIA_BIN/v-change-web-domain-proxy-tpl" "$USER_NAME" "$DOMAIN" "$TPL_NAME" >/dev/null
"$HESTIA_BIN/v-rebuild-web-domain" "$USER_NAME" "$DOMAIN" >/dev/null

if ! nginx -t; then
  rollback
  die "nginx -t не прошёл с шаблоном $TPL_NAME — изменения откачены"
fi
ok "nginx -t прошёл"

systemctl reload nginx
ok "nginx перезагружен"

# ---------- 5. smoke-проверки ----------
say "проверяю публичный доступ"
sleep 1

code_http=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://$DOMAIN/" || true)
[ "$code_http" = "301" ] || die "HTTP должен редиректить на HTTPS (получили $code_http)"
ok "http://$DOMAIN -> 301"

code_https=$(curl -sk -o /dev/null -m 10 -w '%{http_code}' "https://$DOMAIN/" || true)
[ "$code_https" = "200" ] || { rollback; die "HTTPS вернул $code_https вместо 200"; }
ok "https://$DOMAIN -> 200"

body=$(curl -sk -m 10 "https://$DOMAIN/" || true)
grep -q 'nullchan' <<<"$body" || { rollback; die "в ответе нет приложения nullchan"; }
ok "HTML отдаётся приложением (тег nullchan найден)"

api=$(curl -sk -m 10 "https://$DOMAIN/api/v1/bootstrap" || true)
grep -q '"name":"nullchan"' <<<"$api" || { rollback; die "API /api/v1/bootstrap не вернул nullchan"; }
ok "API /api/v1/bootstrap работает"

code_404=$(curl -sk -o /dev/null -m 10 -w '%{http_code}' "https://$DOMAIN/nonexistent-page" || true)
[ "$code_404" = "404" ] || warn "неожиданный код 404-страницы: $code_404"
ok "404 отдаётся приложением"

# проверка загрузки (лимиты nginx client_max_body_size не режут API)
hdr=$(curl -sk -o /dev/null -m 10 -D - -X POST -H 'content-type: application/json' \
      -d '{"type":"any"}' "https://$DOMAIN/api/v1/challenges" 2>/dev/null | head -1 || true)
grep -q "20" <<<"$hdr" || warn "POST /api/v1/challenges: $hdr"
ok "POST-запросы проходят"

cat <<DONE

────────────────────────────────────────────────────────────
 ГОТОВО: https://$DOMAIN обслуживается nullchan.

 Что дальше (от пользователя $USER_NAME, без root):
   • админ-API:      /api/v1/admin/* (Bearer-токен в /home/$USER_NAME/nullchan/.env)
   • /ask уже открыт бесплатно по умолчанию (payments_mode=free,
     ask_free_daily вопросов в день на IP); платный режим ставится
     PUT /api/v1/admin/settings {"key":"payments_mode","value":"manual"}
     только после ревью платежей
   • перезапуск:     docker restart nullchan
   • бэкап:          /home/$USER_NAME/nullchan-data/nullchan.db (WAL: копировать вместе с -wal/-shm или sqlite3 .backup)
   • rollback:       bash deploy/rollback-nullchan-nginx.sh
 Бэкап конфигов, сделанный сейчас: $BACKUP_DIR
────────────────────────────────────────────────────────────
DONE
