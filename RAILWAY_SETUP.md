# Deploying to Railway

The repository is set up to run on [Railway](https://railway.com) as a single always-on
service built from the `Dockerfile`:

| File | Role |
|---|---|
| `railway.json` | The intended service settings, kept as a record: Dockerfile build, one replica, restart on failure (up to 10 times), volume at `/data`, old deployment stopped before the new one starts (`overlapSeconds: 0`) with 15 s to disconnect cleanly, redeploys only when code or build files change. **Railway no longer reads this file for new services** (config-as-code was retired on 2026-12-01; a deploy's file manifest comes back empty), so apply the settings in step 2b. |
| `Dockerfile` | Node 22 Alpine image; sets `IRC_DISC_DB_PATH=/data/discord-irc.db` |
| `docker-entrypoint.sh` | Hands `/data` to the unprivileged `node` user (Railway mounts volumes root-owned), then starts the CLI |

The bot needs no public domain and has no health-check endpoint: it only makes outbound
connections to Discord and IRC.

## 1. Create the service

Dashboard: **New Project → Deploy from GitHub repo →** this repository (or your fork).
Attach the volume (step 2) before the first deploy, or the database is created in the
container and lost on the next deploy.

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

## 2b. Apply the service settings

Dashboard → service → **Settings**: Dockerfile path `Dockerfile`; restart policy *On
failure*, 10 retries; **Deploy → Overlap seconds 0, Draining seconds 15**; **Watch paths**
as listed in `railway.json`. Railway's defaults already give one replica and *On failure*,
10 retries; without overlap 0, a redeploy can briefly run two bots (double relays and a nick
clash).

The same settings through the API, with the CLI's login token (service and environment ids
from `railway status --json`):

```bash
node -e '
const tok = require(process.env.HOME + "/.railway/config.json").user.accessToken;
const [serviceId, environmentId] = process.argv.slice(1);
const cfg = require("./railway.json");
const input = { dockerfilePath: cfg.build.dockerfilePath, watchPatterns: cfg.build.watchPatterns,
  overlapSeconds: cfg.deploy.overlapSeconds, drainingSeconds: cfg.deploy.drainingSeconds };
fetch("https://backboard.railway.com/graphql/v2", { method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + tok },
  body: JSON.stringify({ variables: { serviceId, environmentId, input }, query:
    "mutation($serviceId:String!,$environmentId:String!,$input:ServiceInstanceUpdateInput!){serviceInstanceUpdate(serviceId:$serviceId,environmentId:$environmentId,input:$input)}" }) })
  .then(r => r.json()).then(j => console.log(JSON.stringify(j)));
' <service-id> <environment-id>
```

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

`railway volume files` only works while a deployment is running, so the first deploy runs in
maintenance mode (`IRC_DISC_MAINTENANCE=1`: the container starts and idles without
starting the bot). The data goes in, then maintenance mode is switched off. The bot never
starts against an empty database, and the old and new bots never run at the same time.

1. Create the project, the service and its volume:
   ```bash
   railway init --name irc-disc
   railway add --service irc-disc
   railway service link irc-disc
   railway volume add --mount-path /data
   ```
2. On the old machine, stop the bot and keep it stopped (close its restart loop, disable
   its systemd unit, pm2 entry, etc.). Then make one consistent copy of the database. The
   database runs in WAL mode, so do not copy the `.db` file alone while a `-wal` file is next
   to it:
   ```bash
   sqlite3 discord-irc.db ".backup discord-irc.migrate.db"
   # without the sqlite3 CLI there: copy discord-irc.db with its -wal and -shm files, and
   # run the .backup command on the machine with the Railway CLI instead
   ```
3. Config: remove `dbPath` from it (or point it under `/data`). A path from the old machine
   would put the database outside the volume, where every deploy erases it.
4. Set the variables without deploying, then deploy once in maintenance mode:
   ```bash
   railway variable set IRC_DISC_MAINTENANCE=1 --skip-deploys
   railway variable set IRC_DISC_CONFIG --stdin --skip-deploys < config.json
   railway up --service irc-disc --detach     # or connect the repo in the dashboard
   railway logs --service irc-disc            # wait for "IRC_DISC_MAINTENANCE=1: bot not started"
   ```
5. Upload the data. Volume paths are relative to the mount, so `/x` is `/data/x` in the
   container:
   ```bash
   railway volume files upload ./discord-irc.migrate.db /discord-irc.db
   railway volume files upload ./discord-irc.db.key /discord-irc.db.key    # if present
   railway volume files list / --json
   ```
6. Start the bridge: `railway variable delete IRC_DISC_MAINTENANCE` (this redeploys) and watch
   `railway logs --service irc-disc`. The database upgrades its schema in place on first
   open: missing columns are added, and a database from an older version has its `metrics`
   table merged into `bot_metrics` (existing keys win) and its S3 key moved to
   `/data/discord-irc.db.key`. The entrypoint gives uploaded files to the `node` user on
   every start.

The same maintenance mode is how to take a backup later: set `IRC_DISC_MAINTENANCE=1`, then
`railway volume files download /discord-irc.db ./backup.db`, then delete the variable.

Keep the old copy of the database until the Railway bot has run for a while. To go back,
stop the Railway service (`railway down`) and start the old bot again.

## Backups

Railway backs up the `/data` volume on a schedule (Pro). This service has daily and weekly
backups. The CLI (4.66) has no backup command; use the GraphQL API with the CLI's login
token. The volume instance id is shown by the dashboard or by `volumeInstanceBackupList`
callers; here it is the `/data` volume's instance in production:

```bash
node -e '
const tok = require(process.env.HOME + "/.railway/config.json").user.accessToken;
const [query, variables] = [process.argv[1], JSON.parse(process.argv[2])];
fetch("https://backboard.railway.com/graphql/v2", { method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + tok },
  body: JSON.stringify({ query, variables }) }).then(r => r.json()).then(j => console.log(JSON.stringify(j)));
' "$QUERY" "$VARS"
# schedules:  QUERY='mutation($v:String!,$k:[VolumeInstanceBackupScheduleKind!]!){volumeInstanceBackupScheduleUpdate(volumeInstanceId:$v,kinds:$k)}'
#             VARS='{"v":"<volume-instance-id>","k":["DAILY","WEEKLY"]}'
# backup now: QUERY='mutation($v:String!,$n:String){volumeInstanceBackupCreate(volumeInstanceId:$v,name:$n){workflowId}}'
# list:       QUERY='query($v:String!){volumeInstanceBackupList(volumeInstanceId:$v){id name createdAt usedMB}}'
```

Take a manual backup before a release that changes the database schema.

## Checking on it

```bash
railway logs --service irc-disc
railway service status
```

A config error shows in the deploy logs as `Configuration validation failed` (or
`IRC_DISC_CONFIG is not valid JSON`) and the process exits with code 2. Railway retries it
up to 10 times and then stops; fixing the variable triggers a fresh deploy.

## IRC networks that block cloud addresses (Libera.Chat and DroneBL)

Libera.Chat refuses connections from addresses on DroneBL or EFnet RBL with
`465 ... Your host is listed on DroneBL` followed by a K-line. Railway's shared outbound
addresses can be on DroneBL (2026-12-11: the US East shared address was listed as
"automatically determined botnet IPs"). Logging in with SASL does not get around it.

Fix used here: **Static Outbound IPs** (Pro plan, no separate fee listed). Before enabling
them, preview the addresses and check them against both lists:

```bash
# preview (GraphQL, CLI login token): egressGatewayHAPreview(serviceId, environmentId) { ipv4 }
# enable:  egressGatewayAssociationCreate(input: { serviceId, environmentId }) { ipv4 }
# or dashboard: service → Settings → Networking → Enable Static IPs; then redeploy
for ip in <ip1> <ip2> <ip3>; do
  rev=$(echo $ip | awk -F. '{print $4"."$3"."$2"."$1}')
  for bl in dnsbl.dronebl.org rbl.efnetrbl.org; do
    printf '%s %s: ' $ip $bl; getent hosts $rev.$bl >/dev/null && echo LISTED || echo clean
  done
done
```

Then confirm the egress address from inside the container (maintenance mode keeps the bot
offline while you check): `ssh <service-host> 'wget -qO- https://api.ipify.org'`. Static
IPs may still be shared with other Railway customers, so a listing can return later. If it
does, request removal through the link in the ban message, or ask Libera staff
(bans@libera.chat) for an exemption.

## Nickname and NickServ

When its configured nickname is taken and an IRC password is configured
(`ircOptions.password`, `IRC_PASSWORD`), the bot sends NickServ `GHOST` once per
connection, which disconnects the session holding that nick. If the configured nickname is your own
personal nick, starting the bot on Railway disconnects your IRC client. Give the bot its
own nickname, or set `"nickServGhost": false`.
