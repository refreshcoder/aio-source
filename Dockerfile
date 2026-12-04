# syntax=docker/dockerfile:1
FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    TVBOXHUB_CONFIG=/app/config/sources.json \
    TVBOXHUB_HOST=0.0.0.0 \
    TVBOXHUB_PORT=8080

# Zero runtime dependencies: only source, config and metadata are needed.
COPY package.json ./
COPY src ./src
COPY config ./config
COPY spider ./spider

RUN mkdir -p /app/data /app/dist && chown -R node:node /app

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.TVBOXHUB_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/cli.js", "serve"]
