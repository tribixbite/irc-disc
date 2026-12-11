import crypto from 'crypto';

/**
 * Server-side state for `/s3 files list` pagination buttons.
 *
 * Discord caps a button customId at 100 characters, and S3 continuation tokens alone can
 * exceed that; prefixes can also contain any character, so encoding state in the
 * customId is not workable. Instead the button carries a short random id
 * (`s3_list_next:<id>`) and the state lives here, bounded in size and age. State is lost
 * on restart, in which case the user is asked to run the command again.
 */

/** customId prefix for the "next page" button. Must start with `s3_list_` (router). */
export const S3_LIST_NEXT_PREFIX = 's3_list_next:';

export interface S3ListSession {
  /** Discord user who ran the listing; only they may page through it. */
  userId: string;
  /** Guild whose S3 config the listing used. */
  guildId: string;
  /** Relative listing prefix, if any. */
  prefix?: string;
  /** S3 continuation token for the next page. */
  continuationToken: string;
  /** 1-based number of the page the token leads to. */
  page: number;
}

interface StoredSession extends S3ListSession {
  expiresAt: number;
}

export interface S3ListSessionStoreOptions {
  /** Lifetime of a session in ms (default 15 minutes). */
  ttlMs?: number;
  /** Maximum sessions kept; the oldest is evicted beyond this (default 500). */
  maxEntries?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/** Bounded, expiring map from short ids to listing state. */
export class S3ListSessionStore {
  private readonly sessions = new Map<string, StoredSession>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: S3ListSessionStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 15 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 500;
    this.now = options.now ?? Date.now;
  }

  /** Store `session` and return the id to embed in the button customId. */
  create(session: S3ListSession): string {
    this.prune();
    // Map iteration order is insertion order, so the first key is the oldest
    while (this.sessions.size >= this.maxEntries) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    const id = crypto.randomBytes(12).toString('base64url'); // 16 chars
    this.sessions.set(id, { ...session, expiresAt: this.now() + this.ttlMs });
    return id;
  }

  /** The session for `id`, or undefined if it is unknown or expired. */
  get(id: string): S3ListSession | undefined {
    const stored = this.sessions.get(id);
    if (!stored) return undefined;
    if (stored.expiresAt <= this.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    const { expiresAt: _expiresAt, ...session } = stored;
    return session;
  }

  /** Number of live entries (after dropping expired ones). */
  get size(): number {
    this.prune();
    return this.sessions.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
  }
}

/** customId for a "next page" button of session `id`. */
export function s3ListNextCustomId(id: string): string {
  return `${S3_LIST_NEXT_PREFIX}${id}`;
}

/** Session id from a "next page" customId, or undefined for any other/legacy format. */
export function parseS3ListCustomId(customId: string): string | undefined {
  if (!customId.startsWith(S3_LIST_NEXT_PREFIX)) return undefined;
  const id = customId.slice(S3_LIST_NEXT_PREFIX.length);
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined;
}
