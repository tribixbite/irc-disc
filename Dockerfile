# Build stage: compile TypeScript and build the sqlite3 native module
FROM node:22-alpine AS build
WORKDIR /app

# Toolchain for sqlite3 if no prebuilt binary matches this platform
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json ./
# Skip lifecycle scripts (prepare would build before sources are copied), then build
# the one native dependency explicitly
RUN npm ci --ignore-scripts && npm rebuild sqlite3

COPY tsconfig.json tsconfig.build.json ./
COPY lib ./lib
RUN npx tsc -p tsconfig.build.json && npm prune --omit=dev

# Runtime stage
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# Config, database and S3 key file live on a mounted volume, never in the image:
#   docker run -v ./data:/data -e IRC_DISC_DB_PATH=/data/discord-irc.db \
#     irc-disc -c /data/config.json
VOLUME ["/data"]
USER node

ENTRYPOINT ["node", "dist/lib/cli.js"]
CMD ["--config", "/data/config.json"]
