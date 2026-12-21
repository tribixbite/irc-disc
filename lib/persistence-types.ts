/**
 * Backend-neutral persistence contract.
 *
 * Two SQLite backends implement {@link IPersistence}: `persistence.ts` (node `sqlite3`) and
 * `persistence-bun.ts` (`bun:sqlite`). `persistence-wrapper.ts` picks one at runtime and
 * exposes it typed as this interface, so callers never depend on a concrete backend class.
 * Both backends share their SQL, schema, migrations and secret encryption through
 * `persistence-shared.ts`, so a database written by one is readable by the other.
 */

/** A persisted IRC-nick -> Discord PM thread mapping. */
export interface PMThreadData {
  /** IRC nickname, always stored lowercased. */
  ircNick: string;
  threadId: string;
  /** Parent channel of the thread. */
  channelId: string;
  /** Epoch milliseconds of the last save/rename. */
  lastActivity: number;
}

/** Shape of a channel's persisted user list (kept for API consumers; not stored as-is). */
export interface ChannelUserData {
  channel: string;
  users: string[];
  lastUpdated: number;
}

/** Per-guild S3 upload configuration. */
export interface S3Config {
  guildId: string;
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId: string;
  /** Decrypted value; only the AES-256-GCM ciphertext is stored. */
  secretAccessKey: string;
  keyPrefix?: string;
  publicUrlBase?: string;
  forcePathStyle: boolean;
  maxFileSizeMb: number;
  allowedRoles?: string[];
  /** Default subfolder for uploads. */
  defaultFolder?: string;
  /** Auto-share uploaded files to IRC. */
  autoShareToIRC: boolean;
  /** URL shortener prefix (e.g. "https://short.link/"). */
  urlShortenerPrefix?: string;
  /**
   * Accept `.html`/`.htm` uploads, served as `text/html` (`/s3 config allow_html`). Only
   * safe when the bucket's public origin hosts nothing else.
   */
  allowHtml: boolean;
  /**
   * Accept `.md`/`.markdown` uploads, served as UTF-8 plain text (`/s3 config allow_md`).
   */
  allowMarkdown: boolean;
  createdAt: number;
  updatedAt: number;
}

/**
 * Constructor signature shared by both backends.
 * @param dbPath SQLite file path, or `:memory:`.
 * @param cleanupPMThreadDays PM threads idle longer than this are removed by `cleanup()`.
 * @param cleanupChannelUsersDays Channel user lists older than this are removed by `cleanup()`.
 */
export type PersistenceConstructor = new (
  dbPath?: string,
  cleanupPMThreadDays?: number,
  cleanupChannelUsersDays?: number,
) => IPersistence;

/**
 * Everything the bot, slash commands, metrics, message sync and the S3 key store use.
 * Method semantics are identical across backends; see each implementation for details.
 */
export interface IPersistence {
  /** Open the database, enable WAL and create/migrate the schema. Call once before use. */
  initialize(): Promise<void>;
  /** Close the database; a no-op if `initialize()` never ran. */
  close(): Promise<void>;
  /** Delete idle PM threads and stale channel user lists (thresholds from the constructor). */
  cleanup(): Promise<void>;

  /** Insert or replace the thread for a nick and bump its activity time. */
  savePMThread(ircNick: string, threadId: string, channelId: string): Promise<void>;
  /** The thread for a nick (case-insensitive), or null. */
  getPMThread(ircNick: string): Promise<PMThreadData | null>;
  /** All mappings, lowercased nick -> thread id. */
  getAllPMThreads(): Promise<Map<string, string>>;
  /** Move a mapping to a new nick (IRC nick change). */
  updatePMThreadNick(oldNick: string, newNick: string): Promise<void>;
  deletePMThread(ircNick: string): Promise<void>;

  /** Replace the stored user list of an IRC channel (channel name is case-insensitive). */
  saveChannelUsers(channel: string, users: Set<string>): Promise<void>;
  /** A channel's stored users; an empty set when missing or unreadable. */
  getChannelUsers(channel: string): Promise<Set<string>>;
  /** All stored channel user lists keyed by lowercased channel; unreadable rows are skipped. */
  getAllChannelUsers(): Promise<Record<string, Set<string>>>;

  saveMetric(key: string, value: string): Promise<void>;
  getMetric(key: string): Promise<string | null>;
  deleteMetric(key: string): Promise<void>;

  /** The S3 key that versions <= 1.3.9 stored in the database (see s3-key-store.ts). */
  getLegacyEncryptionKey(): Promise<string | null>;
  /** Remove the legacy database copy of the S3 key once migrated. */
  deleteLegacyEncryptionKey(): Promise<void>;

  /** Store a guild's S3 config; throws if `S3_CONFIG_ENCRYPTION_KEY` is unset. */
  saveS3Config(config: S3Config): Promise<void>;
  /** A guild's S3 config with the secret decrypted, or null; throws on a missing/wrong key. */
  getS3Config(guildId: string): Promise<S3Config | null>;
  deleteS3Config(guildId: string): Promise<void>;
}
