import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import { PersistenceService as NodePersistenceService } from '../lib/persistence';
// Type-only: persistence-bun imports bun:sqlite and cannot load under node/vitest
import type { PersistenceService as BunPersistenceService } from '../lib/persistence-bun';
import type { IPersistence, PersistenceConstructor } from '../lib/persistence-types';
import { decryptSecret, encryptSecret } from '../lib/persistence-shared';
import {
  GOLDEN_CIPHERTEXT,
  TEST_S3_KEY,
  runScenario,
  type RawDb,
  type ScenarioResult,
} from './fixtures/persistence-scenario';

vi.mock('../lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// Compile-time: both backends are constructible as IPersistence (tsc fails otherwise).
const _nodeCtor: PersistenceConstructor = NodePersistenceService;
const _bunCtor: PersistenceConstructor = null as unknown as typeof BunPersistenceService;
void _nodeCtor;
void _bunCtor;

/** Every IPersistence method; the mapped type makes tsc reject a missing or extra name. */
const INTERFACE_METHODS = Object.keys({
  initialize: 0, close: 0, cleanup: 0,
  savePMThread: 0, getPMThread: 0, getAllPMThreads: 0, updatePMThreadNick: 0, deletePMThread: 0,
  saveChannelUsers: 0, getChannelUsers: 0, getAllChannelUsers: 0,
  saveMetric: 0, getMetric: 0, deleteMetric: 0,
  getLegacyEncryptionKey: 0, deleteLegacyEncryptionKey: 0,
  saveS3Config: 0, getS3Config: 0, deleteS3Config: 0,
} satisfies Record<keyof IPersistence, 0>);

async function openNodeRaw(dbPath: string): Promise<RawDb> {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(dbPath, (err) => {
      if (err) { reject(err); return; }
      resolve({
        exec: async (sql) => new Promise((res, rej) => db.exec(sql, (e) => (e ? rej(e) : res()))),
        all: async <T>(sql: string) => new Promise<T[]>((res, rej) => db.all(sql, (e, rows: T[]) => (e ? rej(e) : res(rows)))),
        close: async () => new Promise((res, rej) => db.close((e) => (e ? rej(e) : res()))),
      });
    });
  });
}

/** `bun` usable from this process, or null. BUN_BINARY_PATH is dropped: a bun-compiled host
 *  (e.g. an editor agent) exports it and it would redirect `bun` to that host binary. */
function bunEnv(): NodeJS.ProcessEnv | null {
  const env = { ...process.env };
  delete env.BUN_BINARY_PATH;
  const probe = spawnSync('bun', ['--version'], { env, encoding: 'utf8' });
  return probe.status === 0 && /^\d+\.\d+\.\d+\s*$/.test(probe.stdout) ? env : null;
}

describe('persistence backends', () => {
  let tmp: string;
  let nodeResult: ScenarioResult;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'persistence-test-'));
    const nodeDir = path.join(tmp, 'node');
    fs.mkdirSync(nodeDir);
    nodeResult = await runScenario((dbPath) => new NodePersistenceService(dbPath), openNodeRaw, nodeDir);
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('node backend implements every IPersistence method', () => {
    const proto = NodePersistenceService.prototype as unknown as Record<string, unknown>;
    const notFunctions = INTERFACE_METHODS.filter((name) => typeof proto[name] !== 'function');
    expect(notFunctions).toEqual([]);
  });

  it('node backend round-trips PM threads, channel users, metrics and S3 config', () => {
    const { fresh } = nodeResult;
    expect(fresh.pmThread).toEqual({ ircNick: 'alice', threadId: 'thread-1', channelId: 'chan-1' });
    expect(fresh.pmAfterRename).toEqual([null, 'thread-1']);
    expect(fresh.allPMThreads).toEqual([['alice2', 'thread-1'], ['bob', 'thread-2']]);
    expect(fresh.pmAfterDelete).toBeNull();
    expect(fresh.channelUsers).toEqual(['Nick2', 'nick1']);
    expect(fresh.allChannelUsers).toEqual([['#chan', ['Nick2', 'nick1']]]);
    expect(fresh.metric).toBe('2');
    expect(fresh.metricAfterDelete).toBeNull();
    expect(fresh.legacyKey).toBe('legacy');
    expect(fresh.legacyKeyAfterDelete).toBeNull();
    expect(fresh.s3Config).toMatchObject({ guildId: 'g1', secretAccessKey: 's3cr3t', maxFileSizeMb: 50, allowedRoles: ['role'], autoShareToIRC: true, allowHtml: true });
    expect(fresh.s3Timestamps).toBe(true);
    expect(fresh.s3AfterDelete).toBeNull();
    expect(fresh.afterCleanup).toBe(1); // alice2 (bob was deleted)
  });

  it('creates pm_threads.created_at and the shared max_file_size_mb default', () => {
    const sqlOf = (name: string) => nodeResult.freshSchema.find((t) => t.name === name)?.sql ?? '';
    expect(sqlOf('pm_threads')).toContain('created_at');
    expect(sqlOf('guild_s3_configs')).toContain('max_file_size_mb INTEGER NOT NULL DEFAULT 100');
    expect(nodeResult.freshSchema.map((t) => t.name)).not.toContain('message_mappings');
  });

  it('migrates a bun-era database without losing data', () => {
    const { legacy, legacySchema } = nodeResult;
    expect(legacy.pmThread).toMatchObject({ ircNick: 'olduser', threadId: 'thread-old' });
    expect(legacy.channelUsers).toEqual(['x', 'y']);
    expect(legacy.migratedMetric).toBe('42');
    expect(legacy.s3Secret).toBe('legacy-secret-value');
    expect(legacy.s3AllowHtml).toBe(false);
    expect(legacy.s3AllowMarkdown).toBe(false);
    // created_at added and backfilled from last_activity (ms -> s)
    expect(legacy.pmCreatedAt).toEqual([{ irc_nick: 'olduser', created_at: 1700000000 }]);
    // Existing message_mappings data is left alone; the legacy metrics table is folded and dropped
    expect(legacy.messageMappingsKept).toBe(1);
    expect(legacySchema.map((t) => t.name)).not.toContain('metrics');
  });

  it('decrypts secrets written by earlier versions and round-trips new ones', () => {
    expect(decryptSecret(GOLDEN_CIPHERTEXT, TEST_S3_KEY)).toBe('legacy-secret-value');
    const encrypted = encryptSecret('round-trip', TEST_S3_KEY);
    expect(encrypted).toMatch(/^[0-9a-f]{32}:[0-9a-f]+:[0-9a-f]{32}$/);
    expect(decryptSecret(encrypted, TEST_S3_KEY)).toBe('round-trip');
    expect(() => decryptSecret('garbage', TEST_S3_KEY)).toThrow();
  });

  const env = bunEnv();
  // CI installs bun and sets REQUIRE_BUN, so a missing or broken bun fails there instead of
  // silently skipping the parity test below
  it.runIf(process.env.REQUIRE_BUN === '1')('has a working bun when REQUIRE_BUN is set', () => {
    expect(env).not.toBeNull();
  });

  it.skipIf(!env)('bun backend behaves identically and writes the same schema', () => {
    const bunDir = path.join(tmp, 'bun');
    fs.mkdirSync(bunDir);
    const outFile = path.join(tmp, 'bun-result.json');
    const runner = path.join(__dirname, 'fixtures', 'persistence-bun-runner.ts');
    const run = spawnSync('bun', [runner, bunDir, outFile], { env: env!, encoding: 'utf8', timeout: 60_000 });
    // stderr in the compared object so a failure shows bun's error output
    expect({ status: run.status, stderr: run.status === 0 ? '' : run.stderr }).toEqual({ status: 0, stderr: '' });

    const { methods, result } = JSON.parse(fs.readFileSync(outFile, 'utf8')) as { methods: string[]; result: ScenarioResult };
    expect(INTERFACE_METHODS.filter((name) => !methods.includes(name))).toEqual([]);
    expect(result).toEqual(nodeResult);
  }, 90_000);
});
