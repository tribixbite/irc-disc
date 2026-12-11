/**
 * Runtime-selected persistence backend.
 *
 * Bun ships a native SQLite driver (`bun:sqlite`) and cannot always load the `sqlite3`
 * N-API addon, so under Bun the bun:sqlite implementation is used; everywhere else the
 * node `sqlite3` implementation is used. `persistence.ts` loads `sqlite3` lazily, so the
 * static import below is safe under Bun. `persistence-bun.ts` imports `bun:sqlite` at
 * module scope, so it must only ever be required when actually running under Bun.
 *
 * Both classes implement {@link IPersistence}; callers only ever see that interface.
 */
import { PersistenceService as NodePersistenceService } from './persistence';
import type { IPersistence, PersistenceConstructor } from './persistence-types';

export type { ChannelUserData, IPersistence, PMThreadData, S3Config } from './persistence-types';

/** True when running under the Bun runtime (checked without depending on @types/bun). */
export const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

function loadBunPersistence(): PersistenceConstructor {
  // The type-only import() keeps the real class type without loading the module under node.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('./persistence-bun') as typeof import('./persistence-bun');
  return mod.PersistenceService;
}

/** The persistence class for the current runtime. */
export const PersistenceService: PersistenceConstructor = isBunRuntime
  ? loadBunPersistence()
  : NodePersistenceService;
export type PersistenceService = IPersistence;
