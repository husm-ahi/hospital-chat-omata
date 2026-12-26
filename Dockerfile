ARG NODE_IMAGE=docker.io/library/node:22-alpine
FROM ${NODE_IMAGE}

ENV NODE_ENV=production DATA_DIR=/data PORT=8080 IN_CONTAINER=1

WORKDIR /app
COPY package.json ./
COPY server/ ./server/
COPY public/ ./public/

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "server/index.js"]
