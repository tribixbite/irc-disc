import { Database } from 'bun:sqlite';
import { logger } from './logger';

/** bot_metrics/metrics key under which <= 1.3.9 stored the S3 encryption key. */
const LEGACY_S3_KEY_METRIC = 's3_encryption_key';
import * as crypto from 'node:crypto';

export interface PMThreadData {
  ircNick: string;
  threadId: string;
  channelId: string;
  lastActivity: number;
}

export interface ChannelUserData {
  channel: string;
  users: string[];
  lastUpdated: number;
}

export interface S3Config {
  guildId: string;
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  keyPrefix?: string;
  publicUrlBase?: string;
  forcePathStyle: boolean;
  maxFileSizeMb: number;
  allowedRoles?: string[];
  defaultFolder?: string; // Default subfolder for uploads
  autoShareToIRC: boolean; // Auto-share uploaded files to IRC
  urlShortenerPrefix?: string; // URL shortener prefix (e.g., "https://short.link/")
  createdAt: number;
  updatedAt: number;
}

interface S3ConfigRow {
  guild_id: string;
  bucket: string;
  region: string;
  endpoint: string | null;
  access_key_id: string;
  secret_access_key_encrypted: string;
  key_prefix: string | null;
  public_url_base: string | null;
  force_path_style: number;
  max_file_size_mb: number;
  allowed_roles: string | null;
  default_folder: string | null;
  auto_share_to_irc: number; // SQLite boolean (0 or 1)
  url_shortener_prefix: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Encrypt a secret using AES-256-GCM
 * @param plaintext The secret to encrypt
 * @param key 32-byte hex-encoded encryption key from S3_CONFIG_ENCRYPTION_KEY env var
 * @returns Encrypted string in format: iv:ciphertext:authTag
 */
function encryptSecret(plaintext: string, key: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${encrypted}:${authTag}`;
}

/**
 * Decrypt a secret using AES-256-GCM
 * @param encrypted Encrypted string in format: iv:ciphertext:authTag
 * @param key 32-byte hex-encoded encryption key from S3_CONFIG_ENCRYPTION_KEY env var
 * @returns Decrypted plaintext secret
 */
function decryptSecret(encrypted: string, key: string): string {
  const [ivHex, ciphertext, authTagHex] = encrypted.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/**
 * Bun-native SQLite persistence service using Bun.Database
 * This is a drop-in replacement for the sqlite3-based PersistenceService
 * with identical API but using Bun's native, faster SQLite implementation
 */
export class PersistenceService {
  private db!: Database;
  private dbPath: string;
  private cleanupPMThreadDays: number;
  private cleanupChannelUsersDays: number;

  constructor(
    dbPath: string = './discord-irc.db',
    cleanupPMThreadDays: number = 7,
    cleanupChannelUsersDays: number = 1
  ) {
    this.dbPath = dbPath;
    this.cleanupPMThreadDays = cleanupPMThreadDays;
    this.cleanupChannelUsersDays = cleanupChannelUsersDays;
  }

  async initialize(): Promise<void> {
    try {
      // Bun's Database constructor is synchronous and fast
      this.db = new Database(this.dbPath, { create: true });

      logger.info(`Connected to SQLite database at ${this.dbPath} (Bun native)`);

      // Enable WAL mode for better concurrency
      try {
        this.db.run('PRAGMA journal_mode = WAL;');
        logger.info('SQLite WAL mode enabled for improved concurrency');
      } catch (walErr) {
        logger.warn('Failed to enable WAL mode, using default journal mode:', walErr);
      }

      // Create tables
      await this.createTables();
    } catch (err) {
      logger.error('Failed to open database:', err);
      throw err;
    }
  }

  /**
   * Bun's Database API is synchronous and doesn't have SQLITE_BUSY issues
   * like the async sqlite3 library, so this is a simple wrapper for API compatibility
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  private async writeWithRetry<T>(
    operation: () => T,
    _maxRetries: number = 5,
    _baseDelay: number = 50
  ): Promise<T> {
    // Bun's SQLite is synchronous and handles locking internally
    return operation();
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async createTables(): Promise<void> {
    const queries = [
      `CREATE TABLE IF NOT EXISTS pm_threads (
        irc_nick TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        last_activity INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS channel_users (
        channel TEXT PRIMARY KEY,
        users TEXT NOT NULL,
        last_updated INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS message_mappings (
        discord_message_id TEXT PRIMARY KEY,
        irc_channel TEXT NOT NULL,
        irc_message TEXT NOT NULL,
        sender_nickname TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      )`,
      // Same table name and shape as the node backend, so one database works under both
      `CREATE TABLE IF NOT EXISTS bot_metrics (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER DEFAULT (strftime('%s', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS guild_s3_configs (
        guild_id TEXT PRIMARY KEY,
        bucket TEXT NOT NULL,
        region TEXT NOT NULL,
        endpoint TEXT,
        access_key_id TEXT NOT NULL,
        secret_access_key_encrypted TEXT NOT NULL,
        key_prefix TEXT,
        public_url_base TEXT,
        force_path_style INTEGER NOT NULL DEFAULT 0,
        max_file_size_mb INTEGER NOT NULL DEFAULT 10,
        allowed_roles TEXT,
        default_folder TEXT,
        auto_share_to_irc INTEGER DEFAULT 0,
        url_shortener_prefix TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`
    ];

    for (const query of queries) {
      this.db.run(query);
    }

    // Migration: Add new S3 columns if they don't exist (v1.2.6)
    this.migrateS3Columns();
    this.migrateLegacyMetricsTable();
  }

  /**
   * Migration helper: Add new S3 config columns if they don't exist
   * SQLite doesn't support "ADD COLUMN IF NOT EXISTS", so we need to check first
   */
  private migrateS3Columns(): void {
    try {
      // Check if default_folder column exists
      const tableInfo = this.db.query<{ name: string }, []>(
        'PRAGMA table_info(guild_s3_configs)'
      ).all();

      const columnNames = tableInfo.map(col => col.name);

      // Add missing columns
      const migrations: string[] = [];
      if (!columnNames.includes('default_folder')) {
        migrations.push('ALTER TABLE guild_s3_configs ADD COLUMN default_folder TEXT');
      }
      if (!columnNames.includes('auto_share_to_irc')) {
        migrations.push('ALTER TABLE guild_s3_configs ADD COLUMN auto_share_to_irc INTEGER DEFAULT 0');
      }
      if (!columnNames.includes('url_shortener_prefix')) {
        migrations.push('ALTER TABLE guild_s3_configs ADD COLUMN url_shortener_prefix TEXT');
      }

      for (const migration of migrations) {
        this.db.run(migration);
        logger.info(`Migration applied: ${migration}`);
      }

      if (migrations.length > 0) {
        logger.info(`S3 table migration completed: ${migrations.length} columns added`);
      }
    } catch {
      // If table doesn't exist yet, that's fine - it will be created with all columns
      logger.debug('S3 migration check skipped (table may not exist yet)');
    }
  }

  // PM Thread Management
  async savePMThread(ircNick: string, threadId: string, channelId: string): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run(
        'INSERT OR REPLACE INTO pm_threads (irc_nick, thread_id, channel_id, last_activity) VALUES (?, ?, ?, ?)',
        [ircNick.toLowerCase(), threadId, channelId, Date.now()]
      );
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getPMThread(ircNick: string): Promise<PMThreadData | null> {
    const row = this.db.query<PMThreadData, [string]>(
      'SELECT irc_nick as ircNick, thread_id as threadId, channel_id as channelId, last_activity as lastActivity FROM pm_threads WHERE irc_nick = ?'
    ).get(ircNick.toLowerCase());

    return row || null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getAllPMThreads(): Promise<Map<string, string>> {
    const rows = this.db.query<{ ircNick: string; threadId: string }, []>(
      'SELECT irc_nick as ircNick, thread_id as threadId FROM pm_threads'
    ).all();

    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.ircNick, row.threadId);
    }
    return map;
  }

  async updatePMThreadNick(oldNick: string, newNick: string): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run(
        'UPDATE pm_threads SET irc_nick = ?, last_activity = ? WHERE irc_nick = ?',
        [newNick.toLowerCase(), Date.now(), oldNick.toLowerCase()]
      );
    });
  }

  // Channel Users Management
  async saveChannelUsers(channel: string, users: Set<string>): Promise<void> {
    return this.writeWithRetry(() => {
      const usersJson = JSON.stringify(Array.from(users));
      this.db.run(
        'INSERT OR REPLACE INTO channel_users (channel, users, last_updated) VALUES (?, ?, ?)',
        [channel.toLowerCase(), usersJson, Date.now()]
      );
    });
  }

  // Same return types and error semantics as the node backend: Sets, and an unreadable
  // row is skipped (logged) rather than aborting startup.
  // eslint-disable-next-line @typescript-eslint/require-await
  async getChannelUsers(channel: string): Promise<Set<string>> {
    try {
      const row = this.db.query<{ users: string }, [string]>(
        'SELECT users FROM channel_users WHERE channel = ?'
      ).get(channel.toLowerCase());
      return row ? new Set(JSON.parse(row.users) as string[]) : new Set();
    } catch (error) {
      logger.error(`Failed to read channel users for ${channel}:`, error);
      return new Set();
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getAllChannelUsers(): Promise<Record<string, Set<string>>> {
    const result: Record<string, Set<string>> = {};
    let rows: Array<{ channel: string; users: string }>;
    try {
      rows = this.db.query<{ channel: string; users: string }, []>(
        'SELECT channel, users FROM channel_users'
      ).all();
    } catch (error) {
      logger.error('Failed to read channel users:', error);
      return result;
    }
    for (const row of rows) {
      try {
        result[row.channel] = new Set(JSON.parse(row.users) as string[]);
      } catch (error) {
        logger.warn(`Skipping unreadable channel users row for ${row.channel}:`, error);
      }
    }
    return result;
  }

  // Message Mapping (for edit/delete tracking)
  async saveMessageMapping(
    discordMessageId: string,
    ircChannel: string,
    ircMessage: string,
    senderNickname: string
  ): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run(
        'INSERT OR REPLACE INTO message_mappings (discord_message_id, irc_channel, irc_message, sender_nickname, timestamp) VALUES (?, ?, ?, ?, ?)',
        [discordMessageId, ircChannel, ircMessage, senderNickname, Date.now()]
      );
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getMessageMapping(discordMessageId: string): Promise<{
    ircChannel: string;
    ircMessage: string;
    senderNickname: string;
  } | null> {
    const row = this.db.query<{
      irc_channel: string;
      irc_message: string;
      sender_nickname: string;
    }, [string]>(
      'SELECT irc_channel, irc_message, sender_nickname FROM message_mappings WHERE discord_message_id = ?'
    ).get(discordMessageId);

    if (!row) return null;

    return {
      ircChannel: row.irc_channel,
      ircMessage: row.irc_message,
      senderNickname: row.sender_nickname
    };
  }

  async deleteMessageMapping(discordMessageId: string): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run('DELETE FROM message_mappings WHERE discord_message_id = ?', [discordMessageId]);
    });
  }

  /**
   * Versions <= 1.3.9 of this backend stored metrics in a `metrics` table while the node
   * backend used `bot_metrics`, so switching runtimes lost metrics, message-sync history and
   * the legacy S3 key. Fold the old table into bot_metrics (existing keys win) and drop it.
   */
  private migrateLegacyMetricsTable(): void {
    const legacy = this.db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metrics'"
    ).get();
    if (!legacy) return;
    this.db.run('INSERT OR IGNORE INTO bot_metrics (key, value, updated_at) SELECT key, value, updated_at FROM metrics');
    this.db.run('DROP TABLE metrics');
    logger.info('Migrated legacy bun `metrics` table into `bot_metrics`');
  }

  // Metrics Storage
  async saveMetric(key: string, value: string): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run(
        'INSERT OR REPLACE INTO bot_metrics (key, value, updated_at) VALUES (?, ?, ?)',
        [key, value, Math.floor(Date.now() / 1000)]
      );
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getMetric(key: string): Promise<string | null> {
    const row = this.db.query<{ value: string }, [string]>(
      'SELECT value FROM bot_metrics WHERE key = ?'
    ).get(key);

    return row ? row.value : null;
  }

  async deleteMetric(key: string): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run('DELETE FROM bot_metrics WHERE key = ?', [key]);
    });
  }

  /**
   * Read the S3 encryption key that versions <= 1.3.9 stored in the database (beside the
   * ciphertext it protects). Only used to migrate it to the key file; see s3-key-store.ts.
   */
  async getLegacyEncryptionKey(): Promise<string | null> {
    return this.getMetric(LEGACY_S3_KEY_METRIC);
  }

  /** Remove the legacy database copy of the S3 encryption key once migrated. */
  async deleteLegacyEncryptionKey(): Promise<void> {
    await this.deleteMetric(LEGACY_S3_KEY_METRIC);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getAllMetrics(): Promise<Record<string, string>> {
    const rows = this.db.query<{ key: string; value: string }, []>(
      'SELECT key, value FROM bot_metrics'
    ).all();

    const result: Record<string, string> = {};
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result;
  }

  /**
   * Delete PM thread mapping for a specific IRC nick
   */
  async deletePMThread(ircNick: string): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run('DELETE FROM pm_threads WHERE irc_nick = ?', [ircNick.toLowerCase()]);
    });
  }

  /**
   * Cleanup old data from the database
   * - Removes PM threads inactive for more than configured days (default: 7 days)
   * - Removes channel user data older than configured days (default: 1 day)
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async cleanup(): Promise<void> {
    const pmThreadCutoff = Date.now() - (this.cleanupPMThreadDays * 24 * 60 * 60 * 1000);
    const channelUsersCutoff = Date.now() - (this.cleanupChannelUsersDays * 24 * 60 * 60 * 1000);

    // Bun's synchronous API wrapped for API compatibility
    this.db.run('DELETE FROM pm_threads WHERE last_activity < ?', [pmThreadCutoff]);
    this.db.run('DELETE FROM channel_users WHERE last_updated < ?', [channelUsersCutoff]);

    logger.debug(`Database cleanup completed (PM threads: ${this.cleanupPMThreadDays}d, Channel users: ${this.cleanupChannelUsersDays}d)`);
  }

  /**
   * Save S3 configuration for a guild
   * Encrypts the secret access key before storing
   */
  async saveS3Config(config: S3Config): Promise<void> {
    const encryptionKey = process.env.S3_CONFIG_ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new Error('S3_CONFIG_ENCRYPTION_KEY environment variable not set');
    }

    const now = Date.now();
    const encryptedSecret = encryptSecret(config.secretAccessKey, encryptionKey);
    const allowedRolesJson = config.allowedRoles ? JSON.stringify(config.allowedRoles) : null;

    return this.writeWithRetry(() => {
      this.db.run(`
        INSERT OR REPLACE INTO guild_s3_configs
        (guild_id, bucket, region, endpoint, access_key_id, secret_access_key_encrypted,
         key_prefix, public_url_base, force_path_style, max_file_size_mb, allowed_roles,
         default_folder, auto_share_to_irc, url_shortener_prefix,
         created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                COALESCE((SELECT created_at FROM guild_s3_configs WHERE guild_id = ?), ?), ?)
      `, [
        config.guildId,
        config.bucket,
        config.region,
        config.endpoint || null,
        config.accessKeyId,
        encryptedSecret,
        config.keyPrefix || null,
        config.publicUrlBase || null,
        config.forcePathStyle ? 1 : 0,
        config.maxFileSizeMb,
        allowedRolesJson,
        config.defaultFolder || null,
        config.autoShareToIRC ? 1 : 0,
        config.urlShortenerPrefix || null,
        config.guildId, // for COALESCE
        now, // created_at if new
        now  // updated_at always
      ]);
      logger.debug(`Saved S3 config for guild: ${config.guildId}`);
    });
  }

  /**
   * Get S3 configuration for a guild
   * Decrypts the secret access key before returning
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async getS3Config(guildId: string): Promise<S3Config | null> {
    const encryptionKey = process.env.S3_CONFIG_ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new Error('S3_CONFIG_ENCRYPTION_KEY environment variable not set');
    }

    const row = this.db.query<S3ConfigRow, [string]>(`
      SELECT * FROM guild_s3_configs WHERE guild_id = ?
    `).get(guildId);

    if (!row) {
      return null;
    }

    try {
      const secretAccessKey = decryptSecret(row.secret_access_key_encrypted, encryptionKey);
      const allowedRoles = row.allowed_roles ? JSON.parse(row.allowed_roles) : undefined;

      return {
        guildId: row.guild_id,
        bucket: row.bucket,
        region: row.region,
        endpoint: row.endpoint || undefined,
        accessKeyId: row.access_key_id,
        secretAccessKey,
        keyPrefix: row.key_prefix || undefined,
        publicUrlBase: row.public_url_base || undefined,
        forcePathStyle: row.force_path_style === 1,
        maxFileSizeMb: row.max_file_size_mb,
        allowedRoles,
        defaultFolder: row.default_folder || undefined,
        autoShareToIRC: row.auto_share_to_irc === 1,
        urlShortenerPrefix: row.url_shortener_prefix || undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    } catch (decryptError) {
      logger.error('Failed to decrypt S3 config:', decryptError);
      throw decryptError instanceof Error ? decryptError : new Error(String(decryptError));
    }
  }

  /**
   * Delete S3 configuration for a guild
   */
  async deleteS3Config(guildId: string): Promise<void> {
    return this.writeWithRetry(() => {
      this.db.run(`
        DELETE FROM guild_s3_configs WHERE guild_id = ?
      `, [guildId]);
      logger.debug(`Deleted S3 config for guild: ${guildId}`);
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      logger.info('Closed SQLite database connection');
    }
  }

  /**
   * Destroy/cleanup method for compatibility
   */
  destroy(): void {
    void this.close();
  }
}
