# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Discord-IRC bridge bot that connects Discord and IRC channels by sending messages back and forth. It's written in TypeScript and uses Node.js with the discord.js and irc-upd libraries.

## Core Architecture

- **Bot class** (`lib/bot.ts`): Main bot implementation that manages both Discord and IRC connections
- **CLI** (`lib/cli.ts`): Command-line interface for starting the bot with configuration
- **Helpers** (`lib/helpers.ts`): Factory function to create and connect bot instances
- **Formatting** (`lib/formatting.ts`): Message formatting between Discord and IRC formats
- **Configuration**: JSON or JS config files that define server connections, channel mappings, and bot behavior

## Development Commands

```bash
npm ci                 # install (package-lock.json is authoritative; CI uses npm ci)
npm run typecheck      # tsc --noEmit over lib + test (tsconfig.json)
npm run lint           # eslint (typed rules)
npm test               # vitest (vitest.config.ts + test/setup.ts)
npm run build          # clean dist/, compile lib/ -> dist/lib with .d.ts (tsconfig.build.json)
npm start -- --config /path/to/config.json
```

On Termux the `node_modules/.bin` shims fail (`/usr/bin/env` does not exist), so run the
tools directly: `node node_modules/typescript/bin/tsc --noEmit`,
`node node_modules/eslint/bin/eslint.js .`, `node node_modules/vitest/vitest.mjs run`.
`npm install`/`npm pack` need `--ignore-scripts` here (the `prepare` build calls `tsc`).

## Build and test gotchas

- Never commit compiled `.js` next to `lib/*.ts` (ignored via `lib/**/*.js`): Vite resolves
  `.js` before `.ts`, so tests silently run the stale JS. This happened until 2026-12.
- `test/setup.ts` strips `DISCORD_*`/`IRC_*`/`S3_*`/`AWS_*` env vars (the CLI merges them
  into config; assertion diffs once printed a live token) and sets
  `IRC_DISC_DB_PATH=:memory:` so tests never open `./discord-irc.db`.
- The zod config schema is `.loose()`: any option `Bot` reads must be added to
  `lib/config/schema.ts`, otherwise it is only reported as an unknown key.
- irc-upd emits `'error'` for protocol error replies on a healthy connection; transport
  loss is `netError`/`abort` (retryCount is 0). Don't treat `'error'` as a disconnect.
- Runtime persistence is selected in `lib/persistence-wrapper.ts` (bun:sqlite under Bun,
  sqlite3 otherwise); both backends must keep the same schema and return types.

## Configuration Structure

The bot accepts configuration as an array of bot configurations. Each bot config requires:
- `server`: IRC server to connect to
- `nickname`: IRC nickname for the bot
- `discordToken`: Discord bot token
- `channelMapping`: Object mapping Discord channels to IRC channels

See `test/fixtures/` for example configurations and `README.md` for full configuration options.

## Key Components

- **Message bridging**: Bidirectional message passing between Discord and IRC
- **Webhooks**: Optional Discord webhook support for better message formatting
- **Channel mapping**: Flexible mapping between Discord and IRC channels
- **IRC formatting**: Handles IRC color codes and formatting
- **User management**: Nickname handling, user ignoring, and parallel ping fixes

## Test Structure

Tests use Vitest with mocked Discord and IRC clients. Key test files:
- `test/bot.test.ts`: Main bot functionality
- `test/bot-events.test.ts`: Event handling tests
- `test/formatting.test.ts`: Message formatting tests
- `test/stubs/`: Mock implementations for Discord and IRC clients