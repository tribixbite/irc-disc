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
ENV NODE_ENV=production \
    IRC_DISC_DATA_DIR=/data \
    IRC_DISC_DB_PATH=/data/discord-irc.db

# su-exec lets the entrypoint drop from root to the `node` user after fixing volume ownership
RUN apk add --no-cache su-exec

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# Set the mode here rather than trusting the build context: `railway up` uploads local file
# modes, and a 0700 checkout (umask 077) left the script unexecutable for `node` after su-exec
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh

# Config, database and the S3 key file (<db>.key) live under /data, never in the image.
# No VOLUME instruction: Railway rejects it (attach a Railway volume at /data instead);
# with plain Docker mount one explicitly:
#   docker run -v ./data:/data irc-disc                  # reads /data/config.json
#   docker run -v ./data:/data -e IRC_DISC_CONFIG="$(cat config.json)" irc-disc
# The entrypoint starts as root only to chown the data dir, then runs as `node`.
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
