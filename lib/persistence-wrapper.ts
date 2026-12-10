/**
 * Runtime-selected persistence backend.
 *
 * Bun ships a native SQLite driver (`bun:sqlite`) and cannot always load the `sqlite3`
 * N-API addon, so under Bun the bun:sqlite implementation is used; everywhere else the
 * node `sqlite3` implementation is used. `persistence.ts` loads `sqlite3` lazily, so the
 * static import below is safe under Bun. `persistence-bun.ts` imports `bun:sqlite` at
 * module scope, so it must only ever be required when actually running under Bun.
 */
import { PersistenceService as NodePersistenceService } from './persistence';

export type { PMThreadData, ChannelUserData, S3Config } from './persistence';

/** True when running under the Bun runtime (checked without depending on @types/bun). */
export const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

// TODO: the two backends must implement a shared IPersistence interface; until then the
// Bun class is asserted to the Node class's shape (see WORKING.md, persistence parity).
type PersistenceCtor = typeof NodePersistenceService;

function loadBunPersistence(): PersistenceCtor {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('./persistence-bun') as { PersistenceService: PersistenceCtor };
  return mod.PersistenceService;
}

export const PersistenceService: PersistenceCtor = isBunRuntime
  ? loadBunPersistence()
  : NodePersistenceService;
export type PersistenceService = NodePersistenceService;
