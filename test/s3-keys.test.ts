import { describe, expect, it } from 'vitest';
import {
  S3KeyError,
  S3_MAX_KEY_BYTES,
  joinKeyPrefix,
  normalizeKeyPrefix,
  normalizeS3Key,
  stripKeyPrefix,
} from '../lib/s3-keys';

describe('normalizeS3Key', () => {
  it('keeps ordinary keys unchanged', () => {
    expect(normalizeS3Key('photos/2026/cat.png')).toBe('photos/2026/cat.png');
    expect(normalizeS3Key('my file (1).png')).toBe('my file (1).png');
    expect(normalizeS3Key('ünïcödé/файл.txt')).toBe('ünïcödé/файл.txt');
  });

  it('strips surrounding whitespace, leading and trailing slashes', () => {
    expect(normalizeS3Key('  /a/b.png ')).toBe('a/b.png');
    expect(normalizeS3Key('///a/')).toBe('a');
  });

  it('keeps one trailing slash only when asked (listing prefixes)', () => {
    expect(normalizeS3Key('photos/', { allowTrailingSlash: true })).toBe('photos/');
    expect(normalizeS3Key('photos//', { allowTrailingSlash: true })).toBe('photos/');
    expect(normalizeS3Key('photos', { allowTrailingSlash: true })).toBe('photos');
  });

  it.each([
    ['..', 'parent segment'],
    ['../etc/passwd', 'leading parent segment'],
    ['a/../b', 'inner parent segment'],
    ['a/./b', 'dot segment'],
    ['a//b', 'empty segment'],
    ['a\\b', 'backslash'],
    ['a\u0000b', 'NUL'],
    ['a\nb', 'newline'],
    ['a\u007fb', 'DEL'],
    ['a\u0085b', 'C1 control'],
    ['', 'empty'],
    ['   ', 'blank'],
    ['/', 'slash only'],
  ])('rejects %j (%s)', (input) => {
    expect(() => normalizeS3Key(input)).toThrow(S3KeyError);
  });

  it('enforces the 1024-byte S3 limit in UTF-8 bytes, not characters', () => {
    expect(normalizeS3Key('a'.repeat(S3_MAX_KEY_BYTES))).toHaveLength(S3_MAX_KEY_BYTES);
    expect(() => normalizeS3Key('a'.repeat(S3_MAX_KEY_BYTES + 1))).toThrow(/too long/);
    // 'é' is 2 bytes: 513 of them is 1026 bytes
    expect(() => normalizeS3Key('é'.repeat(513))).toThrow(/too long/);
    expect(() => normalizeS3Key('abc', { maxBytes: 2 })).toThrow(/max 2/);
  });

  it('names the offending value in the message', () => {
    expect(() => normalizeS3Key('../x', { label: 'folder' })).toThrow(/folder/);
  });
});

describe('key prefix helpers', () => {
  it('normalizes prefixes and treats empty ones as none', () => {
    expect(normalizeKeyPrefix('uploads/')).toBe('uploads');
    expect(normalizeKeyPrefix('/a/b/')).toBe('a/b');
    expect(normalizeKeyPrefix('')).toBeUndefined();
    expect(normalizeKeyPrefix('//')).toBeUndefined();
    expect(normalizeKeyPrefix(undefined)).toBeUndefined();
    expect(normalizeKeyPrefix(null)).toBeUndefined();
    expect(() => normalizeKeyPrefix('a/../b')).toThrow(S3KeyError);
  });

  it('round-trips a relative key through join and strip', () => {
    const full = joinKeyPrefix('guild', 'photos/cat.png');
    expect(full).toBe('guild/photos/cat.png');
    expect(stripKeyPrefix('guild', full)).toBe('photos/cat.png');
    expect(joinKeyPrefix(undefined, 'cat.png')).toBe('cat.png');
    expect(stripKeyPrefix(undefined, 'cat.png')).toBe('cat.png');
  });

  it('only strips a whole prefix segment', () => {
    expect(stripKeyPrefix('guild', 'guild2/cat.png')).toBe('guild2/cat.png');
  });
});
