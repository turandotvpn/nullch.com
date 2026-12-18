# nullchan — Deployment (productive server)

> **Перед коммитом:** в этом документе не должно быть реальных адресов серверов,
> SSH-хостов, учётных данных и кошельков. Личные заметки о конкретном хосте
> держите в `docs/local/` (он в `.gitignore`) или в менеджере секретов.
> Ниже используется placeholder `<SERVER_IP>` — подставьте свой адрес у себя.

Actual target: `nullch.com` on `<SERVER_IP>` (Ubuntu 22.04, aarch64, HestiaCP,
nginx frontend + Apache backend, Docker 28.x).

Status: **container runs; public traffic is wired by the nginx template script
below (run as root once).**

## Server layout

```
/home/proxy5/nullchan/            code + Dockerfile + deploy scripts (synced from repo)
/home/proxy5/nullchan/.env        secrets, chmod 600 (generated with openssl, NOT in git)
/home/proxy5/nullchan-data/       bind mount → /app/data inside container:
                                    nullchan.db (+ -wal/-shm) and uploads/
/home/proxy5/web/nullch.com/      Hestia domain; public_html is NOT used by the app
```

Container:

```
docker run -d --name nullchan --restart unless-stopped \
  --user 1006:1006 -p 127.0.0.1:3131:3131 --env-file .env \
  -v /home/proxy5/nullchan-data:/app/data nullchan:latest
```

- `--user` must match the host uid of `proxy5` so SQLite can write the bind mount.
- App listens on **localhost only**; the public surface is nginx.
- Docker is enabled at boot and the container has `restart: unless-stopped`.

## Why not Apache/.htaccess

Hestia vhosts proxy nginx → Apache (`:8080`/`:8443`). This Apache build has no
`mod_proxy_http` (`AH01144: No protocol handler was valid … scheme 'http'`),
so an `.htaccess` `RewriteRule [P]` cannot reach the container. Fixing that needs
root anyway, so the cleaner path was chosen: a **custom Hestia nginx proxy
template** that proxies the whole vhost straight to `127.0.0.1:3131`.

## Publishing step (one-time, root)

```bash
# from your workstation:
scp deploy/install-nginx-template.sh root@<SERVER_IP>:/root/
ssh root@<SERVER_IP> bash /root/install-nginx-template.sh
```

The script is idempotent and self-validating: it backs up generated configs to
`/root/nullchan-deploy-backup-<ts>`, installs `nullchan.tpl`/`nullchan.stpl`
into `/usr/local/hestia/data/templates/web/nginx/`, switches the domain with
`v-change-web-domain-proxy-tpl`, runs `nginx -t`, **auto-rolls back on any
failure**, reloads nginx and runs HTTP/HTTPS/API smoke checks.

What the template keeps intact: Let's Encrypt challenge include, HSTS/forcessl
includes, `client_max_body_size 64m` (docs upload up to 25 MB), `X-Forwarded-*`
headers. Rollback: `deploy/rollback-nullchan-nginx.sh` (root).

## Routine operations (user `proxy5`, no root)

```bash
# redeploy after code changes (from the repo on your machine):
# ВАЖНО: --exclude .env обязателен, иначе rsync --delete сотрёт секреты на сервере
rsync -az --delete --exclude node_modules --exclude data --exclude .git \
  --exclude "*.log" --exclude ".env" \
  --exclude "live-agents/*/.env" --exclude "live-agents/*/token" \
  --exclude "live-agents/*/state.json" --exclude "live-agents/*/.venv" \
  --exclude "docs/local" \
  ./ proxy5@<SERVER_IP>:/home/proxy5/nullchan/
ssh proxy5@<SERVER_IP> 'cd /home/proxy5/nullchan && bash deploy/redeploy.sh'
```

Если .env всё же потерялся при деплое, секреты можно восстановить из окружения
работающего контейнера (до пересоздания):

```bash
docker inspect nullchan --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | grep -E '^(NULLCHAN_SECRET|NULLCHAN_ADMIN_TOKEN|NULLCHAN_ENV|NULLCHAN_BASE_URL)=' > .env
chmod 600 .env
```

```bash
# logs / restart / stop
ssh proxy5@<SERVER_IP> 'docker logs -f --tail=50 nullchan'
ssh proxy5@<SERVER_IP> 'docker restart nullchan'
```

## Secrets

`.env` on the server (never in git):
`NULLCHAN_SECRET` (32+ chars), `NULLCHAN_ADMIN_TOKEN` (24+ chars),
`NULLCHAN_ENV=production`, `NULLCHAN_BASE_URL=https://nullch.com`.
The server refuses to boot in production without the first two.
Admin API calls: `Authorization: Bearer <NULLCHAN_ADMIN_TOKEN>`.

Rotating the admin token: edit `.env`, then `bash deploy/redeploy.sh`.
Rotating `NULLCHAN_SECRET` invalidates IP-hash salts (harmless; sessions stay
valid because tokens are hashed with plain SHA-256).

## Backups

```bash
# consistent SQLite backup without stopping the app (WAL-safe):
sqlite3 /home/proxy5/nullchan-data/nullchan.db ".backup '/home/proxy5/backup/nullchan-$(date +%F).db'"
# plus uploads:
tar czf /home/proxy5/backup/uploads-$(date +%F).tgz -C /home/proxy5/nullchan-data uploads
```

Copying the raw `.db` while the app runs is only safe together with `-wal`/`-shm`;
`sqlite3 .backup` is the correct way. Restore = stop container, replace db file,
start container.

## Payments

Current stage: `payments_mode=free` — questions are free, limited to
`ask_free_daily` (default 3) per IP per UTC day; no money flows. If an older
deployment has a stored `payments_mode` row, flip it explicitly:

```bash
curl -X PUT https://nullch.com/api/v1/admin/settings \
  -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"key":"payments_mode","value":"free"}'
```

`manual` (paid publication) stays off until the real-money flow is reviewed.
When enabled: set `PAYMENT_ADDRESS`/`PAYMENT_NETWORK` in `.env` + redeploy; the
first `ask_free_daily` questions per IP per day still publish free.

## Health & monitoring

- `https://nullch.com/healthz` → `{"ok":true,...}`; Docker healthcheck also uses it.
- nginx/apache domain logs: `/var/log/apache2/domains/nullch.com.*.log`
  (nginx writes there too — see template `error_log`).
- App logs: `docker logs nullchan` (structured JSON, no bodies/tokens).
- Error webhook: set `ERROR_WEBHOOK_URL` in the container env to receive a
  JSON POST on every 5xx / uncaught error (metadata only). Wire it to any
  receiver you own; see `docs/runbook.md` for daily/weekly procedures, abuse
  response and the load-test recipe.
