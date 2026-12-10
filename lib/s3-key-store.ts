/**
 * Management of the key that encrypts per-guild S3 credentials at rest.
 *
 * The persistence layer encrypts `secret_access_key` with AES-256-GCM using the 64-hex-char
 * key in `process.env.S3_CONFIG_ENCRYPTION_KEY`. This module decides where that key comes
 * from, in order of precedence:
 *
 *  1. `S3_CONFIG_ENCRYPTION_KEY` already set by the operator (recommended);
 *  2. a key file beside the database (`<dbPath>.key`, mode 0600), written when
 *     `/s3 config set` first auto-generates a key;
 *  3. the legacy copy that versions <= 1.3.9 stored inside the database itself. Keeping the
 *     key next to the ciphertext meant any copy of the DB exposed every secret, so it is
 *     migrated to the key file and deleted from the database.
 *
 * In-memory databases (`:memory:`) never touch the filesystem: a generated key lives only
 * in the process environment for that run.
 */
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { logger } from './logger';

/** Environment variable the persistence layer reads the active key from. */
export const S3_KEY_ENV = 'S3_CONFIG_ENCRYPTION_KEY';

const KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

/** Minimal persistence surface needed to migrate a legacy database-stored key. */
export interface LegacyKeySource {
  getLegacyEncryptionKey(): Promise<string | null>;
  deleteLegacyEncryptionKey(): Promise<void>;
}

/** True for a 32-byte key encoded as 64 hex characters. */
export function isValidS3EncryptionKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** Path of the key file for a database path, or null for in-memory databases. */
export function keyFilePathFor(dbPath: string): string | null {
  return dbPath === ':memory:' || dbPath === '' ? null : `${dbPath}.key`;
}

/** Where the active key came from; reported in logs and in /s3 config replies. */
export type S3KeySource = 'env' | 'file' | 'legacy-db-migrated' | 'generated' | 'none';

export class S3KeyStore {
  private source: S3KeySource = 'none';

  constructor(private readonly keyFilePath: string | null) {}

  /** The key file location, if this store persists to disk. */
  get filePath(): string | null {
    return this.keyFilePath;
  }

  /** How the currently active key was obtained. */
  get keySource(): S3KeySource {
    return this.source;
  }

  /**
   * Resolve the active key at startup (env > key file > legacy DB copy) and publish it in
   * `process.env[S3_KEY_ENV]`. Never throws: a missing key only disables S3 configs.
   */
  async load(legacy: LegacyKeySource): Promise<void> {
    if (process.env[S3_KEY_ENV]) {
      this.source = 'env';
      if (!isValidS3EncryptionKey(process.env[S3_KEY_ENV])) {
        logger.warn(`${S3_KEY_ENV} is set but is not 64 hex characters; S3 configs will fail to decrypt`);
      }
      return;
    }

    try {
      const fileKey = await this.readKeyFile();
      if (fileKey) {
        process.env[S3_KEY_ENV] = fileKey;
        this.source = 'file';
        logger.info(`S3 encryption key loaded from ${this.keyFilePath}`);
        return;
      }

      const legacyKey = await legacy.getLegacyEncryptionKey();
      if (legacyKey && isValidS3EncryptionKey(legacyKey)) {
        process.env[S3_KEY_ENV] = legacyKey;
        this.source = 'legacy-db-migrated';
        if (this.keyFilePath) {
          await this.writeKeyFile(legacyKey);
          await legacy.deleteLegacyEncryptionKey();
          logger.info(`S3 encryption key migrated from the database to ${this.keyFilePath}`);
        }
      }
    } catch (error) {
      logger.error('Failed to load S3 encryption key:', error);
    }
  }

  /**
   * Return the active key, generating and persisting a new one if none exists. Used by
   * `/s3 config set`. Never replaces an existing key: rotating it would make every other
   * guild's stored credentials undecryptable.
   */
  async getOrCreate(): Promise<string> {
    const existing = process.env[S3_KEY_ENV];
    if (existing) return existing;

    const key = randomBytes(32).toString('hex');
    if (this.keyFilePath) await this.writeKeyFile(key);
    process.env[S3_KEY_ENV] = key;
    this.source = 'generated';
    logger.info(
      this.keyFilePath
        ? `Generated S3 encryption key and saved it to ${this.keyFilePath}`
        : 'Generated S3 encryption key (in-memory database: not persisted)'
    );
    return key;
  }

  private async readKeyFile(): Promise<string | null> {
    if (!this.keyFilePath) return null;
    let content: string;
    try {
      content = (await fs.readFile(this.keyFilePath, 'utf8')).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (!isValidS3EncryptionKey(content)) {
      throw new Error(`${this.keyFilePath} does not contain a 64-character hex key`);
    }
    return content;
  }

  private async writeKeyFile(key: string): Promise<void> {
    if (!this.keyFilePath) return;
    // 'wx' refuses to overwrite an existing file, so a key is never silently replaced.
    await fs.writeFile(this.keyFilePath, `${key}\n`, { mode: 0o600, flag: 'wx' });
  }
}
