/**
 * SQL, schema, migrations, row mapping and secret encryption shared by both persistence
 * backends (`persistence.ts` on node `sqlite3`, `persistence-bun.ts` on `bun:sqlite`).
 *
 * Everything that determines the on-disk format lives here so the two backends cannot drift:
 * a database created or migrated by one must open unchanged under the other. The backends
 * only differ in how they execute a statement, which they expose through {@link SqlExecutor}.
 */
import * as crypto from 'node:crypto';
import { logger } from './logger';
import type { PMThreadData, S3Config } from './persistence-types';
import { S3_KEY_ENV } from './s3-key-store';

/** bot_metrics key under which <= 1.3.9 stored the S3 encryption key. */
export const LEGACY_S3_KEY_METRIC = 's3_encryption_key';

// ---------------------------------------------------------------------------------------
// Statement execution
// ---------------------------------------------------------------------------------------

/** A value bindable to a `?` placeholder. */
export type SqlParam = string | number | null;

/**
 * Minimal promise-based statement runner each backend provides, so schema creation and
 * migrations are implemented once in {@link applySchema}.
 */
export interface SqlExecutor {
  /** Execute a statement that returns no rows. */
  run(sql: string, params?: readonly SqlParam[]): Promise<void>;
  /** Execute a query and return the first row, or undefined. */
  get<T>(sql: string, params?: readonly SqlParam[]): Promise<T | undefined>;
  /** Execute a query and return every row. */
  all<T>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
}

// ---------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------

/**
 * Default `max_file_size_mb` for newly created tables. Matches the `/s3 config set` default
 * (slash-commands.ts: `max_file_size_mb` option, "1-500, default: 100"). Both backends always
 * bind the value on insert, so this column default only documents intent; existing tables
 * keep whatever default they were created with (25 on node, 10 on bun) because SQLite cannot
 * alter a column default in place.
 */
export const DEFAULT_MAX_FILE_SIZE_MB = 100;

/** CREATE statements run on every start; all are idempotent (`IF NOT EXISTS`). */
export const SCHEMA_STATEMENTS: readonly string[] = [
  // created_at is seconds since epoch. INSERT OR REPLACE deletes and re-inserts the row, so in
  // practice it records the latest save rather than the first one; nothing reads it today.
  `CREATE TABLE IF NOT EXISTS pm_threads (
    irc_nick TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    last_activity INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS channel_users (
    channel TEXT PRIMARY KEY,
    users TEXT NOT NULL,
    last_updated INTEGER NOT NULL
  )`,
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
    max_file_size_mb INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_FILE_SIZE_MB},
    allowed_roles TEXT,
    default_folder TEXT,
    auto_share_to_irc INTEGER DEFAULT 0,
    url_shortener_prefix TEXT,
    allow_html INTEGER NOT NULL DEFAULT 0,
    -- 1.7.0's Markdown opt-in; unused since every file type is accepted (kept: SQLite
    -- cannot drop a column on every supported version)
    allow_markdown INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

/** A column added after its table first shipped; applied when `PRAGMA table_info` lacks it. */
export interface ColumnMigration {
  table: string;
  column: string;
  /** The ALTER TABLE ... ADD COLUMN statement (SQLite has no ADD COLUMN IF NOT EXISTS). */
  add: string;
  /** Optional statement run right after `add` to fill the new column for existing rows. */
  backfill?: string;
}

/**
 * Column migrations, in order. ADD COLUMN only accepts constant defaults, so a column whose
 * CREATE TABLE default is an expression is added without one and backfilled instead.
 */
export const COLUMN_MIGRATIONS: readonly ColumnMigration[] = [
  // v1.2.6 S3 options
  { table: 'guild_s3_configs', column: 'default_folder', add: 'ALTER TABLE guild_s3_configs ADD COLUMN default_folder TEXT' },
  { table: 'guild_s3_configs', column: 'auto_share_to_irc', add: 'ALTER TABLE guild_s3_configs ADD COLUMN auto_share_to_irc INTEGER DEFAULT 0' },
  { table: 'guild_s3_configs', column: 'url_shortener_prefix', add: 'ALTER TABLE guild_s3_configs ADD COLUMN url_shortener_prefix TEXT' },
  // after 1.4.0: per-guild HTML opt-in (/s3 config allow_html)
  { table: 'guild_s3_configs', column: 'allow_html', add: 'ALTER TABLE guild_s3_configs ADD COLUMN allow_html INTEGER NOT NULL DEFAULT 0' },
  // after 1.6.1: per-guild Markdown opt-in (1.7.0 only; unused since, kept so every database has the same columns)
  { table: 'guild_s3_configs', column: 'allow_markdown', add: 'ALTER TABLE guild_s3_configs ADD COLUMN allow_markdown INTEGER NOT NULL DEFAULT 0' },
  // Bun-created databases (<= 1.4.x) lacked pm_threads.created_at; approximate it from the
  // last activity (ms -> s), the earliest time those rows are known to have existed.
  {
    table: 'pm_threads',
    column: 'created_at',
    add: 'ALTER TABLE pm_threads ADD COLUMN created_at INTEGER',
    backfill: 'UPDATE pm_threads SET created_at = last_activity / 1000 WHERE created_at IS NULL',
  },
];

/**
 * Create all tables and bring an existing database up to the current schema. Idempotent.
 * Errors propagate: a half-migrated schema must stop startup rather than fail at first write.
 */
export async function applySchema(db: SqlExecutor): Promise<void> {
  for (const statement of SCHEMA_STATEMENTS) {
    await db.run(statement);
  }

  // Read each table's columns once, then add whatever is missing.
  const columnsByTable = new Map<string, Set<string>>();
  for (const migration of COLUMN_MIGRATIONS) {
    let columns = columnsByTable.get(migration.table);
    if (!columns) {
      const info = await db.all<{ name: string }>(`PRAGMA table_info(${migration.table})`);
      columns = new Set(info.map((col) => col.name));
      columnsByTable.set(migration.table, columns);
    }
    if (columns.has(migration.column)) continue;

    await db.run(migration.add);
    if (migration.backfill) await db.run(migration.backfill);
    columns.add(migration.column);
    logger.info(`Migration applied: ${migration.add}`);
  }

  await migrateLegacyMetricsTable(db);
  logger.debug('Database tables created/verified');
}

/**
 * Versions <= 1.3.9 of the bun backend stored metrics in a `metrics` table while the node
 * backend used `bot_metrics`, so switching runtimes lost metrics, message-sync history and
 * the legacy S3 key. Fold the old table into bot_metrics (existing keys win) and drop it.
 * Runs under both backends so an old bun database opened under node is migrated too.
 */
async function migrateLegacyMetricsTable(db: SqlExecutor): Promise<void> {
  const legacy = await db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metrics'",
  );
  if (!legacy) return;
  await db.run('INSERT OR IGNORE INTO bot_metrics (key, value, updated_at) SELECT key, value, updated_at FROM metrics');
  await db.run('DROP TABLE metrics');
  logger.info('Migrated legacy bun `metrics` table into `bot_metrics`');
}

// ---------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------

/** Every data statement both backends execute. Placeholders are positional `?`. */
export const SQL = {
  savePMThread: 'INSERT OR REPLACE INTO pm_threads (irc_nick, thread_id, channel_id, last_activity) VALUES (?, ?, ?, ?)',
  getPMThread: 'SELECT irc_nick, thread_id, channel_id, last_activity FROM pm_threads WHERE irc_nick = ?',
  getAllPMThreads: 'SELECT irc_nick, thread_id FROM pm_threads',
  updatePMThreadNick: 'UPDATE pm_threads SET irc_nick = ?, last_activity = ? WHERE irc_nick = ?',
  deletePMThread: 'DELETE FROM pm_threads WHERE irc_nick = ?',

  saveChannelUsers: 'INSERT OR REPLACE INTO channel_users (channel, users, last_updated) VALUES (?, ?, ?)',
  getChannelUsers: 'SELECT users FROM channel_users WHERE channel = ?',
  getAllChannelUsers: 'SELECT channel, users FROM channel_users',

  // updated_at is left to the column default (seconds since epoch)
  saveMetric: 'INSERT OR REPLACE INTO bot_metrics (key, value) VALUES (?, ?)',
  getMetric: 'SELECT value FROM bot_metrics WHERE key = ?',
  deleteMetric: 'DELETE FROM bot_metrics WHERE key = ?',

  // created_at survives a replace via the COALESCE sub-select; see s3ConfigParams()
  saveS3Config: `INSERT OR REPLACE INTO guild_s3_configs
    (guild_id, bucket, region, endpoint, access_key_id, secret_access_key_encrypted,
     key_prefix, public_url_base, force_path_style, max_file_size_mb, allowed_roles,
     default_folder, auto_share_to_irc, url_shortener_prefix, allow_html,
     created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            COALESCE((SELECT created_at FROM guild_s3_configs WHERE guild_id = ?), ?), ?)`,
  getS3Config: 'SELECT * FROM guild_s3_configs WHERE guild_id = ?',
  deleteS3Config: 'DELETE FROM guild_s3_configs WHERE guild_id = ?',

  cleanupPMThreads: 'DELETE FROM pm_threads WHERE last_activity < ?',
  cleanupChannelUsers: 'DELETE FROM channel_users WHERE last_updated < ?',
} as const;

// ---------------------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------------------

/** pm_threads row as returned by {@link SQL.getPMThread}. */
export interface PMThreadRow {
  irc_nick: string;
  thread_id: string;
  channel_id: string;
  last_activity: number;
}

/** channel_users row as returned by {@link SQL.getAllChannelUsers}. */
export interface ChannelUsersRow {
  channel: string;
  /** JSON array of nicks. */
  users: string;
}

/** guild_s3_configs row as returned by {@link SQL.getS3Config}. */
export interface S3ConfigRow {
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
  /** SQLite boolean (0 or 1). */
  auto_share_to_irc: number;
  url_shortener_prefix: string | null;
  /** SQLite boolean (0 or 1). */
  allow_html: number;
  created_at: number;
  updated_at: number;
}

/** Nicks are case-insensitive on IRC; both keys of pm_threads are stored lowercased. */
export function normalizeNick(nick: string): string {
  return nick.toLowerCase();
}

/** Channel names are case-insensitive on IRC; the bot keys channel users by lowercase name. */
export function normalizeChannel(channel: string): string {
  return channel.toLowerCase();
}

export function pmThreadFromRow(row: PMThreadRow): PMThreadData {
  return {
    ircNick: row.irc_nick,
    threadId: row.thread_id,
    channelId: row.channel_id,
    lastActivity: row.last_activity,
  };
}

/** Parse a stored user list; throws on malformed JSON so callers can log and skip the row. */
export function parseChannelUsers(usersJson: string): Set<string> {
  const parsed: unknown = JSON.parse(usersJson);
  if (!Array.isArray(parsed)) throw new Error('channel_users.users is not a JSON array');
  return new Set(parsed.map(String));
}

/** Serialise a user set for channel_users.users. */
export function serializeChannelUsers(users: Set<string>): string {
  return JSON.stringify(Array.from(users));
}

/**
 * Bind parameters for {@link SQL.saveS3Config}. Encrypts the secret with the key from the
 * environment; throws if the key is unset.
 */
export function s3ConfigParams(config: S3Config, now: number = Date.now()): SqlParam[] {
  const encryptedSecret = encryptSecret(config.secretAccessKey, requireS3EncryptionKey());
  return [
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
    config.allowedRoles ? JSON.stringify(config.allowedRoles) : null,
    config.defaultFolder || null,
    config.autoShareToIRC ? 1 : 0,
    config.urlShortenerPrefix || null,
    config.allowHtml ? 1 : 0,
    config.guildId, // COALESCE sub-select: keep the original created_at on replace
    now, // created_at if the row is new
    now, // updated_at always
  ];
}

/** Map a guild_s3_configs row to an {@link S3Config}, decrypting the secret. */
export function s3ConfigFromRow(row: S3ConfigRow, encryptionKey: string): S3Config {
  return {
    guildId: row.guild_id,
    bucket: row.bucket,
    region: row.region,
    endpoint: row.endpoint || undefined,
    accessKeyId: row.access_key_id,
    secretAccessKey: decryptSecret(row.secret_access_key_encrypted, encryptionKey),
    keyPrefix: row.key_prefix || undefined,
    publicUrlBase: row.public_url_base || undefined,
    forcePathStyle: row.force_path_style === 1,
    maxFileSizeMb: row.max_file_size_mb,
    allowedRoles: row.allowed_roles ? (JSON.parse(row.allowed_roles) as string[]) : undefined,
    defaultFolder: row.default_folder || undefined,
    autoShareToIRC: row.auto_share_to_irc === 1,
    urlShortenerPrefix: row.url_shortener_prefix || undefined,
    allowHtml: row.allow_html === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------------------
// Secret encryption (on-disk format: hex(iv) ":" hex(ciphertext) ":" hex(authTag))
// ---------------------------------------------------------------------------------------

/** The active S3 encryption key, or throw (both backends refuse S3 I/O without it). */
export function requireS3EncryptionKey(): string {
  const key = process.env[S3_KEY_ENV];
  if (!key) {
    throw new Error(`${S3_KEY_ENV} environment variable not set`);
  }
  return key;
}

/**
 * Encrypt a secret with AES-256-GCM and a random 16-byte IV.
 * @param plaintext Secret to encrypt.
 * @param key 32-byte key encoded as 64 hex characters.
 * @returns `iv:ciphertext:authTag`, each part hex-encoded.
 */
export function encryptSecret(plaintext: string, key: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${encrypted}:${authTag}`;
}

/**
 * Decrypt a value produced by {@link encryptSecret}.
 * @param encrypted `iv:ciphertext:authTag`, each part hex-encoded.
 * @param key 32-byte key encoded as 64 hex characters.
 * @throws if the value is malformed, the key is wrong or the ciphertext was tampered with.
 */
export function decryptSecret(encrypted: string, key: string): string {
  const [ivHex, ciphertext, authTagHex] = encrypted.split(':');
  if (ivHex === undefined || ciphertext === undefined || authTagHex === undefined) {
    throw new Error('Malformed encrypted secret (expected iv:ciphertext:authTag)');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}
