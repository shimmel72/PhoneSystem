# Single-image build: the API serves the built SPA, so one container runs it all.
#
# Node 24 LTS. better-sqlite3 ships a prebuilt binary for this ABI (137), but
# python3 + build-essential are installed so a source build still succeeds on
# architectures without a prebuild -- node-gyp requires Python 3.
FROM node:24.19.0-bookworm-slim AS build
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV PYTHON=/usr/bin/python3
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24.19.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# Native modules need their runtime deps present, not the compilers.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server ./server
COPY --from=build /app/web/dist ./web/dist
# Not compiled: the portal hands it out as it is (server/src/lib/browser-extension.js).
COPY --from=build /app/extension ./extension
COPY --from=build /app/package.json ./
RUN mkdir -p /app/server/data && chown -R node:node /app/server/data
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/src/index.js"]
