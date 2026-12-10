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

## Open — prioritised

### P0 security
- [ ] **C2 PM thread spoofing** (`bot.ts` messageCreate): any thread named `PM: x` in any
      channel PRIVMSGs `x` as the bot (e.g. `PM: NickServ`). Require parent == PM channel,
      PMs configured, resolve nick from stored thread→nick mapping, validate nick.
- [ ] **Mention injection from IRC**: no `allowedMentions` on client; webhook allows roles.
      Client-level `allowedMentions: { parse: ['users'] }`, drop roles/everyone on webhook.
- [ ] **Guild allowlist for slash commands**: any guild the bot is invited to gets admin
      control of the shared IRC identity. Only register/execute in guilds that own a
      mapped channel. Shared requireAdmin/defer/error wrapper.
- [ ] **S3 encryption key** stored plaintext in same DB; `/s3 config set encryption_key`
      rotates the global key and bricks other guilds' configs. Key from env/key file only.
- [ ] Metrics server binds 0.0.0.0, no auth, CORS *, leaks user IDs/nicks; unbounded maps.

### P1 IRC lifecycle
- [ ] **C1** irc-upd emits `'error'` for any error numeric (401/404/482) → treated as a
      disconnect → healthy connection torn down. Only `netError`/`abort`/`close` disconnect.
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

### P1 config
- [ ] Zod schema strips keys the bot reads (`rateLimitConfig`, `metricsPort`, `mentions`,
      `pmThreadCacheSize`); top-level `password`/`sasl`/`port`/`secure` validated but never
      used (so `IRC_PASSWORD`/`IRC_SASL_*` env overrides do nothing); `userName` clobbered.

### P2 persistence / S3
- [ ] Node vs Bun backends diverge: metrics table name, Set vs array returns, key casing,
      error semantics, schema defaults. Shared interface + schema.
- [ ] Metrics loaded before DB initialised (never restored).
- [ ] S3: delete-confirm buttons double-acknowledged; per-invocation uploader/limiter (timer
      leak, no limiting); no size cap on bridged attachments; no `response.ok` check;
      hardcoded `public-read` ACL; test object left in bucket; pagination customId parsing;
      keyPrefix applied twice; endpoint SSRF.

### P2 build / release
- [ ] tsconfig: tests emitted into dist, `../package.json` import forces rootDir, no
      declarations, `allowJs`, dead exclude. Split build config.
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
