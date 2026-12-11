# Deploying to Railway

The repository is set up to run on [Railway](https://railway.com) as a single always-on
service built from the `Dockerfile`:

| File | Role |
|---|---|
| `railway.json` | Dockerfile builder; exactly one replica; restart on failure (up to 10 times); **refuses to deploy unless a volume is mounted at `/data`**; old deployment is stopped before the new one starts (`overlapSeconds: 0`) and gets 15 s to disconnect cleanly; redeploys only when code or build files change, not for doc edits |
| `Dockerfile` | Node 22 Alpine image; sets `IRC_DISC_DB_PATH=/data/discord-irc.db` |
| `docker-entrypoint.sh` | Hands `/data` to the unprivileged `node` user (Railway mounts volumes root-owned), then starts the CLI |

The bot needs no public domain and has no health-check endpoint: it only makes outbound
connections to Discord and IRC.

## 1. Create the service

Dashboard: **New Project → Deploy from GitHub repo →** this repository (or your fork).
The first deploy fails with a missing-volume error until step 2 is done.

CLI equivalent (from a checkout of the repository):

```bash
railway init --name irc-disc
railway add --service irc-disc --repo <owner>/irc-disc
railway link --service irc-disc
```

## 2. Attach a volume at `/data`

Dashboard: right-click the service → **Attach volume** → mount path `/data`.
CLI: `railway volume add --mount-path /data`.

The volume holds the SQLite database (`discord-irc.db`: PM threads, channel users,
message history, per-guild S3 settings, metrics) and the S3 credential key file
(`discord-irc.db.key`, created on the first `/s3 config set`). Railway keeps one volume
per service, so this is also why `numReplicas` is 1: two bots would double-relay.

## 3. Set variables

| Variable | Required | Value |
|---|---|---|
| `IRC_DISC_CONFIG` | yes | The whole config as JSON, exactly what would go in `config.json` (comments allowed). A one-element array or a plain object both work. |
| `DISCORD_TOKEN` | recommended | Bot token; overrides `discordToken` so the token can stay out of `IRC_DISC_CONFIG`. |
| `IRC_SASL_USERNAME` / `IRC_SASL_PASSWORD` | if using SASL | Override `sasl.username` / `sasl.password`. |
| `IRC_PASSWORD` | if the server needs one | Server password (`PASS`). |
| `S3_CONFIG_ENCRYPTION_KEY` | no | 64 hex chars. If unset, a key is generated into `/data/discord-irc.db.key` on the first `/s3 config set`. |
| `LOG_LEVEL` | no | `error`, `warn`, `info` (default) or `debug`. |

From the CLI, set the config from a local file through stdin, so the value is not
written to shell history:

```bash
railway variable set IRC_DISC_CONFIG --stdin < config.json
railway variable set DISCORD_TOKEN --stdin   # paste the token, then Ctrl-D
```

Setting variables triggers a redeploy (add `--skip-deploys` to batch them).

Do not set `dbPath` in the config on Railway, or set it to a path under `/data`;
anything outside the volume is lost on every deploy.

## 4. Deploy on push

With the GitHub source connected, Railway redeploys on every push to `main` that touches a
file in `watchPatterns`. In the service settings enable **Wait for CI** so a push only
deploys after the `Node.js CI` workflow passes.

Manual deploy of the local checkout instead: `railway up --service irc-disc`
(`.gitignore`d files such as `config.json` and `*.db` are not uploaded).

## Moving an existing bridge to Railway

Everything the bridge keeps is in three files on the old machine:

| File | Where it is | What it holds |
|---|---|---|
| config | the file passed to `--config` (default `./config.json`) | channels, nick, tokens |
| database | `dbPath` in the config, else `IRC_DISC_DB_PATH`, else `./discord-irc.db` in the directory the bot was started from | PM threads, channel users, message history, per-guild S3 settings, metrics |
| S3 key | `<database>.key`, only if it exists (older versions kept the key inside the database, which the copy covers) | decrypts the per-guild S3 credentials |

Upload the data to the volume **before** the service's first deploy, so the bot never
starts against an empty database and the old and new bots never run at the same time.

1. Create the project and an **empty** service (no source yet, so nothing deploys), then
   its volume:
   ```bash
   railway init --name irc-disc
   railway add --service irc-disc
   railway link --service irc-disc
   railway volume add --mount-path /data
   ```
2. On the old machine, stop the bot and keep it stopped (disable its systemd unit, pm2
   entry, cron `@reboot` line, etc.). Then make one consistent copy of the database. The
   database runs in WAL mode, so do not copy the `.db` file alone while a `-wal` file is next
   to it:
   ```bash
   sqlite3 discord-irc.db ".backup discord-irc.migrate.db"
   # without the sqlite3 CLI: copy discord-irc.db together with discord-irc.db-wal (if present)
   ```
3. Bring `discord-irc.migrate.db`, `discord-irc.db.key` (if present) and `config.json` to
   the machine with the Railway CLI. Volume paths are relative to the mount, so `/x` is
   `/data/x` in the container:
   ```bash
   railway volume files upload ./discord-irc.migrate.db /discord-irc.db
   railway volume files upload ./discord-irc.db.key /discord-irc.db.key    # if present
   # copied with the -wal file instead of .backup: upload it as /discord-irc.db-wal too
   railway volume files list / --json
   ```
4. Config: remove `dbPath` from it (or point it under `/data`), then either set it as
   `IRC_DISC_CONFIG` (step 3 of the setup above) or upload it as `/config.json`, which the
   entrypoint reads when `IRC_DISC_CONFIG` is unset.
5. Connect the source: dashboard → service → **Settings → Source → Connect repo**, or
   deploy the local checkout once with `railway up --service irc-disc`.
6. Watch `railway logs --service irc-disc`. The database upgrades its schema in place on
   first open: missing columns are added, and a database from an older version has its
   `metrics` table merged into `bot_metrics` (existing keys win) and its S3 key moved to
   `/data/discord-irc.db.key`. The entrypoint gives the uploaded
   files to the `node` user on every start.

Keep the old copy of the database until the Railway bot has run for a while. To go back,
stop the Railway service (`railway down`) and start the old bot again.

## Checking on it

```bash
railway logs --service irc-disc
railway service status
```

A config error shows in the deploy logs as `Configuration validation failed` (or
`IRC_DISC_CONFIG is not valid JSON`) and the process exits with code 2. Railway retries it
up to 10 times and then stops; fixing the variable triggers a fresh deploy.

## Nickname and NickServ

When its configured nickname is taken and an IRC password is configured
(`ircOptions.password`, `IRC_PASSWORD`), the bot sends NickServ `GHOST` once per
connection, which disconnects the session holding that nick. If the configured nickname is your own
personal nick, starting the bot on Railway disconnects your IRC client. Give the bot its
own nickname, or set `"nickServGhost": false`.
