# 🌉 irc-disc Bridge

<div align="center">

[![npm version](https://badge.fury.io/js/irc-disc.svg)](https://www.npmjs.com/package/irc-disc)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**A powerful, feature-rich bridge connecting Discord and IRC with enterprise-grade reliability**

*Seamlessly synchronize messages, manage channels, and maintain full IRC feature parity within Discord*

[🚀 Quick Start](#-quick-start) • [📖 Documentation](#-documentation) • [⚙️ Configuration](#️-configuration) • [🎯 Features](#-features) • [📋 Changelog](CHANGELOG.md) • [🛠️ Contributing](#️-contributing)

</div>

---

## 🔔 What's New in v1.2.3

**Code Quality & Type Safety:**
- ✅ **100% TypeScript Type Safety** - Eliminated all 83 explicit `any` types
- ✅ **98% Linting Error Reduction** - Fixed 175 of 178 errors (only 3 .js parsing errors remain)
- ✅ **Zero Type Safety Issues** - All actionable code quality problems resolved
- ✅ **All 233 Tests Passing** - Maintained full test coverage throughout 18 rounds of refactoring

**Key Improvements:**
- Created comprehensive TypeScript interfaces for Discord.js and IRC types
- Enhanced type safety in all modules (bot, slash-commands, persistence, S3, etc.)
- Improved code quality with proper type guards and error handling
- Better IDE support with complete type inference

[📋 See full changelog](CHANGELOG.md)

---

## ✨ Features at a Glance

### 🔗 **Core Bridging**
- **Bidirectional messaging** between Discord and IRC channels
- **Optional edit/delete notices** to IRC (`relayEdits`, off by default)
- **Rich media handling** with S3-compatible attachment storage
- **Webhook integration** for enhanced Discord formatting
- **Private message bridging** with threaded conversations

### 🎛️ **IRC Feature Parity**
- **Complete user tracking** with IP addresses and connection details
- **Channel discovery** with powerful search and filtering
- **Dynamic channel management** - join/leave channels on demand
- **Full moderation suite** - kick, ban, topic management, channel modes
- **IRC command sending** (`/irc-command send`) for advanced administration
- **WHO/WHOIS queries** with pattern-based network search

### 🛡️ **Enterprise Features**
- **Advanced rate limiting** with spam detection and auto-moderation
- **Comprehensive monitoring** with Prometheus metrics
- **Graceful error recovery** with automatic reconnection
- **Persistent state management** with configurable backends
- **Status notifications** with dedicated channels
- **Mention detection** with anti-self-ping protection: `name: hi` / `name, hi` at the start
  of a line, `@name` anywhere (not inside a word, so `user@name.example` is left alone), and
  bare names mid-message as configured

### 🎨 **User Experience**
- **Rich Discord slash commands** for all IRC operations
- **Interactive embeds** with formatted channel and user information
- **Admin-only controls** with granular permission management
- **Real-time feedback** with progress indicators and error handling
- **Comprehensive logging** with configurable levels

---

## 🚀 Quick Start

### Prerequisites

- **Node.js** 18+ 
- **Discord Bot Token** - [Get one here](https://discord.com/developers/applications)
- **IRC Server Access** - Any IRC network (Libera.Chat, OFTC, etc.)

### Installation

```bash
# Install via npm
npm install -g irc-disc

# Or clone and build from source
git clone https://github.com/tribixbite/irc-disc.git
cd irc-disc
npm install
npm run build
```

### Basic Setup

1. **Create a bot configuration file:**

```json
{
  "nickname": "DiscordBot",
  "server": "irc.libera.chat",
  "discordToken": "YOUR_DISCORD_BOT_TOKEN",
  "channelMapping": {
    "DISCORD_CHANNEL_ID": "#irc-channel"
  }
}
```

2. **Start the bridge:**

```bash
# Using global installation
irc-disc --config config.json

# Or from source
npm start -- --config config.json
```

3. **Verify connection:**
   - Check Discord for successful bot login
   - Verify IRC connection in server logs
   - Test message synchronization

Deploying to a server? See [Docker](#-docker-deployment) or [Railway](#-cloud-deployment).

---

## 📖 Documentation

### 🎯 Core Concepts

#### Channel Mapping
The bridge connects Discord channels to IRC channels through a flexible mapping system:

```json
{
  "channelMapping": {
    "123456789012345678": "#general",     // Discord channel ID to IRC channel
    "#announcements": "#announcements",    // Discord channel name (with #)
    "987654321098765432": "#dev +secret"  // IRC channel with key
  }
}
```

#### Message Synchronization
- **Discord → IRC**: Messages are formatted for IRC compatibility
- **IRC → Discord**: Messages support rich formatting and mentions
- **Edits and deletions** (opt-in, `"relayEdits": true`): editing or deleting a relayed
  Discord message within 5 minutes posts an `[EDIT] ...` / `[DELETED] ...` line to IRC. IRC
  has no edits, so these are extra channel lines; off by default.

#### User Management
The bridge maintains comprehensive user information:
- Real-time IRC user tracking with WHOIS data
- Channel membership and operator status
- Connection details including IP addresses
- Away status and idle time monitoring

---

## ⚙️ Configuration

### 📋 Complete Configuration Reference

<details>
<summary><strong>📂 Core Settings</strong></summary>

```json
{
  "nickname": "DiscordBot",
  "server": "irc.libera.chat",
  "port": 6697,
  "secure": true,
  "ircOptions": {
    "password": "optional_nickserv_password"
  },
  "discordToken": "YOUR_DISCORD_BOT_TOKEN",
  "channelMapping": {
    "DISCORD_CHANNEL_ID": "#irc-channel"
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `nickname` | string | IRC nickname for the bot |
| `server` | string | IRC server hostname |
| `port` | number | IRC server port (default: 6697 for SSL) |
| `secure` | boolean | Use SSL/TLS connection |
| `ircOptions.password` | string | NickServ password (used for GHOST recovery and auto-identify) |
| `discordToken` | string | Discord bot token |
| `channelMapping` | object | Discord ↔ IRC channel mappings |

</details>

<details>
<summary><strong>🎛️ Advanced Features</strong></summary>

```json
{
  "privateMessages": {
    "enabled": true,
    "channelId": "PM_CHANNEL_ID",
    "threadPrefix": "PM: ",
    "autoArchive": 60
  },
  "webhooks": {
    "DISCORD_CHANNEL_ID": "https://discord.com/api/webhooks/..."
  },
  "rateLimiting": {
    "enabled": true,
    "maxMessagesPerMinute": 20,
    "maxMessagesPerHour": 300,
    "burstLimit": 5,
    "burstWindow": 10000,
    "duplicateMessageThreshold": 3,
    "duplicateTimeWindow": 30000,
    "rateLimitCooldownSeconds": 30,
    "spamCooldownMinutes": 5,
    "warningDecayMinutes": 60
  },
  "statusNotifications": {
    "enabled": true,
    "joinLeaveChannelId": "CHANNEL_ID",
    "includeJoins": true,
    "includeLeaves": true
  }
}
```

</details>

<details>
<summary><strong>🏢 Enterprise Settings</strong></summary>

```json
{
  "dbPath": "./discord-irc.db",
  "dbCleanupPMThreadDays": 30,
  "dbCleanupChannelUsersDays": 7,
  "s3": {
    "enabled": true,
    "endpoint": "https://s3.amazonaws.com",
    "bucket": "discord-attachments",
    "accessKeyId": "ACCESS_KEY",
    "secretAccessKey": "SECRET_KEY"
  },
  "metrics": {
    "enabled": true,
    "port": 3001,
    "host": "127.0.0.1",
    "token": "a-long-random-string"
  },
  "recovery": {
    "maxRetries": 3,
    "baseDelay": 5000
  }
}
```

| Field | Description |
|-------|-------------|
| `dbPath` | SQLite database file path (or `IRC_DISC_DB_PATH`) |
| `dbCleanupPMThreadDays` | PM thread retention (1-365 days, default: 7) |
| `dbCleanupChannelUsersDays` | Channel user cache retention (0.001-365 days, default: 1) |
| `metrics.enabled` | Start the metrics HTTP server |
| `metrics.port` | Metrics server port (default: 3001) |
| `metrics.host` | Bind address (default: `127.0.0.1`; use `0.0.0.0` to expose it) |
| `metrics.token` | Require `Authorization: Bearer <token>` on all endpoints except `/health` (or `METRICS_TOKEN`) |
| `metrics.maxTrackedUsers` | Cap on distinct users and per-user/per-channel counters kept (default 10000); unique-user counts read as "at least N" once reached. Unique users are saved as truncated SHA-256 hashes of their ids/nicks, so the counts survive restarts without storing names |
| `recovery.maxRetries` | IRC reconnection attempts before circuit breaker trips |
| `recovery.baseDelay` | Initial reconnect backoff in ms (doubles per attempt up to `maxDelay`) |
| `rateLimiting.enabled` | Set `false` to disable Discord→IRC rate limiting and spam detection |
| `rateLimiting.*` | Burst/minute/hour limits give a warning and a `rateLimitCooldownSeconds` cooldown (messages rejected until it ends); the 3rd warning, or `duplicateMessageThreshold` identical messages within `duplicateTimeWindow` ms, blocks for `spamCooldownMinutes`. Applies in both directions (an IRC sender is told by PM). The sender is told once, when a penalty starts; messages during it are dropped silently. Warnings older than `warningDecayMinutes` (default 60) are forgotten |
| `allowPrivateS3Endpoints` | Let `/s3 config set` accept `http://` and private-network endpoints, e.g. a self-hosted MinIO (default `false`). Any bridged guild's Discord admins can then make the bot connect to hosts on its own network |
| `logLevel` | `error`, `warn`, `info` or `debug` (the `LOG_LEVEL` env var takes precedence) |

Unknown top-level keys are reported as warnings at startup.

</details>

### 🌍 Environment Variables

The bot is configured by a config file (or `IRC_DISC_CONFIG`); environment variables only
supply the config itself, secrets and a few runtime settings.

```bash
# The whole config as JSON, used when no --config file is given (e.g. on Railway)
IRC_DISC_CONFIG='{"nickname": "...", "server": "...", "channelMapping": {...}}'

# Secrets (override the matching config keys)
DISCORD_TOKEN=your_discord_bot_token_here
IRC_PASSWORD=server_password
IRC_SASL_USERNAME=account
IRC_SASL_PASSWORD=account_password

# Global S3 uploads (override the `s3` config section)
S3_ENDPOINT=https://s3.example.com
S3_BUCKET=discord-attachments
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=your_access_key
S3_SECRET_ACCESS_KEY=your_secret_key

# Key that encrypts per-guild S3 credentials stored in the database (optional).
# If unset, the first `/s3 config set` generates one and saves it to `<dbPath>.key`
# (mode 0600) beside the database; back that file up together with the database.
# Generate manually: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
S3_CONFIG_ENCRYPTION_KEY=your_64_character_hex_key_here

# Database location (optional; the `dbPath` config option takes precedence)
IRC_DISC_DB_PATH=./discord-irc.db

# Monitoring
# Bearer token for the metrics server (enable it with `metrics.enabled` in config)
METRICS_TOKEN=a-long-random-string
LOG_LEVEL=info
```

---

## 🎮 Discord Commands

### 📊 **Administrative Commands**

#### `/irc-status`
Display comprehensive bridge status and statistics
- IRC server connection details
- Tracked users and channels
- Message synchronization stats
- Rate limiting information
- System health metrics

#### `/irc-users [subcommand]`
Manage and view IRC user information
- `lookup <nick>` - Get detailed user information with WHOIS data
- `search` - Find users by hostname, realname, channel, etc.
- `stats` - Network-wide user statistics
- `refresh <nick>` - Force refresh user information

#### `/irc-channels [subcommand]`
Discover and manage IRC channels
- `list [pattern] [min_users]` - Search available channels with filtering
- `join <channel> [key]` - Join IRC channels dynamically (session only)
- `part <channel> [message]` - Leave IRC channels gracefully
- `info <channel>` - Channel details and comprehensive user lists

### 🔨 **Moderation Commands**

#### `/irc-command [subcommand]`
Execute IRC commands with safety controls
- `send <command> [args]` - Send an IRC command with arguments (admin only; QUIT, SQUIT, CONNECT and OPER are refused)
- `moderation` - Channel moderation tools (kick, ban, topic, modes)

#### `/irc-who <pattern>`
Advanced user search across the IRC network
- Pattern-based searching with wildcard support
- Real-time WHO query execution with timeout handling
- Comprehensive user information display with connection details

### 🔧 **System Management**

#### `/irc-metrics [subcommand]`
View detailed IRC bridge metrics and statistics
- `summary` - Show metrics summary with totals and rates
- `detailed` - Show detailed breakdown of all metrics
- `recent` - Show recent activity (last hour)
- `export` - Export metrics in Prometheus format
- `reset` - Reset all metrics (admin only)

#### `/irc-recovery [subcommand]`
Monitor and control error recovery systems
- `status` - View recovery manager health and statistics
- `health` - Detailed health check results for all components
- `trigger` - Manually trigger recovery process (emergency use)

#### `/irc-reconnect`
Force IRC client to reconnect
- Manually disconnect and reconnect IRC connection
- Useful for testing connection recovery or network issues
- 2-second delay between disconnect and reconnect

#### `/pm <nickname> [message]`
Start or continue an IRC private message conversation
- Opens existing PM thread or creates a new one for the IRC user
- Automatically unarchives archived threads
- Optional initial message to send immediately
- Thread links are returned for easy access
- **Works in any channel** - uses current channel or configured `privateMessages.channelId`
- No configuration required - threads created in the channel where command is used

#### `/irc-pm [subcommand]`
Manage IRC private message threads
- `list` - List active PM threads
- `cleanup` - Clean up inactive PM threads
- `close <nickname>` - Close a specific PM thread

#### `/irc-ratelimit [subcommand]`
Manage IRC bridge rate limiting
- `status` - Show detailed rate limit statistics
- `blocked` - List currently blocked users
- `unblock <user>` - Unblock a specific user
- `clear <user>` - Clear warnings for a specific user

### 🎨 **Feature Configuration**

#### `/s3 [subcommand]`
Comprehensive S3 file storage management with per-guild configuration

**Configuration Commands** (`/s3 config`)
- `set` - Configure S3 credentials and settings for this server
  - Supports AWS S3, MinIO, DigitalOcean Spaces, Wasabi, and other S3-compatible services
  - Custom endpoints must be public `https://` URLs: loopback, private, link-local and
    CGNAT addresses are refused. This is checked when the endpoint is set and again on every
    connection, so a name re-pointed at a private address later is refused too (DNS
    rebinding). For a LAN MinIO, set `allowPrivateS3Endpoints: true` in the bot config, or
    use the bot config's own `s3` section (or `S3_ENDPOINT`), which is not restricted
  - Credentials are encrypted with AES-256-GCM before storage
  - Per-guild configuration with customizable bucket, region, endpoint, and key prefix
  - Configurable file size limit (1-500 MB, default 100)
  - Key names may not contain `.`/`..` segments, empty segments, backslashes or control
    characters; uploads are limited to an allow-list of image, video, audio, PDF, text and
    archive types (no `.svg`, `.html`, `.xml`, which could run script from the bucket)
  - The stored Content-Type always follows the file extension, never the type the
    uploader's Discord client declared; `/s3 files rename` resets it for the new name
- `allow_html enabled:<true|false>` - Allow `.html`/`.htm` uploads, served as
  `text/html; charset=utf-8` so links open as web pages (default: off; `set` keeps the
  current choice). The page's scripts run on the bucket's public domain, so enable it only
  when that domain (or `publicUrlBase` CDN) serves nothing else: no other site, cookies or
  logins. Bridged attachments never use it. Turning it off does not change HTML already
  uploaded: delete those files or rename them to `.txt`
- `allow_md enabled:<true|false>` - Allow `.md`/`.markdown` uploads (default: off; `set`
  keeps the current choice). They are stored as `text/plain; charset=utf-8`, so every
  browser shows the file as text (Firefox offers `text/markdown` as a download instead).
  `.txt` files are also served with `charset=utf-8` from this version
- `view` - Display current S3 configuration (credentials hidden)
- `test` - Test S3 connection and verify bucket access
- `remove` - Delete S3 configuration for this server

**File Operations** (`/s3 files`)
- `upload` - Upload attachments to S3 with optional folder organization
  - Returns public URL for sharing
  - Supports custom folder prefixes
  - Validates file size against configured limits
  - A name that is already taken gets a timestamp added; `overwrite:true` replaces the
    file instead and keeps its URL (for example to re-upload a file with a corrected type)
  - Rate limited: 5 uploads per 10 minutes per user
- `list` - Browse uploaded files with interactive pagination
  - Filter by folder prefix
  - Shows file sizes and last modified timestamps
  - Interactive "Next →" button to load more results (20 files per page)
  - Uses AWS S3 continuation tokens for efficient large bucket navigation
- `search` - Find files whose name contains some text (case-insensitive), optionally under
  a folder prefix. S3 can only list by prefix, so this scans up to 10,000 names and shows
  up to 25 matches; the footer says whether the scan covered everything
- `info` - Get detailed file information
  - View file metadata (size, type, last modified, ETag)
  - Display public URL for sharing
  - Show custom S3 metadata if present
- `rename` - Rename files in S3
  - Updates file key/path
  - Returns new public URL
  - Uses copy+delete operation; the copy gets the Content-Type of the new name and stays
    public
  - Refuses to overwrite an existing file, to rename a file onto itself, or to rename a
    file that does not exist
- `delete` - Delete files with confirmation
  - Reports a missing file instead of asking for confirmation
  - Interactive button-based confirmation
  - 60-second timeout for safety (buttons left over from before a restart answer that the
    confirmation expired)
  - Prevents accidental deletion

**Share** (`/s3 share`)
- Upload and share files in one streamlined action
  - Upload file to S3
  - Post rich embed with file details in target channel
  - Automatic image preview for image files
  - Optional message/caption support
  - Target channel selection (defaults to current channel)
  - Optional folder organization
  - `overwrite:true` replaces a file with the same name, as in `upload`
  - Rate limited: 5 uploads per 10 minutes per user

**If Discord says "Missing interaction application command option"**: Discord itself
refused the command because your client sent it without the file (its upload had not
finished or failed). The `file` option is optional for that reason: the bot then answers
"No file received" instead. Try again, or use the message menu below.

**Upload to S3** (message menu: right-click a message, or long-press on mobile → Apps)
- Uploads the files attached to an already posted message (up to 5, the per-user upload
  limit), using the default folder; a name that is already taken gets a timestamp, never
  overwritten. Each file counts toward the 5-per-10-minutes limit
- Replies only to you with one line per file (URL, or why that file was refused)
- Auto-shares to IRC when `auto_share_to_irc` is on, like `upload`
- Takes no options, so it works when the `/s3` attachment option does not

**Status** (`/s3 status`)
- Display comprehensive S3 system status and configuration summary

**Requirements:**
- Administrator permissions required
- **Encryption key**: credentials are encrypted with `S3_CONFIG_ENCRYPTION_KEY`
  - If that is unset, the first `/s3 config set` generates a key and saves it to
    `<dbPath>.key` (mode 0600) on the bot host; it is never shown in Discord
  - Keep the key file (or the env var) with your database backups: without it, stored
    S3 credentials cannot be decrypted
  - Versions ≤ 1.3.9 stored the key inside the database; it is migrated to the key file
    and removed from the database on first start
- S3 bucket must exist and be accessible with provided credentials

#### `/irc-mentions [subcommand]`
Manage IRC-to-Discord mention notifications
- `status` - Show mention detection configuration
- `test <username> <message>` - Test mention detection
- `enable` - Enable mention detection
- `disable` - Disable mention detection

#### `/irc-status-notifications [subcommand]`
Manage IRC status notifications (join/leave/timeout)
- `status` - Show status notification configuration
- `channels` - Show configured notification channels
- `enable` - Enable status notifications
- `disable` - Disable status notifications
- `test <type>` - Send a test notification (join/leave/quit/kick/timeout)

### 🔍 **Information Commands**

#### `/irc-userinfo [subcommand]`
Get detailed information about IRC users
- `lookup <nick>` - Look up detailed information about a specific user
- `search [filters]` - Search for users by nick/hostname/realname/channel
- `stats` - Show IRC user tracking statistics

#### `/irc-channelinfo [subcommand]`
Get detailed information about IRC channels
- `info <channel>` - Get detailed information about a specific channel
- `users <channel>` - List all users in a channel with their modes
- `list` - List all tracked IRC channels

---

## 🛠️ Development & Deployment

### 🔧 Development Setup

```bash
# Clone the repository
git clone https://github.com/tribixbite/irc-disc.git
cd irc-disc

# Install dependencies
npm install

# Set up development environment
cp .env.example .env
# Edit .env with your configuration

# Start in development mode
npm run dev

# Run tests
npm test

# Run tests with coverage
npm run coverage
```

### ⚡ Bun Runtime Support

The bot supports both **Node.js** and **Bun** runtimes with automatic runtime detection.

**Why Use Bun:**
- **Faster SQLite**: Uses native `bun:sqlite` instead of compiled `sqlite3` module
- **Faster startup**: Bun's faster JavaScript engine
- **No compilation**: No need for node-gyp or native build tools
- **Better for Termux/Android**: Works around DNS resolution issues

**Installation with Bun:**
```bash
# Install Bun (if not already installed)
curl -fsSL https://bun.sh/install | bash

# Install dependencies with Bun
bun install

# Run the bot with Bun
bun dist/lib/cli.js --config config.json
```

**Runtime Detection:**
The bot automatically detects which runtime it's running under and uses the appropriate implementations:
- **SQLite Persistence**: `bun:sqlite` on Bun, `sqlite3` on Node.js
- **DNS Resolution**: `Bun.spawn(['ping'])` workaround for Termux/Android
- **Same API**: Identical behavior regardless of runtime

**Performance Comparison:**
| Feature | Node.js | Bun |
|---------|---------|-----|
| SQLite Access | Async (slower) | Synchronous (faster) |
| Startup Time | ~500ms | ~100ms |
| Compilation | Requires node-gyp | No compilation needed |
| Memory Usage | ~80MB | ~60MB |

**Note:** All features work identically on both runtimes. Choose based on your deployment environment and performance needs.

📚 **[Read detailed Bun documentation](docs/BUN_SUPPORT.md)** for architecture details, troubleshooting, and benchmarks.

### 🏗️ Building from Source

```bash
# Build TypeScript
npm run build

# Lint code
npm run lint

# Format code
npm run format

# Type checking
npm run typecheck
```

### 🐳 Docker Deployment

The repository's `Dockerfile` builds a Node 22 Alpine image. Config, database and the S3
key file live under `/data`; mount it as a volume.

```bash
docker build -t irc-disc .

# Reads /data/config.json
docker run -d --name irc-disc --restart unless-stopped \
  -v "$PWD/data:/data" -e DISCORD_TOKEN irc-disc

# Or pass the config through the environment instead of a file
docker run -d --name irc-disc --restart unless-stopped \
  -v "$PWD/data:/data" -e IRC_DISC_CONFIG="$(cat config.json)" irc-disc
```

```yaml
# docker-compose.yml
services:
  irc-disc:
    build: .
    restart: unless-stopped
    environment:
      - DISCORD_TOKEN=${DISCORD_TOKEN}
    volumes:
      - ./data:/data   # holds config.json, discord-irc.db and discord-irc.db.key
```

### 📱 Termux/Android Deployment

Run the bot directly on Android using Termux:

```bash
# Install Termux from F-Droid (not Google Play)
# Open Termux and install dependencies
pkg update && pkg upgrade
pkg install git

# Install Bun (recommended for Android/Termux)
curl -fsSL https://bun.sh/install | bash

# Clone and setup
git clone https://github.com/tribixbite/irc-disc.git
cd irc-disc
bun install
bun run build

# Run the bot
bun dist/lib/cli.js --config config.json
```

**Why Bun is recommended for Termux:**
- No node-gyp compilation issues (common on Android)
- Automatic DNS resolution workaround for Android networking quirks
- ~3x faster startup time
- Lower memory usage

### ☁️ Cloud Deployment

**Railway** is supported through `railway.json` (Dockerfile build, one replica, a volume
at `/data` required, config from the `IRC_DISC_CONFIG` variable). Step-by-step setup,
including the CLI commands: [RAILWAY_SETUP.md](RAILWAY_SETUP.md).

Any other host works the same way if it can run the Docker image (or Node 22+) with a
persistent disk for the SQLite database. Hosts with an ephemeral filesystem and no
volumes lose PM threads, message history and S3 settings on every restart.

---

## 🔍 Troubleshooting

### Common Issues

<details>
<summary><strong>🚫 Bot not connecting to Discord</strong></summary>

**Symptoms:** Bot appears offline, no response to commands

**Solutions:**
1. Verify Discord token is correct and not expired
2. Check bot permissions in Discord server
3. Ensure bot has necessary intents enabled
4. Review Discord application settings

```bash
# Test token validity
curl -H "Authorization: Bot YOUR_TOKEN" \
     https://discord.com/api/users/@me
```

</details>

<details>
<summary><strong>📡 IRC connection failures</strong></summary>

**Symptoms:** IRC connection timeouts, authentication errors

**Solutions:**
1. Verify IRC server hostname and port
2. Check if server requires SASL authentication
3. Ensure nickname is not already in use
4. Review IRC server connection logs

```json
{
  "server": "irc.libera.chat",
  "port": 6697,
  "secure": true,
  "sasl": {
    "username": "your_username",
    "password": "your_password"
  }
}
```

</details>

<details>
<summary><strong>💬 Messages not syncing</strong></summary>

**Symptoms:** Messages appear in one platform but not the other

**Solutions:**
1. Verify channel mapping configuration
2. Check bot permissions in both Discord and IRC
3. Review rate limiting settings
4. Examine bridge logs for errors

```bash
# Enable debug logging
LOG_LEVEL=debug npm start
```

</details>

### Debug Mode

Enable comprehensive logging for troubleshooting:

```json
{
  "logLevel": "debug",
  "debugChannels": ["#test-channel"],
  "enableRawLogging": true
}
```

---

## 💾 Database & Backup

### SQLite WAL Mode

The bot uses SQLite with Write-Ahead Logging (WAL) mode for improved concurrency and crash recovery. WAL mode provides significant benefits:

**Benefits:**
- Better write performance with concurrent reads
- Reduced risk of database corruption on crashes
- Automatic recovery from system failures
- Lower disk I/O for write operations

**Important Backup Considerations:**

When backing up the database, you **must** copy **all three files**:
```bash
discord-irc.db          # Main database file
discord-irc.db-wal      # Write-Ahead Log file
discord-irc.db-shm      # Shared memory file
```

**Backup Methods:**

1. **Safe backup (recommended):**
```bash
# Stop the bot first
systemctl stop irc-disc

# Copy all database files
cp discord-irc.db* /backup/location/

# Restart the bot
systemctl start irc-disc
```

2. **Hot backup (requires SQLite CLI):**
```bash
# Backup without stopping the bot
sqlite3 discord-irc.db ".backup /backup/location/discord-irc.db"
```

**Filesystem Requirements:**

WAL mode requires a filesystem that supports shared memory and file locking:
- ✅ ext4, XFS, Btrfs (Linux)
- ✅ APFS, HFS+ (macOS)
- ✅ NTFS (Windows)
- ⚠️ **NOT SUPPORTED:** Network filesystems (NFS, SMB/CIFS)
- ⚠️ **NOT SUPPORTED:** Some Docker volumes on older systems

If running in Docker or on a network filesystem, the bot will fall back to rollback journal mode automatically.

**Monitoring Database Health:**

```bash
# Check database integrity
sqlite3 discord-irc.db "PRAGMA integrity_check;"

# View WAL mode status
sqlite3 discord-irc.db "PRAGMA journal_mode;"

# Check database size and WAL file
ls -lh discord-irc.db*
```

### Database Cleanup Configuration

The bot automatically cleans up old data from the database to prevent unbounded growth. You can configure the retention periods for different data types:

**Configuration Options:**

```json
{
  "dbPath": "./discord-irc.db",
  "dbCleanupPMThreadDays": 7,
  "dbCleanupChannelUsersDays": 1
}
```

| Field | Type | Range | Default | Description |
|-------|------|-------|---------|-------------|
| `dbPath` | string | - | `./discord-irc.db` | Path to SQLite database file |
| `dbCleanupPMThreadDays` | number | 1-365 | 7 | Days to keep inactive PM thread mappings |
| `dbCleanupChannelUsersDays` | number | 0.001-365 | 1 | Days to keep channel user list cache |

**Cleanup Behavior:**

- **PM Thread Mappings**: Discord thread ID ↔ IRC nickname mappings for private messages
  - Default: Removed after 7 days of inactivity
  - Use case: Increase to 30-90 days for infrequent PM users

- **Channel User Lists**: Cached IRC channel user lists for slash commands
  - Default: Removed after 1 day to ensure freshness
  - Use case: Reduce to 0.25 (6 hours) for high-traffic channels to save memory

**Configuration Examples:**

```json
{
  // Long-term PM retention (90 days)
  "dbCleanupPMThreadDays": 90,

  // Aggressive channel cache cleanup (6 hours)
  "dbCleanupChannelUsersDays": 0.25,

  // Archival bot (1 year PM retention)
  "dbCleanupPMThreadDays": 365
}
```

**When to Adjust:**
- ⬆️ **Increase PM retention** if users have infrequent but important conversations
- ⬇️ **Decrease channel cache** if running on memory-constrained systems
- ⬇️ **Decrease channel cache** for high-traffic servers (10,000+ users)

---

## 🤝 Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) for details.

### 🛡️ Security

For security concerns, please email security@irc-disc.com instead of using GitHub issues.

### 📜 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

### 🙏 Acknowledgments

- Forked from [discord-irc](https://www.npmjs.com/package/discord-irc) by reactiflux
- Built with [discord.js](https://discord.js.org/) and [irc-upd](https://github.com/Throne3d/node-irc)
- Inspired by the IRC and Discord communities
- Special thanks to all contributors and maintainers

---

<div align="center">

**Made with ❤️ by the Discord-IRC Bridge team**

[⭐ Star us on GitHub](https://github.com/tribixbite/irc-disc) • [🐛 Report Issues](https://github.com/tribixbite/irc-disc/issues) • [💬 Join our Discord](https://discord.gg/your-server)

</div>