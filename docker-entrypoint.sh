#!/bin/sh
# Container entrypoint for irc-disc.
#
# 1. As root: create the data directory and hand it to the unprivileged `node` user, then
#    re-exec this script as `node`. Hosted volumes (Railway, most Docker volumes) are
#    mounted root-owned, so a non-root image could not otherwise write the SQLite database.
# 2. As `node`: if no arguments were given and IRC_DISC_CONFIG is unset, read
#    $IRC_DISC_DATA_DIR/config.json; otherwise pass the arguments to the CLI unchanged.
set -eu

DATA_DIR="${IRC_DISC_DATA_DIR:-/data}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown -R node:node "$DATA_DIR"
  exec su-exec node "$0" "$@"
fi

if [ "$#" -eq 0 ] && [ -z "${IRC_DISC_CONFIG:-}" ]; then
  set -- --config "$DATA_DIR/config.json"
fi

exec node /app/dist/lib/cli.js "$@"
