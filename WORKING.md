# irc-disc — working doc

Current state and open work. Older round-by-round history (v1.1–v1.3.9) lives in git
history of this file (`git log -p WORKING.md`).

## Status (2026-12-10)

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
  The live bridge runs on another machine (not this host); migration procedure (upload
  db/key with `railway volume files upload` before the first deploy) is in
  RAILWAY_SETUP.md "Moving an existing bridge". The local `discord-irc.db` here is not it.
- Discord token: no rotation needed; verified absent from git history and the tree.

## Open

### P2
- [ ] Rate-limit rejections: bot.ts replies (DM / IRC PM) to every rejected message, so a
      flooding IRC user makes the bot flood back. Reply once per penalty instead. bot.ts
      also classifies rejections by substring of the reason text (TODO in rate-limiter.ts:
      return a structured result). Warnings never decay short of a hard block.
- [ ] S3: endpoint safety is checked at `/s3 config set` only (no DNS pinning, so
      rebinding is possible); `/s3 files rename` overwrites an existing target; consider a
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
