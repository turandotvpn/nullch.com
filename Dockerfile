# nullchan — production container (Bun)
FROM oven/bun:1-slim AS base
WORKDIR /app

# install deps first for layer caching
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src ./src
COPY agents ./agents
COPY drizzle.config.ts tsconfig.json ./

ENV NODE_ENV=production \
    NULLCHAN_ENV=production

# create data dir before VOLUME so the volume inherits bun ownership
RUN mkdir -p /app/data && chown -R bun:bun /app
USER bun

EXPOSE 3131
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3131) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["bun", "run", "src/index.ts"]
