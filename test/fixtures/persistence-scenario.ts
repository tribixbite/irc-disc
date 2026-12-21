/**
 * Backend-neutral persistence scenario, run against the node backend by
 * test/persistence.test.ts and against the bun backend by persistence-bun-runner.ts
 * (spawned under `bun`). Both produce a {@link ScenarioResult}; the test asserts the two are
 * identical, which covers API behaviour, the created schema and legacy-database migration.
 */
import path from 'node:path';
import type { IPersistence } from '../../lib/persistence-types';

/** Raw driver access, for seeding a legacy database and dumping the resulting schema. */
export interface RawDb {
  exec(sql: string): Promise<void>;
  all<T>(sql: string): Promise<T[]>;
  close(): Promise<void>;
}

export type PersistenceFactory = (dbPath: string) => IPersistence;
export type RawOpener = (dbPath: string) => Promise<RawDb>;

/** Fixed test key (64 hex chars) used for every S3 secret in the scenario. */
export const TEST_S3_KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

/**
 * Golden vector: "legacy-secret-value" encrypted with {@link TEST_S3_KEY} by the
 * pre-refactor encryptSecret() (AES-256-GCM, hex iv:ciphertext:authTag). Decrypting it proves
 * values already stored on disk still work.
 */
export const GOLDEN_CIPHERTEXT =
  '0f0e0d0c0b0a09080706050403020100:8fe3df0129ee9b0a309ad3ec08edea50c88000:416f67002730aeb1e5141ab11087d29e';

/**
 * A database as the bun backend created it up to 1.4.x: pm_threads without created_at, the
 * unused message_mappings table, guild_s3_configs with DEFAULT 10, and (<= 1.3.9) metrics in
 * a `metrics` table instead of `bot_metrics`.
 */
const LEGACY_BUN_DB = `
  CREATE TABLE pm_threads (irc_nick TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
    channel_id TEXT NOT NULL, last_activity INTEGER NOT NULL);
  CREATE TABLE channel_users (channel TEXT PRIMARY KEY, users TEXT NOT NULL,
    last_updated INTEGER NOT NULL);
  CREATE TABLE message_mappings (discord_message_id TEXT PRIMARY KEY, irc_channel TEXT NOT NULL,
    irc_message TEXT NOT NULL, sender_nickname TEXT NOT NULL, timestamp INTEGER NOT NULL);
  CREATE TABLE metrics (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER);
  CREATE TABLE guild_s3_configs (guild_id TEXT PRIMARY KEY, bucket TEXT NOT NULL,
    region TEXT NOT NULL, endpoint TEXT, access_key_id TEXT NOT NULL,
    secret_access_key_encrypted TEXT NOT NULL, key_prefix TEXT, public_url_base TEXT,
    force_path_style INTEGER NOT NULL DEFAULT 0, max_file_size_mb INTEGER NOT NULL DEFAULT 10,
    allowed_roles TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  INSERT INTO pm_threads VALUES ('olduser', 'thread-old', 'chan-old', 1700000000123);
  INSERT INTO channel_users VALUES ('#legacy', '["x","y"]', 1700000000000);
  INSERT INTO message_mappings VALUES ('m1', '#legacy', 'hi', 'x', 1700000000000);
  INSERT INTO metrics VALUES ('total_messages', '42', 1700000000);
  INSERT INTO guild_s3_configs VALUES ('g-legacy', 'bucket', 'us-east-1', NULL, 'AKIA',
    '${GOLDEN_CIPHERTEXT}', NULL, NULL, 0, 10, NULL, 1700000000000, 1700000000000);
`;

/** Everything observable about one backend, minus wall-clock timestamps. */
export interface ScenarioResult {
  fresh: Record<string, unknown>;
  freshSchema: Array<{ type: string; name: string; sql: string | null }>;
  legacy: Record<string, unknown>;
  legacySchema: Array<{ type: string; name: string; sql: string | null }>;
}

const SCHEMA_DUMP =
  "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";

async function dumpSchema(openRaw: RawOpener, dbPath: string): Promise<ScenarioResult['freshSchema']> {
  const raw = await openRaw(dbPath);
  try {
    return await raw.all(SCHEMA_DUMP);
  } finally {
    await raw.close();
  }
}

/** Exercise every IPersistence method on a fresh database. */
async function exerciseFresh(p: IPersistence): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};

  await p.savePMThread('Alice', 'thread-1', 'chan-1');
  const thread = await p.getPMThread('ALICE');
  out.pmThread = thread && { ircNick: thread.ircNick, threadId: thread.threadId, channelId: thread.channelId };
  await p.updatePMThreadNick('alice', 'Alice2');
  out.pmAfterRename = [await p.getPMThread('alice'), (await p.getPMThread('alice2'))?.threadId];
  await p.savePMThread('Bob', 'thread-2', 'chan-2');
  out.allPMThreads = [...(await p.getAllPMThreads()).entries()].sort();
  await p.deletePMThread('BOB');
  out.pmAfterDelete = await p.getPMThread('bob');

  await p.saveChannelUsers('#Chan', new Set(['nick1', 'Nick2']));
  out.channelUsers = [...(await p.getChannelUsers('#chan'))].sort();
  out.missingChannel = [...(await p.getChannelUsers('#nope'))];
  out.allChannelUsers = Object.entries(await p.getAllChannelUsers()).map(([c, u]) => [c, [...u].sort()]);

  await p.saveMetric('m', '1');
  await p.saveMetric('m', '2');
  out.metric = await p.getMetric('m');
  await p.deleteMetric('m');
  out.metricAfterDelete = await p.getMetric('m');
  await p.saveMetric('s3_encryption_key', 'legacy');
  out.legacyKey = await p.getLegacyEncryptionKey();
  await p.deleteLegacyEncryptionKey();
  out.legacyKeyAfterDelete = await p.getLegacyEncryptionKey();

  await p.saveS3Config({
    guildId: 'g1', bucket: 'b', region: 'r', accessKeyId: 'AKIA', secretAccessKey: 's3cr3t',
    forcePathStyle: true, maxFileSizeMb: 50, allowedRoles: ['role'], defaultFolder: 'f',
    autoShareToIRC: true, urlShortenerPrefix: 'https://s/', allowHtml: true, allowMarkdown: true, createdAt: 0, updatedAt: 0,
  });
  const s3 = await p.getS3Config('g1');
  if (s3) {
    const { createdAt, updatedAt, ...stable } = s3;
    out.s3Config = stable;
    out.s3Timestamps = createdAt > 0 && updatedAt >= createdAt;
  }
  out.s3Missing = await p.getS3Config('nope');
  await p.deleteS3Config('g1');
  out.s3AfterDelete = await p.getS3Config('g1');

  await p.cleanup(); // nothing is stale yet, so the remaining thread survives
  out.afterCleanup = (await p.getAllPMThreads()).size;
  return out;
}

/** Open a bun-era legacy database with the backend and read everything back. */
async function exerciseLegacy(p: IPersistence, openRaw: RawOpener, dbPath: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  out.pmThread = await p.getPMThread('OldUser');
  out.channelUsers = [...(await p.getChannelUsers('#LEGACY'))].sort();
  out.migratedMetric = await p.getMetric('total_messages');
  out.s3Secret = (await p.getS3Config('g-legacy'))?.secretAccessKey;
  // allow_html is added by migration with default 0
  out.s3AllowHtml = (await p.getS3Config('g-legacy'))?.allowHtml;
  out.s3AllowMarkdown = (await p.getS3Config('g-legacy'))?.allowMarkdown;
  await p.close();

  const raw = await openRaw(dbPath);
  try {
    out.pmCreatedAt = await raw.all('SELECT irc_nick, created_at FROM pm_threads');
    out.messageMappingsKept = (await raw.all('SELECT discord_message_id FROM message_mappings')).length;
  } finally {
    await raw.close();
  }
  return out;
}

/**
 * Run the full scenario in `dir` (two database files are created there).
 * Sets S3_CONFIG_ENCRYPTION_KEY for the duration and restores it afterwards.
 */
export async function runScenario(make: PersistenceFactory, openRaw: RawOpener, dir: string): Promise<ScenarioResult> {
  const previousKey = process.env.S3_CONFIG_ENCRYPTION_KEY;
  process.env.S3_CONFIG_ENCRYPTION_KEY = TEST_S3_KEY;
  try {
    const freshPath = path.join(dir, 'fresh.db');
    const fresh = make(freshPath);
    await fresh.initialize();
    const freshOut = await exerciseFresh(fresh);
    await fresh.close();

    const legacyPath = path.join(dir, 'legacy.db');
    const seed = await openRaw(legacyPath);
    await seed.exec(LEGACY_BUN_DB);
    await seed.close();
    // Open twice: the second start must find nothing left to migrate (idempotence)
    const firstOpen = make(legacyPath);
    await firstOpen.initialize();
    await firstOpen.close();
    const legacy = make(legacyPath);
    await legacy.initialize();
    const legacyOut = await exerciseLegacy(legacy, openRaw, legacyPath);

    return {
      fresh: freshOut,
      freshSchema: await dumpSchema(openRaw, freshPath),
      legacy: legacyOut,
      legacySchema: await dumpSchema(openRaw, legacyPath),
    };
  } finally {
    if (previousKey === undefined) delete process.env.S3_CONFIG_ENCRYPTION_KEY;
    else process.env.S3_CONFIG_ENCRYPTION_KEY = previousKey;
  }
}
