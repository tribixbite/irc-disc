# irc-disc — working doc

Current state and open work. Older round-by-round history (v1.1–v1.3.9) lives in git
history of this file (`git log -p WORKING.md`).

## Status (2026-12-10)

- npm: `irc-disc@1.3.9` published (from a local checkout). `origin/main` is behind local
  `main` (4 pre-audit commits + the audit below); no `v1.3.8`/`v1.3.9` tags exist.
  **Do not push/tag/publish without the owner's explicit go-ahead.**
- Audit 2026-12-10 (three independent reviews: core bridge; commands/persistence/S3;
  build/tests/release) — fixes landed as `4ac11cb..HEAD`, see CHANGELOG [Unreleased].
- Checks: typecheck clean, lint clean, 288 tests passing (19 files), `npm audit --omit=dev`
  1 high (install-time `tar` via sqlite3's prebuild-install). Bun backend verified by hand
  under bun 1.3.10 (no automated bun test run).
- Not verified here: Docker image build (no Docker on this host), GitHub Actions workflows
  (never run; `gh run list` shows no runs), a live Discord/IRC session.

## Decisions needed from the owner

- [ ] Push `main` and tag? (`v1.3.9` retroactively at `a119363`, then a new version for
      the audit work, e.g. 1.4.0 since slash-command scope / metrics bind / Node >= 22 change.)
- [ ] npm trusted publishing: configure a trusted publisher on npmjs.com for
      `tribixbite/irc-disc` + `npm-publish.yml` (with "Allow npm publish"), or the publish
      workflow cannot authenticate (it no longer uses NPM_TOKEN).
- [ ] Railway: keep or remove? `RAILWAY_SETUP.md`, `railway-template.json` describe the
      removed env-only mode; `railway-deploy.yml` deploys on every push to main.
- [ ] Rotate the Discord token exported as `DISCORD_TOKEN` in this shell: the old CLI test
      printed it into an audit agent's tool output before tests were made hermetic.

## Open

### P2
- [ ] Node vs Bun persistence still two hand-written classes; the wrapper asserts the Bun
      class to the Node type. Extract an `IPersistence` interface + shared schema/crypto.
      Remaining drift: `max_file_size_mb` default (25 vs 10), `pm_threads.created_at`
      node-only, bun-only unused `message_mappings`.
- [ ] Unbounded `uniqueIRCUsers`/`userActivity` in metrics (attacker-chosen IRC nicks).
- [ ] S3: pagination customId `s3_list_next_${token}_${prefix}` split on `_` (breaks on
      `_` in prefix/token, 100-char limit); keyPrefix applied twice for info/rename/delete
      of listed keys; unsanitised folder/name (`..`, leading `/`); slash path skips
      `isSupportedFileType` (`.svg`/`.html` servable); existence probe treats 403 as
      "not found"; endpoint SSRF via `/s3 config set` (admin-only, bridged guilds only now).
- [ ] Interactions that can exceed 3 s before deferring (`/s3 files` DB+decrypt before
      defer; `/irc-pm close|cleanup`). A shared defer/admin/error wrapper would fix all.
- [ ] Mention detector: one or two regexes per cached member per IRC message; IRC
      `nick:` / `nick,` addressing is excluded by the default suffix list.
- [ ] Rate limiter duplicate-message window applies to the user, not the duplicates;
      30 s cooldown never enforced.
- [ ] irc-user-manager parses numeric `message.command`, but irc-upd rewrites commands to
      names (`rpl_whoisuser`), so WHOIS/WHO/LIST parsing never runs (resolves by timeout).
- [ ] "Never exit" in cli.ts swallows config-parse failures from `void run()` (exit 0).

### P3
- [ ] discord.js v13 is unsupported (API v9 still available as of 2026-12). v14 migration
      ~2–3 days, mostly `slash-commands.ts` (161 addField, 63 option-type strings, 38
      MessageEmbed…); separate branch.
- [ ] `noImplicitAny` for lib (≈111 errors hidden).
- [ ] Split `slash-commands.ts` (3.7k lines); dedupe ~105 reply/error blocks.
- [ ] Chat relay mention policy is upstream's (users+roles, @everyone if the bot has the
      permission). Consider a config switch to disallow role/everyone pings from IRC.
