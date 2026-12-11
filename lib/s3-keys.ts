/**
 * S3 object-key validation and key-prefix handling.
 *
 * Key model used throughout the bot: callers (slash commands, the bridge) work with
 * *relative* keys, i.e. keys without the per-guild/per-bridge `keyPrefix`. Only
 * {@link S3Uploader} adds the prefix (via {@link joinKeyPrefix}) when it talks to S3, and
 * strips it (via {@link stripKeyPrefix}) from listing results, so a key shown to a user
 * can be passed straight back to info/rename/delete.
 */

/** S3 rejects object keys longer than 1024 bytes of UTF-8. */
export const S3_MAX_KEY_BYTES = 1024;

/** Raised for a key, folder or prefix a user supplied that is not acceptable. */
export class S3KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'S3KeyError';
  }
}

export interface NormalizeKeyOptions {
  /** What the value is, used in error messages (default "key"). */
  label?: string;
  /** Keep one trailing `/` (meaningful for listing prefixes such as `photos/`). */
  allowTrailingSlash?: boolean;
  /** Byte budget for the result (default {@link S3_MAX_KEY_BYTES}). */
  maxBytes?: number;
}

// C0 controls, DEL and C1 controls. They are legal in S3 keys but break URLs, logs and
// Discord markdown, and have no legitimate use in a file name typed into Discord.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Validate and normalise a user-supplied S3 key (or folder / listing prefix).
 *
 * Normalisation: surrounding whitespace and leading `/` are removed; a trailing `/` is
 * removed unless `allowTrailingSlash` is set (then exactly one is kept).
 *
 * Rejected (throws {@link S3KeyError}): empty result, backslashes, control characters,
 * empty path segments (`a//b`), `.` or `..` segments, and keys over the byte budget.
 * `..` is not path traversal inside S3 itself, but public URLs containing it are
 * normalised by browsers/CDNs to a different key, and such names are a common way to
 * confuse tools that mirror the bucket to disk.
 *
 * @returns the normalised key
 */
export function normalizeS3Key(input: string, options: NormalizeKeyOptions = {}): string {
  const label = options.label ?? 'key';
  const maxBytes = options.maxBytes ?? S3_MAX_KEY_BYTES;

  if (CONTROL_CHARS.test(input)) {
    throw new S3KeyError(`The ${label} contains control characters.`);
  }
  if (input.includes('\\')) {
    throw new S3KeyError(`The ${label} must use "/" as separator, not "\\".`);
  }

  let key = input.trim().replace(/^\/+/, '');
  const hadTrailingSlash = key.endsWith('/');
  key = key.replace(/\/+$/, '');

  if (key.length === 0) {
    throw new S3KeyError(`The ${label} is empty.`);
  }

  for (const segment of key.split('/')) {
    if (segment.length === 0) {
      throw new S3KeyError(`The ${label} contains an empty path segment ("//").`);
    }
    if (segment === '.' || segment === '..') {
      throw new S3KeyError(`The ${label} must not contain "." or ".." path segments.`);
    }
  }

  if (options.allowTrailingSlash && hadTrailingSlash) key += '/';

  const bytes = Buffer.byteLength(key, 'utf8');
  if (bytes > maxBytes) {
    throw new S3KeyError(`The ${label} is too long (${bytes} bytes, max ${maxBytes}).`);
  }
  return key;
}

/**
 * Normalise a configured key prefix: same rules as {@link normalizeS3Key}, without
 * leading/trailing slashes. Empty or slash-only values mean "no prefix".
 */
export function normalizeKeyPrefix(prefix: string | undefined | null): string | undefined {
  if (prefix === undefined || prefix === null) return undefined;
  if (prefix.trim().replace(/^\/+|\/+$/g, '') === '') return undefined;
  return normalizeS3Key(prefix, { label: 'key prefix' });
}

/** Full S3 key for a relative key. `prefix` must already be normalised. */
export function joinKeyPrefix(prefix: string | undefined, relativeKey: string): string {
  return prefix ? `${prefix}/${relativeKey}` : relativeKey;
}

/**
 * Relative key for a full S3 key returned by a listing. Keys outside the prefix (only
 * possible if the listing was not prefix-scoped) are returned unchanged.
 */
export function stripKeyPrefix(prefix: string | undefined, fullKey: string): string {
  if (!prefix) return fullKey;
  const withSlash = `${prefix}/`;
  return fullKey.startsWith(withSlash) ? fullKey.slice(withSlash.length) : fullKey;
}
