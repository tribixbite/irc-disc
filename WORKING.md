# irc-disc — working doc

Current state and open work. Older round-by-round history (v1.1–v1.3.9) lives in git
history of this file (`git log -p WORKING.md`).

## Status (2026-12-11)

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
  - [ ] P2 code: warn at startup (or refuse without LOG_LEVEL=debug) when `ircOptions.debug`
        is on, since irc-upd then logs credentials.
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
- [ ] Rate-limit rejections: bot.ts replies (DM / IRC PM) to every rejected message, so a
      flooding IRC user makes the bot flood back. Reply once per penalty instead. bot.ts
      also classifies rejections by substring of the reason text (TODO in rate-limiter.ts:
      return a structured result). Warnings never decay short of a hard block.
- [ ] S3: endpoint safety is checked at `/s3 config set` only (no DNS pinning, so
      rebinding is possible); consider a
      config opt-in for LAN/http endpoints (self-hosted MinIO) via the command.
- [ ] Remaining slash handlers not on the shared `runCommand` wrapper (TODO in
      slash-commands.ts lists them).
- [ ] Metrics unique-user counts restart from 0 and the next save overwrites the stored
      value (pre-existing).
- [ ] CI does not install bun, so the bun-backend parity test in test/persistence.test.ts
      is skipped there (it runs locally when bun is present).
- [ ] `@nick` from IRC never becomes a mention (`@` is in the default exclude prefixes).

### P3
- [ ] discord.js v13 is unsupported (API v9 still available as of 2026-12). v14 migration
      ~2–3 days, mostly `slash-commands.ts` (161 addField, 63 option-type strings, 38
      MessageEmbed…); separate branch.
- [ ] `noImplicitAny` for lib (≈111 errors hidden).
- [ ] Split `slash-commands.ts` (3.7k lines); dedupe ~105 reply/error blocks.
- [ ] Chat relay mention policy is upstream's (users+roles, @everyone if the bot has the
      permission). Consider a config switch to disallow role/everyone pings from IRC.
