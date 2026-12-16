# The hosted app: the Node API + built client in a Cloudflare container (see ../wrangler.jsonc).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
# glibc otherwise gives each thread its own malloc arena, and memory freed by sharp/libvips stays reserved (sharp docs).
ENV MALLOC_ARENA_MAX=2
# A font for the labels the MCP map renderer (server/map-view.ts) draws onto map images.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
# The MCP endpoint reuses the client's symbol catalogue, ORBAT roll-up, types and map list. Anything under src/
# that server/ imports must be copied here, or the container crashes on start.
COPY src/orbat ./src/orbat
COPY src/types.ts ./src/types.ts
COPY src/map/config.ts ./src/map/config.ts
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "server/index.ts"]
