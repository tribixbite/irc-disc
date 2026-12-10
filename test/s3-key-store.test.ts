import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { S3KeyStore, S3_KEY_ENV, isValidS3EncryptionKey, keyFilePathFor } from '../lib/s3-key-store';

vi.mock('../lib/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const KEY_A = 'a'.repeat(64);

const legacySource = (key: string | null) => ({
  getLegacyEncryptionKey: vi.fn().mockResolvedValue(key),
  deleteLegacyEncryptionKey: vi.fn().mockResolvedValue(undefined),
});

describe('S3KeyStore', () => {
  let dir: string;
  let keyFile: string;

  beforeEach(() => {
    delete process.env[S3_KEY_ENV];
    dir = mkdtempSync(join(tmpdir(), 's3-key-store-'));
    keyFile = join(dir, 'bridge.db.key');
  });

  afterEach(() => {
    delete process.env[S3_KEY_ENV];
    rmSync(dir, { recursive: true, force: true });
  });

  it('derives the key file path from the database path', () => {
    expect(keyFilePathFor('/data/bridge.db')).toBe('/data/bridge.db.key');
    expect(keyFilePathFor(':memory:')).toBeNull();
  });

  it('validates key format', () => {
    expect(isValidS3EncryptionKey(KEY_A)).toBe(true);
    expect(isValidS3EncryptionKey('abc')).toBe(false);
    expect(isValidS3EncryptionKey('z'.repeat(64))).toBe(false);
  });

  it('prefers an operator-provided environment key over everything else', async () => {
    process.env[S3_KEY_ENV] = KEY_A;
    writeFileSync(keyFile, 'b'.repeat(64));
    const legacy = legacySource('c'.repeat(64));
    const store = new S3KeyStore(keyFile);

    await store.load(legacy);

    expect(process.env[S3_KEY_ENV]).toBe(KEY_A);
    expect(store.keySource).toBe('env');
    expect(legacy.getLegacyEncryptionKey).not.toHaveBeenCalled();
  });

  it('loads the key file when no environment key is set', async () => {
    writeFileSync(keyFile, `${KEY_A}\n`);
    const store = new S3KeyStore(keyFile);

    await store.load(legacySource(null));

    expect(process.env[S3_KEY_ENV]).toBe(KEY_A);
    expect(store.keySource).toBe('file');
  });

  it('migrates a legacy database key to a 0600 key file and deletes the DB copy', async () => {
    const legacy = legacySource(KEY_A);
    const store = new S3KeyStore(keyFile);

    await store.load(legacy);

    expect(process.env[S3_KEY_ENV]).toBe(KEY_A);
    expect(readFileSync(keyFile, 'utf8').trim()).toBe(KEY_A);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(legacy.deleteLegacyEncryptionKey).toHaveBeenCalledOnce();
    expect(store.keySource).toBe('legacy-db-migrated');
  });

  it('generates and persists a key once, then reuses it', async () => {
    const store = new S3KeyStore(keyFile);

    const first = await store.getOrCreate();
    const second = await store.getOrCreate();

    expect(isValidS3EncryptionKey(first)).toBe(true);
    expect(second).toBe(first);
    expect(readFileSync(keyFile, 'utf8').trim()).toBe(first);
  });

  it('keeps generated keys in memory only for in-memory databases', async () => {
    const store = new S3KeyStore(null);
    const key = await store.getOrCreate();
    expect(process.env[S3_KEY_ENV]).toBe(key);
    expect(store.filePath).toBeNull();
  });
});
