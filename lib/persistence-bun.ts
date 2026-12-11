/**
 * Bun persistence backend on the native `bun:sqlite` driver.
 *
 * SQL, schema, migrations and secret encryption come from `persistence-shared.ts` and are
 * identical to the node `sqlite3` backend (`persistence.ts`), so one database file works
 * under either runtime. bun:sqlite is synchronous; the async signatures exist only to
 * satisfy {@link IPersistence}. Because this module imports `bun:sqlite` at top level it
 * must only be loaded under Bun (see persistence-wrapper.ts).
 */
import { Database, type SQLQueryBindings } from 'bun:sqlite';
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

export type { ChannelUserData, IPersistence, PMThreadData, S3Config } from './persistence-types';

const DAY_MS = 24 * 60 * 60 * 1000;

/** bun:sqlite takes a mutable bindings array; ours are readonly by contract. */
function bind(params: readonly SqlParam[]): SQLQueryBindings[] {
  return [...params];
}

export class PersistenceService implements IPersistence {
  private db: Database | undefined;
  private readonly dbPath: string;
  private readonly cleanupPMThreadDays: number;
  private readonly cleanupChannelUsersDays: number;

  /** Promise adapter for the shared schema code; resolves synchronously-computed results. */
  private readonly sql: SqlExecutor = {
    // eslint-disable-next-line @typescript-eslint/require-await
    run: async (query, params = []) => {
      this.open().run(query, bind(params));
    },
    // eslint-disable-next-line @typescript-eslint/require-await
    get: async <T>(query: string, params: readonly SqlParam[] = []) =>
      (this.open().query(query).get(...bind(params)) as T | null) ?? undefined,
    // eslint-disable-next-line @typescript-eslint/require-await
    all: async <T>(query: string, params: readonly SqlParam[] = []) =>
      this.open().query(query).all(...bind(params)) as T[],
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

  /** The open database; throws a clear error if used before initialize(). */
  private open(): Database {
    if (!this.db) throw new Error('PersistenceService used before initialize()');
    return this.db;
  }

  async initialize(): Promise<void> {
    try {
      this.db = new Database(this.dbPath, { create: true });
    } catch (err) {
      logger.error('Failed to open database:', err);
      throw err;
    }
    logger.info(`Connected to SQLite database at ${this.dbPath} (Bun native)`);

    // Enable WAL mode for better concurrency
    try {
      this.db.run('PRAGMA journal_mode = WAL;');
      logger.info('SQLite WAL mode enabled for improved concurrency');
    } catch (walErr) {
      logger.warn('Failed to enable WAL mode, using default journal mode:', walErr);
    }

    await applySchema(this.sql);
  }

  /** Run one write statement, logging failures with `what` (no SQLITE_BUSY retry needed). */
  private write(what: string, query: string, params: readonly SqlParam[]): void {
    try {
      this.open().run(query, bind(params));
    } catch (err) {
      logger.error(`Failed to ${what}:`, err);
      throw err;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async savePMThread(ircNick: string, threadId: string, channelId: string): Promise<void> {
    this.write('save PM thread', SQL.savePMThread, [normalizeNick(ircNick), threadId, channelId, Date.now()]);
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

  // eslint-disable-next-line @typescript-eslint/require-await
  async updatePMThreadNick(oldNick: string, newNick: string): Promise<void> {
    this.write('update PM thread nick', SQL.updatePMThreadNick, [normalizeNick(newNick), Date.now(), normalizeNick(oldNick)]);
    logger.debug(`Updated PM thread nick: ${oldNick} -> ${newNick}`);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async deletePMThread(ircNick: string): Promise<void> {
    this.write('delete PM thread', SQL.deletePMThread, [normalizeNick(ircNick)]);
    logger.debug(`Deleted PM thread for: ${ircNick}`);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async saveChannelUsers(channel: string, users: Set<string>): Promise<void> {
    this.write('save channel users', SQL.saveChannelUsers, [normalizeChannel(channel), serializeChannelUsers(users), Date.now()]);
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

  // eslint-disable-next-line @typescript-eslint/require-await
  async saveMetric(key: string, value: string): Promise<void> {
    this.write('save metric', SQL.saveMetric, [key, value]);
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

  // eslint-disable-next-line @typescript-eslint/require-await
  async deleteMetric(key: string): Promise<void> {
    this.write('delete metric', SQL.deleteMetric, [key]);
  }

  async getLegacyEncryptionKey(): Promise<string | null> {
    return this.getMetric(LEGACY_S3_KEY_METRIC);
  }

  async deleteLegacyEncryptionKey(): Promise<void> {
    await this.deleteMetric(LEGACY_S3_KEY_METRIC);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async saveS3Config(config: S3Config): Promise<void> {
    this.write('save S3 config', SQL.saveS3Config, s3ConfigParams(config));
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

  // eslint-disable-next-line @typescript-eslint/require-await
  async deleteS3Config(guildId: string): Promise<void> {
    this.write('delete S3 config', SQL.deleteS3Config, [guildId]);
    logger.debug(`Deleted S3 config for guild: ${guildId}`);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async close(): Promise<void> {
    // Nothing to close if initialize() never ran (e.g. shutdown during startup)
    if (!this.db) return;
    this.db.close();
    this.db = undefined;
    logger.info('Database connection closed');
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async cleanup(): Promise<void> {
    const now = Date.now();
    this.write('clean up PM threads', SQL.cleanupPMThreads, [now - this.cleanupPMThreadDays * DAY_MS]);
    this.write('clean up channel users', SQL.cleanupChannelUsers, [now - this.cleanupChannelUsersDays * DAY_MS]);
    logger.debug(`Database cleanup completed (PM threads: ${this.cleanupPMThreadDays}d, Channel users: ${this.cleanupChannelUsersDays}d)`);
  }
}
