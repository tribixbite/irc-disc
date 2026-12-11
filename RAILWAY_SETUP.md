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
