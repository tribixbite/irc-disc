/**
 * Runs the persistence scenario against the bun:sqlite backend. Must be executed by `bun`
 * (spawned from test/persistence.test.ts): `bun persistence-bun-runner.ts <dir> <outFile>`.
 * The result goes to a file rather than stdout so backend log lines cannot corrupt it.
 */
import { writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { PersistenceService } from '../../lib/persistence-bun';
import { runScenario, type RawDb } from './persistence-scenario';

/* eslint-disable @typescript-eslint/require-await -- bun:sqlite is synchronous */
async function openRaw(dbPath: string): Promise<RawDb> {
  const db = new Database(dbPath, { create: true });
  return {
    exec: async (sql) => { db.exec(sql); },
    all: async <T>(sql: string) => db.query(sql).all() as T[],
    close: async () => { db.close(); },
  };
}
/* eslint-enable @typescript-eslint/require-await */

async function main(): Promise<void> {
  const [dir, outFile] = process.argv.slice(2);
  if (!dir || !outFile) {
    console.error('usage: bun persistence-bun-runner.ts <dir> <outFile>');
    process.exit(2);
  }
  const methods = Object.getOwnPropertyNames(PersistenceService.prototype);
  const result = await runScenario((dbPath) => new PersistenceService(dbPath), openRaw, dir);
  writeFileSync(outFile, JSON.stringify({ methods, result }));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
