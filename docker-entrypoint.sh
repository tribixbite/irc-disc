#!/bin/sh
# Container entrypoint for irc-disc.
#
# 1. As root: create the data directory and hand it to the unprivileged `node` user, then
#    re-exec this script as `node`. Hosted volumes (Railway, most Docker volumes) are
#    mounted root-owned, so a non-root image could not otherwise write the SQLite database.
#    This runs on every start, so files uploaded into the volume as root are fixed up too.
# 2. IRC_DISC_MAINTENANCE=1: stay up without starting the bot, so the volume can be filled
#    or backed up (`railway volume files upload|download` need a running deployment).
# 3. As `node`: if no arguments were given and IRC_DISC_CONFIG is unset, read
#    $IRC_DISC_DATA_DIR/config.json; otherwise pass the arguments to the CLI unchanged.
set -eu

DATA_DIR="${IRC_DISC_DATA_DIR:-/data}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown -R node:node "$DATA_DIR"
  exec su-exec node "$0" "$@"
fi

if [ "${IRC_DISC_MAINTENANCE:-}" = "1" ]; then
  echo "IRC_DISC_MAINTENANCE=1: bot not started; $DATA_DIR is ready for file transfers."
  echo "Unset IRC_DISC_MAINTENANCE and redeploy to start the bridge."
  # Sleep in the background and wait, so SIGTERM from the platform ends the container at once
  trap 'exit 0' TERM INT
  while :; do
    sleep 3600 &
    wait $!
  done
fi

if [ "$#" -eq 0 ] && [ -z "${IRC_DISC_CONFIG:-}" ]; then
  set -- --config "$DATA_DIR/config.json"
fi

exec node /app/dist/lib/cli.js "$@"
