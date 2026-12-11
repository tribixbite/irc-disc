import { describe, expect, it } from 'vitest';
import { S3ListSessionStore, parseS3ListCustomId, s3ListNextCustomId } from '../lib/s3-list-sessions';

const session = {
  userId: 'u1',
  guildId: 'g1',
  prefix: 'a_b/',
  continuationToken: 'tok_with_underscores'.repeat(20),
  page: 2,
};

describe('S3ListSessionStore', () => {
  it('stores state server-side behind a short id', () => {
    const store = new S3ListSessionStore();
    const id = store.create(session);
    const customId = s3ListNextCustomId(id);
    // Discord caps customId at 100 characters, whatever the token/prefix length
    expect(customId.length).toBeLessThanOrEqual(100);
    expect(parseS3ListCustomId(customId)).toBe(id);
    expect(store.get(id)).toEqual(session);
  });

  it('expires sessions after the TTL', () => {
    let now = 1_000;
    const store = new S3ListSessionStore({ ttlMs: 100, now: () => now });
    const id = store.create(session);
    now += 99;
    expect(store.get(id)).toBeDefined();
    now += 1;
    expect(store.get(id)).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('evicts the oldest entry beyond maxEntries', () => {
    const store = new S3ListSessionStore({ maxEntries: 2 });
    const first = store.create(session);
    const second = store.create(session);
    const third = store.create(session);
    expect(store.get(first)).toBeUndefined();
    expect(store.get(second)).toBeDefined();
    expect(store.get(third)).toBeDefined();
    expect(store.size).toBe(2);
  });

  it('returns undefined for unknown ids', () => {
    expect(new S3ListSessionStore().get('nope')).toBeUndefined();
  });
});

describe('parseS3ListCustomId', () => {
  it('rejects legacy and malformed customIds', () => {
    expect(parseS3ListCustomId('s3_list_next_TOKEN_prefix')).toBeUndefined();
    expect(parseS3ListCustomId('s3_list_next:')).toBeUndefined();
    expect(parseS3ListCustomId('s3_list_next:a b')).toBeUndefined();
    expect(parseS3ListCustomId('s3_delete_confirm')).toBeUndefined();
  });
});
