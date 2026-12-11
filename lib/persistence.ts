/**
 * Node persistence backend on the `sqlite3` N-API addon.
 *
 * SQL, schema, migrations and secret encryption come from `persistence-shared.ts` and are
 * identical to the bun:sqlite backend (`persistence-bun.ts`); this file only adapts them to
 * sqlite3's callback API and retries writes that hit SQLITE_BUSY.
 */
// Type-only import: the sqlite3 native addon is loaded lazily in initialize() so this module
// can be imported (e.g. by persistence-wrapper.ts) under Bun, which uses bun:sqlite instead.
import type sqlite3 from 'sqlite3';
import { logger } from './logger';
import type { IPersistence, PMThreadData, S3Config } from './persistence-types';
import {
  LEGACY_S3_KEY_METRIC,
  SQL,
  applySchema,
  normalizeChannel,
  normalizeNick,
  parseChannelUsers,
  pmThreadFromRow,
  requireS3EncryptionKey,
  s3ConfigFromRow,
  s3ConfigParams,
  serializeChannelUsers,
  type ChannelUsersRow,
  type PMThreadRow,
  type S3ConfigRow,
  type SqlExecutor,
  type SqlParam,
} from './persistence-shared';

// Kept for existing importers of the data types from this module.
export type { ChannelUserData, IPersistence, PMThreadData, S3Config } from './persistence-types';

const DAY_MS = 24 * 60 * 60 * 1000;

export class PersistenceService implements IPersistence {
  private db!: sqlite3.Database;
  private readonly dbPath: string;
  private readonly cleanupPMThreadDays: number;
  private readonly cleanupChannelUsersDays: number;

  /** Promise adapter over the callback API, used by the shared schema code and below. */
  private readonly sql: SqlExecutor = {
    run: async (query, params = []) => new Promise<void>((resolve, reject) => {
      this.db.run(query, params, (err) => (err ? reject(err) : resolve()));
    }),
    get: async <T>(query: string, params: readonly SqlParam[] = []) => new Promise<T | undefined>((resolve, reject) => {
      this.db.get(query, params, (err, row: T | undefined) => (err ? reject(err) : resolve(row)));
    }),
    all: async <T>(query: string, params: readonly SqlParam[] = []) => new Promise<T[]>((resolve, reject) => {
      this.db.all(query, params, (err, rows: T[]) => (err ? reject(err) : resolve(rows ?? [])));
    }),
  };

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
    const { default: sqlite } = await import('sqlite3');
    await new Promise<void>((resolve, reject) => {
      this.db = new sqlite.Database(this.dbPath, (err) => {
        if (err) {
          logger.error('Failed to open database:', err);
          reject(err);
        } else {
          resolve();
        }
      });
    });
    logger.info(`Connected to SQLite database at ${this.dbPath}`);

    // Enable WAL mode for better concurrency and crash recovery
    // NOTE: WAL mode requires backup tools to copy both .db and .db-wal files
    // See README for backup considerations
    try {
      await this.sql.run('PRAGMA journal_mode = WAL;');
      logger.info('SQLite WAL mode enabled for improved concurrency');
    } catch (walErr) {
      logger.warn('Failed to enable WAL mode, using default journal mode:', walErr);
    }

    await applySchema(this.sql);
  }

  /**
   * Execute a write with automatic retry on SQLITE_BUSY, using exponential backoff with
   * jitter to reduce contention. (bun:sqlite is synchronous and needs no equivalent.)
   *
   * @param operation Function that performs the database write operation
   * @param maxRetries Maximum number of retry attempts (default: 5)
   * @param baseDelay Initial delay in milliseconds (default: 50ms)
   * @returns Promise that resolves when the operation succeeds
   */
  private async writeWithRetry<T>(
    operation: () => Promise<T>,
    maxRetries: number = 5,
    baseDelay: number = 50
  ): Promise<T> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error: unknown) {
        // Check if this is a SQLITE_BUSY error (SQLITE_BUSY = 5)
        const errorObj = error as { code?: string; errno?: number };
        const isBusyError = errorObj?.code === 'SQLITE_BUSY' || errorObj?.errno === 5;

        if (!isBusyError || attempt === maxRetries) {
          // Not a busy error or out of retries - throw the error
          throw error;
        }

        // Calculate exponential backoff with jitter
        const exponentialDelay = baseDelay * Math.pow(2, attempt);
        const jitter = Math.random() * 0.3 * exponentialDelay; // 30% jitter
        const delay = exponentialDelay + jitter;

        logger.debug(
          `SQLITE_BUSY error on attempt ${attempt + 1}/${maxRetries + 1}, ` +
          `retrying after ${Math.round(delay)}ms`
        );

        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }

    // This should never be reached due to the throw in the loop
    throw new Error('writeWithRetry: Unexpected code path');
  }

  /** Run one write statement with SQLITE_BUSY retry, logging failures with `what`. */
  private async write(what: string, query: string, params: readonly SqlParam[]): Promise<void> {
    try {
      await this.writeWithRetry(async () => this.sql.run(query, params));
    } catch (err) {
      logger.error(`Failed to ${what}:`, err);
      throw err;
    }
  }

  async savePMThread(ircNick: string, threadId: string, channelId: string): Promise<void> {
    await this.write('save PM thread', SQL.savePMThread, [normalizeNick(ircNick), threadId, channelId, Date.now()]);
    logger.debug(`Saved PM thread mapping: ${ircNick} -> ${threadId}`);
  }

  /** Read errors are logged and reported as "no thread", so a lookup never breaks a PM. */
  async getPMThread(ircNick: string): Promise<PMThreadData | null> {
    try {
      const row = await this.sql.get<PMThreadRow>(SQL.getPMThread, [normalizeNick(ircNick)]);
      return row ? pmThreadFromRow(row) : null;
    } catch (err) {
      logger.error('Failed to get PM thread:', err);
      return null;
    }
  }

  async getAllPMThreads(): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    try {
      const rows = await this.sql.all<Pick<PMThreadRow, 'irc_nick' | 'thread_id'>>(SQL.getAllPMThreads);
      for (const row of rows) {
        result.set(row.irc_nick, row.thread_id);
      }
      logger.debug(`Loaded ${result.size} PM thread mappings from database`);
    } catch (err) {
      logger.error('Failed to load PM threads:', err);
    }
    return result;
  }

  async updatePMThreadNick(oldNick: string, newNick: string): Promise<void> {
    await this.write('update PM thread nick', SQL.updatePMThreadNick, [normalizeNick(newNick), Date.now(), normalizeNick(oldNick)]);
    logger.debug(`Updated PM thread nick: ${oldNick} -> ${newNick}`);
  }

  async deletePMThread(ircNick: string): Promise<void> {
    await this.write('delete PM thread', SQL.deletePMThread, [normalizeNick(ircNick)]);
    logger.debug(`Deleted PM thread for: ${ircNick}`);
  }

  async saveChannelUsers(channel: string, users: Set<string>): Promise<void> {
    await this.write('save channel users', SQL.saveChannelUsers, [normalizeChannel(channel), serializeChannelUsers(users), Date.now()]);
    logger.debug(`Saved ${users.size} users for channel ${channel}`);
  }

  async getChannelUsers(channel: string): Promise<Set<string>> {
    try {
      const row = await this.sql.get<Pick<ChannelUsersRow, 'users'>>(SQL.getChannelUsers, [normalizeChannel(channel)]);
      return row ? parseChannelUsers(row.users) : new Set();
    } catch (err) {
      logger.error(`Failed to read channel users for ${channel}:`, err);
      return new Set();
    }
  }

  async getAllChannelUsers(): Promise<Record<string, Set<string>>> {
    const result: Record<string, Set<string>> = {};
    let rows: ChannelUsersRow[];
    try {
      rows = await this.sql.all<ChannelUsersRow>(SQL.getAllChannelUsers);
    } catch (err) {
      logger.error('Failed to load channel users:', err);
      return result;
    }
    for (const row of rows) {
      try {
        result[row.channel] = parseChannelUsers(row.users);
      } catch (parseErr) {
        logger.warn(`Skipping unreadable channel users row for ${row.channel}:`, parseErr);
      }
    }
    logger.debug(`Loaded channel users for ${Object.keys(result).length} channels`);
    return result;
  }

  async saveMetric(key: string, value: string): Promise<void> {
    await this.write('save metric', SQL.saveMetric, [key, value]);
  }

  /** Read errors are logged and reported as "unset". */
  async getMetric(key: string): Promise<string | null> {
    try {
      const row = await this.sql.get<{ value: string }>(SQL.getMetric, [key]);
      return row ? row.value : null;
    } catch (err) {
      logger.error('Failed to get metric:', err);
      return null;
    }
  }

  async deleteMetric(key: string): Promise<void> {
    await this.write('delete metric', SQL.deleteMetric, [key]);
  }

  async getLegacyEncryptionKey(): Promise<string | null> {
    return this.getMetric(LEGACY_S3_KEY_METRIC);
  }

  async deleteLegacyEncryptionKey(): Promise<void> {
    await this.deleteMetric(LEGACY_S3_KEY_METRIC);
  }

  async saveS3Config(config: S3Config): Promise<void> {
    // Built outside the retry loop: throws immediately when the key is unset
    const params = s3ConfigParams(config);
    await this.write('save S3 config', SQL.saveS3Config, params);
    logger.debug(`Saved S3 config for guild: ${config.guildId}`);
  }

  async getS3Config(guildId: string): Promise<S3Config | null> {
    const encryptionKey = requireS3EncryptionKey();
    let row: S3ConfigRow | undefined;
    try {
      row = await this.sql.get<S3ConfigRow>(SQL.getS3Config, [guildId]);
    } catch (err) {
      logger.error('Failed to get S3 config:', err);
      throw err;
    }
    if (!row) return null;
    try {
      return s3ConfigFromRow(row, encryptionKey);
    } catch (decryptError) {
      logger.error('Failed to decrypt S3 config:', decryptError);
      throw decryptError instanceof Error ? decryptError : new Error(String(decryptError));
    }
  }

  async deleteS3Config(guildId: string): Promise<void> {
    await this.write('delete S3 config', SQL.deleteS3Config, [guildId]);
    logger.debug(`Deleted S3 config for guild: ${guildId}`);
  }

  async close(): Promise<void> {
    // Nothing to close if initialize() never ran (e.g. shutdown during startup)
    if (!this.db) return;
    return new Promise((resolve) => {
      this.db.close((err) => {
        if (err) {
          logger.error('Error closing database:', err);
        } else {
          logger.info('Database connection closed');
        }
        resolve();
      });
    });
  }

  async cleanup(): Promise<void> {
    const now = Date.now();
    await this.write('clean up PM threads', SQL.cleanupPMThreads, [now - this.cleanupPMThreadDays * DAY_MS]);
    await this.write('clean up channel users', SQL.cleanupChannelUsers, [now - this.cleanupChannelUsersDays * DAY_MS]);
    logger.debug(`Database cleanup completed (PM threads: ${this.cleanupPMThreadDays}d, Channel users: ${this.cleanupChannelUsersDays}d)`);
  }
}
