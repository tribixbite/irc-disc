# irc-disc — working doc

Current state and open work. Older round-by-round history (v1.1–v1.3.9) lives in git
history of this file (`git log -p WORKING.md`).

## Status (2026-12-10)

- npm: `irc-disc@1.3.9` published (from a local checkout). GitHub `origin/main` is behind
  local `main`; no `v1.3.8`/`v1.3.9` tags exist. **Do not push/tag/publish without the
  owner's explicit go-ahead.**
- Audit 2026-12-10: three independent reviews (core bridge; commands/persistence/S3;
  build/tests/release). Findings below, verified against code before fixing.
- Dev on Termux: run tools via node directly (`node node_modules/typescript/bin/tsc`,
  `node node_modules/eslint/bin/eslint.js .`, `node node_modules/vitest/vitest.mjs run`) —
  the `.bin` shims use `/usr/bin/env`, which does not exist here.

## Done

- [x] Removed stale committed `lib/**/*.js`; tests now run against `.ts` (`4ac11cb`).
- [x] Hermetic tests: env credentials stripped, in-memory DB (`IRC_DISC_DB_PATH`).
- [x] `/irc-dms` admin-gated. PM thread mapping only dropped on Unknown Channel.
- [x] Lint clean.
- [x] C1: IRC error replies no longer treated as disconnects (`0c6ae77`).
- [x] C2: PM routing only via bot-owned threads under the PM channel, valid nick;
      notices sent with no mentions (`2657424`). Chat relay mention behaviour reviewed and
      left as upstream (pings gated by the bot's Discord permissions / role mentionability).
- [x] Slash commands only in bridged guilds; S3 delete-confirm double-ack (`04e9f90`).
- [x] S3 credential key moved out of the DB to `<db>.key` with migration (`042ea64`).
- [x] Config keys reach the bot; IRC option builder; metrics loopback/token (`45663db`).

## Open — prioritised

### P1 IRC lifecycle
- [ ] GHOST loop: `ghostAttempted` reset on `registered`; failed GHOST repeats IDENTIFY
      every few seconds. Once per connection, opt-in, IDENTIFY only on success.
- [ ] No retry if IRC never registers at startup (health interval starts on first
      `registered`; recovery gives up silently after 5). Single reconnect supervisor.
- [ ] Timer/listener leaks per registration (health interval, 6h cleanup, discord debug
      listener, canary). Recovery-manager vs health-interval race. Null-safe `disconnect()`.
- [ ] No kick → rejoin handling.

### P1 Discord routing / sync
- [ ] Rate limiting and "IRC down" replies run before the mapped-channel check.
- [ ] Edit relay: `ircClient.readyState` never exists (dead); when fixed, link embeds would
      spam `[EDIT]`. Store raw content per message, compare content only.
- [ ] Connection notifications use the wrong lookup key (never delivered).
- [ ] Join handler throws when `ircStatusNotices` is off.
- [ ] discord.js v13 events `disconnect`/`reconnecting` don't exist; any `'error'` destroys
      the client.
- [ ] PM thread creation not serialised per nick (duplicate threads on multi-line first PM).

### P2 persistence / S3
- [ ] Node vs Bun backends diverge: metrics table name, Set vs array returns, key casing,
      error semantics, schema defaults. Shared interface + schema.
- [ ] Metrics loaded before DB initialised (never restored). Unbounded unique-user sets /
      per-user maps (attacker-chosen IRC nicks).
- [ ] S3: per-invocation uploader/limiter (timer
      leak, no limiting); no size cap on bridged attachments; no `response.ok` check;
      hardcoded `public-read` ACL; test object left in bucket; pagination customId parsing;
      keyPrefix applied twice; endpoint SSRF.

### P2 build / release
- [ ] tsconfig: tests emitted into dist, no declarations, `allowJs`, dead exclude. Split build config.
- [ ] package: `files` allowlist (tarball ships Dockerfile, docs site, .mcp.json…), `types`,
      `engines`; remove `bun` optional dep (183 MB), `@types/lru-cache`, unused
      `@discordjs/builders`.
- [ ] `npm audit --omit=dev`: 38 vulns (2 critical). AWS SDK/ws/zod fixable in range;
      sqlite3 5→6 for tar/node-gyp.
- [ ] CI: Node 16/18 (vitest 3 needs ≥18; tsconfig targets 22); old actions; publish runs
      `npm test || true`, long-lived token, no provenance, `v*` matches upstream tags.
- [ ] Deploy files (Dockerfile, nixpacks, railway, Procfile) all run nonexistent
      `start:server`. Fix or remove (owner decision).
- [ ] Root doc clutter (fix1.md, loglost.txt, stale analyses).

### P3
- [ ] discord.js v13 is unsupported (API v9 still available). v14 migration ~2–3 days,
      mostly `slash-commands.ts`; separate branch.
- [ ] `noImplicitAny` for lib (252 errors hidden).
- [ ] Split `slash-commands.ts` (3.7k lines); dedupe reply/error boilerplate.
- [ ] Mention detector: per-member regex per message; IRC `nick:` convention excluded.
- [ ] Rate limiter duplicate-window bug.
