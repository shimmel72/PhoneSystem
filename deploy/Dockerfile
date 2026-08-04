# Single-image build: the API serves the built SPA, so one container runs it all.
FROM node:20-slim AS build
WORKDIR /app
COPY package.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm install
COPY . .
RUN npm run build

FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server ./server
COPY --from=build /app/web/dist ./web/dist
COPY --from=build /app/package.json ./
RUN mkdir -p /app/server/data
EXPOSE 4000
CMD ["node", "server/src/index.js"]
