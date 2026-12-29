# irc-disc — working doc

Current state and open work. Older round-by-round history (v1.1–v1.3.9) lives in git
history of this file (`git log -p WORKING.md`).

## Status (2026-12-29)

- Released `irc-disc@1.8.1` (tag v1.8.1, publish run 52626716794; v1.8.0 tag exists but its
  CI failed on lint after the typescript-eslint 8.79 bump and was never published). Railway
  deploy e4e6ac88: v1.8.1, 18 commands, IRC registered.
- Also in 1.8.1: `/s3 share` preview/Type follow the served type; in-range dep updates
  (semver 7.8.6, AWS SDK, typescript-eslint 8.79). Open: `tar` 7.x audit finding (fix is
  8.x; sqlite3 needs ^7; install-time only). Not done: discord.js v14 (removes the
  `addField` deprecation warning, 156 uses); IRC burst limit 5 lines/10 s dropped one
  IRC user's lines on 2026-12-28 (configurable: `rateLimiting.burstLimit`).

## Status (2026-12-26)

- In 1.8.x: any file type uploads (unknown/active types stored as
  octet-stream + Content-Disposition: attachment); `/s3` `file` option required again;
  `allow_md` removed. Owner report: `/s3 files upload` said "No file received" on
  2026-12-26 23:16 UTC (log shows uploader init, no upload). Cause inferred: an optional
  attachment option is not shown by the client up front, so the command went without a
  file; the 2026-12-25 slash uploads (into `sx/`) did work. Not reproduced in a client.
  The bot now logs `/s3 arrived without a resolved attachment` with the option names.
- [ ] Real-client try of `/s3 files upload` with a .3mf.

## Status (2026-12-23)

- Released `irc-disc@1.7.0` (tag v1.7.0, publish run 51336362544, OIDC + provenance).
  Railway deploy 637ef79f: logs show v1.7.0, migration added `allow_markdown`, 18 commands
  registered, IRC registered. The staged config change (no `autoSendCommands`) is live.
- In 1.7.0: `/s3 config allow_md`; "Upload to S3" message
  context menu; `/s3` `file` option optional (Discord refused a dropped required attachment
  with "Missing interaction application command option" before the bot saw it; cause
  inferred from that error text, not reproduced); `/irc-lists` and `/irc-command raw`
  removed; startup warning for `ircOptions.debug`. 563 tests, typecheck, lint clean.
- Live config: `autoSendCommands` (NickServ IDENTIFY, same password as SASL) removed. Owner should change the NickServ
  password (it was in plain text in the config and in logs on 2026-12-11).
- GitHub `NPM_TOKEN` secret deleted (unused since OIDC publishing).
- Railway: Wait for CI already on (`source.checkSuites: true`). Volume backups daily +
  weekly (set via GraphQL, see RAILWAY_SETUP.md#backups); manual backup `pre-1.7.0` taken
  2026-12-22 13:46 UTC. No crash webhook: needs a private Discord channel webhook URL from
  the owner.
- Fable pre-release audit of 39070e9..ea35ddb: no blockers; fixed its findings in 4741adf
  (menu capped at 5 = upload limit, whole-line reply truncation, stale docs).
- [ ] Not verified in a real Discord client: Upload to S3 menu, the "No file
      received" reply.

## Status (2026-12-12)

- Noise audit (owner report: IRC got `[EDIT]` spam). Only typed text, attachment URLs and
  explicit `/s3 share` lines should reach a channel. Fixed: edit/delete relay is opt-in
  (`relayEdits`, default off; the 1.4.0 fix had switched the dormant relay on); no
  rate-limit PMs to IRC users (bot uses the owner's nick). Owner wants the IRC
  join/part/quit lines in Discord: `ircStatusNotices` stays true. Kept: the Discord reply
  "Message not sent - IRC connection is down" (to the sender's own message), rate-limit DM
  to a Discord sender, statusNotifications (already off unless configured). Released as
  `irc-disc@1.6.1` (tag v1.6.1, run 49073343500); Railway logs show v1.6.1, IRC registered.
- npm: `irc-disc@1.6.0` from tag `v1.6.0` (OIDC, provenance; run 48934093762). CI now runs
  546 tests on node 22/24 with bun installed (parity test no longer skipped). Live on
  Railway (deploy 5abd5f88: v1.6.0, 18 commands, IRC registered).
- npm: `irc-disc@1.5.0` published from tag `v1.5.0` (OIDC, provenance; run 48884777585):
  S3 HTML opt-in, files search, upload overwrite, safe rename/delete. Live on Railway
  (deploy b928a01f, logs show v1.5.0, IRC registered). 489 tests.
- npm: `irc-disc@1.4.0` published from tag `v1.4.0` by the OIDC trusted-publishing
  workflow (run 48728346418, provenance signed). The `NPM_TOKEN` repo secret is now unused
  and can be deleted. CI enabled and green.
- Audit 2026-12-10 (three independent reviews: core bridge; commands/persistence/S3;
  build/tests/release) — fixes landed as `4ac11cb..HEAD`, see CHANGELOG [1.4.0].
- Checks: typecheck clean, lint clean, 469 tests passing (28 files), `npm audit --omit=dev`
  1 high (install-time `tar` via sqlite3's prebuild-install). Bun backend verified by hand
  under bun 1.3.10 (bun parity test runs locally when bun is installed; skipped in CI).
- Not verified here: Docker image build (no Docker on this host), GitHub Actions workflows
  (never run; `gh run list` shows no runs), a live Discord/IRC session.

## Owner decisions (2026-12-10)

- Push `main` + tags approved. `v1.3.9` pushed (its old publish workflow failed with a 404:
  the NPM_TOKEN secret is invalid; 1.3.9 was already on npm). Version bumped to 1.4.0;
  the `v1.4.0` tag is pushed once the npm trusted publisher is configured.
- npm trusted publishing: owner configures the trusted publisher on npmjs.com
  (`tribixbite` / `irc-disc` / `npm-publish.yml`, no environment, "Allow npm publish").
  After the first OIDC publish succeeds, the `NPM_TOKEN` repo secret can be deleted.
- Railway: keep, and deploy there. Done: `railway.json` (Dockerfile, `/data` volume
  required), `IRC_DISC_CONFIG`, entrypoint, RAILWAY_SETUP.md. Pending: creating the
  Railway project/volume/variables and the first deploy (live bot; configured nick is the
  owner's personal nick, so GHOST would disconnect their IRC client).
  The live bridge ran on Windows (RUN.bat restart loop, bun runtime, Dropbox dir); its
  files were copied to ~/storage/shared/irc-disc/. Migration (2026-12-11), see
  RAILWAY_SETUP.md "Moving an existing bridge":
  - [x] WAL merged with `sqlite3 .backup` (integrity ok: 1 PM thread, 4 channel_users,
        1 guild S3 config, 10 metrics incl. legacy S3 key). 1.4.0 dist opened a copy under
        node: key migrated to `.key`, S3 config decrypts.
  - [x] Config: Windows `dbPath` removed, `nickServGhost: false` (bot nick is the owner's
        personal nick); validates, no unknown keys. Stored whole in `IRC_DISC_CONFIG`.
  - [x] Railway project `irc-disc`, service `irc-disc`, volume `irc-disc-volume` at /data.
        Deployed via `railway up` with `IRC_DISC_MAINTENANCE=1`; DB uploaded to
        /data/discord-irc.db (round-trip sha256 matches). SSH key `termux-phone` registered
        with Railway (needed by `railway volume files` / `railway ssh`).
  - [x] railway.json is not read by Railway any more (empty fileServiceManifest). Applied
        dockerfilePath, overlapSeconds 0, drainingSeconds 15, watchPatterns via GraphQL
        `serviceInstanceUpdate`; restart ON_FAILURE/10 and 1 replica are the defaults.
        P3: decide whether to replace railway.json with Railway's new `.railway/railway.ts`.
  - [x] Owner closed RUN.bat; maintenance removed and redeployed (2026-12-11 10:41 UTC).
        Discord connected; **Libera K-lined the bot**: Railway egress IP 162.220.234.146 is
        on DroneBL (127.0.0.17, "automatically determined botnet IPs"). SASL succeeded first,
        so SASL does not exempt it. Put back in maintenance to stop the reconnect loop.
        Fixed 11:02 UTC: workspace is already Pro; enabled HA Static Outbound IPs
        (152.55.180.241, 152.55.180.242, 162.220.234.241; all clean on DroneBL and EFnet RBL
        before and after enabling). Egress confirmed 152.55.180.241 from the container.
        Bridge is up: Discord connected, IRC registered, no 465/K-line.
        All Railway regions are "Metal" now; region change not needed.
  - [x] That run logged SASL `AUTHENTICATE` and NickServ `IDENTIFY` lines: the config had
        `ircOptions.debug: true` (irc-upd logs every SEND line). Set to false in
        `IRC_DISC_CONFIG`. Owner should change the NickServ password.
  - [x] P2 code: startup warning when `ircOptions.debug` is on (2026-12-22).
  - [x] GitHub source connected by owner (2026-12-11); pushes to main deploy automatically.
        Not checked: whether Wait for CI is on (deploys started while/after CI ran).
  - Lesson: `railway up` uploads local file modes; Termux umask 077 made the entrypoint 0700,
    so `su-exec node` failed with Permission denied. Dockerfile now chmods it.
- Discord token: no rotation needed; verified absent from git history and the tree.

## Open

### P2
- [x] HTML on S3 (2026-12-11): owner chose a per-guild opt-in, `/s3 config allow_html`
      (text/html; charset=utf-8). Content-Type now always follows the extension (bridged
      uploads used Discord's sender-controlled type); rename resets type + public-read.
      Released in 1.5.0.
      Not done: extensionless names (`agents-termux`) stay refused (no type to serve);
      objects uploaded before stay `application/octet-stream` until re-uploaded
      (`overwrite:true` keeps their URLs).
- [ ] Not verified by hand in Discord: allow_html, search, overwrite, the expired-delete
      reply (handler-level tests only).
- [x] 2026-12-12 (1.6.0): rate-limit replies once per penalty + structured result + warning
      decay; S3 per-connection public-address check (DNS rebinding) + operator
      `allowPrivateS3Endpoints`; all slash handlers on `runCommand` (requireIRC, withTimeout;
      admin message now lowercase "administrator"); hashed unique-user sets persisted;
      CI installs bun (REQUIRE_BUN); `@nick` mentions.
- [x] `/irc-command raw` and `/irc-lists` removed (2026-12-22).

### P3
- [ ] discord.js v13 is unsupported (API v9 still available as of 2026-12). v14 migration
      ~2–3 days, mostly `slash-commands.ts` (161 addField, 63 option-type strings, 38
      MessageEmbed…); separate branch.
- [ ] `noImplicitAny` for lib (≈111 errors hidden).
- [ ] Split `slash-commands.ts` (3.7k lines); dedupe ~105 reply/error blocks.
- [ ] Chat relay mention policy is upstream's (users+roles, @everyone if the bot has the
      permission). Consider a config switch to disallow role/everyone pings from IRC.
