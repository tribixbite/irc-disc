import {
  S3Client,
  PutObjectCommand,
  PutObjectCommandInput,
  CopyObjectCommandInput,
  ListObjectsV2Command,
  HeadObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { logger } from './logger';
import { S3RateLimiter, S3RateLimitConfig, createDefaultS3RateLimiter } from './s3-rate-limiter';
import crypto from 'crypto';
import https from 'https';
import path from 'path';
import { publicOnlyLookup } from './url-safety';
import { S3_MAX_KEY_BYTES, joinKeyPrefix, normalizeKeyPrefix, normalizeS3Key, stripKeyPrefix } from './s3-keys';

/**
 * Extensions accepted for upload. Formats a browser would execute when opened from the
 * bucket's public URL (`.svg`, `.xml`, `.html`, ...) are deliberately absent: objects are
 * public-read, so such a file would be stored XSS on the bucket/CDN origin.
 */
const SUPPORTED_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.ico', '.tiff',
  '.pdf', '.txt', '.json', '.zip', '.mp4', '.mp3', '.wav'
]);

/**
 * HTML, accepted only when a guild opts in (`/s3 config allow_html`) and served as
 * `text/html`. Its scripts run in the bucket's (or CDN's) origin, so this is only safe
 * when that origin hosts nothing else: no other site, no cookies, no logins.
 */
const HTML_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set(['.html', '.htm']);

/**
 * Markdown, accepted only when a guild opts in (`/s3 config allow_md`). Served as UTF-8
 * plain text: browsers show it inline (Firefox offers `text/markdown` as a download), and
 * plain text never runs anything.
 */
const MARKDOWN_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.markdown']);

/** Options for {@link isSupportedUploadType}. */
export interface UploadTypeOptions {
  /** Also accept `.html`/`.htm` (see {@link HTML_UPLOAD_EXTENSIONS}). */
  allowHtml?: boolean;
  /** Also accept `.md`/`.markdown` (see {@link MARKDOWN_UPLOAD_EXTENSIONS}). */
  allowMarkdown?: boolean;
}

/** True if `filename`'s extension may be uploaded (see {@link SUPPORTED_UPLOAD_EXTENSIONS}). */
export function isSupportedUploadType(filename: string, options: UploadTypeOptions = {}): boolean {
  const ext = path.extname(filename).toLowerCase();
  return SUPPORTED_UPLOAD_EXTENSIONS.has(ext)
    || (options.allowHtml === true && HTML_UPLOAD_EXTENSIONS.has(ext))
    || (options.allowMarkdown === true && MARKDOWN_UPLOAD_EXTENSIONS.has(ext));
}

/**
 * True for the error S3 returns when HeadObject finds no object. HeadObject responses
 * have no body, so the SDK reports a bare 404 as `NotFound`; GetObject uses `NoSuchKey`.
 */
export function isS3NotFoundError(error: unknown): boolean {
  const err = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | null;
  if (!err || typeof err !== 'object') return false;
  return err.name === 'NotFound' || err.name === 'NoSuchKey' || err.Code === 'NoSuchKey'
    || err.$metadata?.httpStatusCode === 404;
}

/** Percent-encode each segment of an S3 key for use in a URL path (keeps the slashes). */
function encodeKeyForUrl(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

export interface S3Config {
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;          // For S3-compatible services like MinIO, DigitalOcean Spaces
  forcePathStyle?: boolean;   // Required for some S3-compatible services
  publicUrlBase?: string;     // Custom public URL base (e.g., CDN domain)
  /**
   * Optional prefix for every key. Public methods take and return keys *relative* to it;
   * only this class adds/strips it (see lib/s3-keys.ts). Leading/trailing slashes are
   * ignored.
   */
  keyPrefix?: string;
  signedUrlExpiry?: number;   // Signed URL expiry in seconds (default: 3600)
  rateLimitConfig?: S3RateLimitConfig; // Rate limiting configuration
  /**
   * Limiter applied by uploadFile. Omit for a private limiter built from rateLimitConfig;
   * pass a shared instance, or null when the caller enforces limits itself (slash
   * commands do, and create an uploader per call).
   */
  rateLimiter?: S3RateLimiter | null;
  /** Accept `.html`/`.htm` uploads and renames (per-guild opt-in; see HTML_UPLOAD_EXTENSIONS). */
  allowHtml?: boolean;
  /** Accept `.md`/`.markdown` uploads and renames (per-guild opt-in; see MARKDOWN_UPLOAD_EXTENSIONS). */
  allowMarkdown?: boolean;
  /**
   * Connect only to public addresses, checked on every connection (see publicOnlyLookup).
   * Set for endpoints a Discord admin chose, so a name re-pointed at a private address
   * after `/s3 config set` (DNS rebinding) is refused.
   */
  publicAddressesOnly?: boolean;
}

export interface UploadResult {
  success: boolean;
  url?: string;
  /** Key relative to the configured keyPrefix (what list/info/rename/delete accept). */
  key?: string;
  error?: string;
}

export interface S3Object {
  /** Key relative to the configured keyPrefix. */
  key: string;
  size: number;
  lastModified: Date;
  etag: string;
}

/** Result of {@link S3Uploader.searchObjects}. */
export interface SearchResult {
  /** Matching objects (relative keys), at most the requested limit. */
  objects: S3Object[];
  /** Number of keys examined. */
  scanned: number;
  /** False when the scan stopped early (match limit or scan cap) before the end of the listing. */
  complete: boolean;
}

export interface ListResult {
  objects: S3Object[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

export interface ObjectMetadata {
  contentType: string;
  contentLength: number;
  lastModified: Date;
  etag: string;
  metadata: Record<string, string>;
}

export class S3Uploader {
  private client: S3Client;
  private config: S3Config;
  private rateLimiter: S3RateLimiter | null;
  /** Cleared after the bucket rejects ACLs (Object Ownership "bucket owner enforced"). */
  private aclSupported = true;
  /** Normalised keyPrefix (no leading/trailing slash), or undefined for none. */
  private readonly keyPrefix: string | undefined;

  constructor(config: S3Config) {
    this.config = {
      signedUrlExpiry: 3600, // 1 hour default
      ...config
    };
    // Throws S3KeyError for an unusable prefix (e.g. containing "..")
    this.keyPrefix = normalizeKeyPrefix(config.keyPrefix);

    // Initialize S3 client
    this.client = new S3Client({
      region: this.config.region,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      },
      endpoint: this.config.endpoint,
      forcePathStyle: this.config.forcePathStyle || false,
      // The SDK builds its NodeHttpHandler from these options. Endpoints are https here
      // (assertSafeEndpoint), so only the https agent needs the lookup.
      ...(this.config.publicAddressesOnly
        ? { requestHandler: { httpsAgent: new https.Agent({ keepAlive: true, lookup: publicOnlyLookup }) } }
        : {}),
    });

    // Initialize Rate Limiter
    if (this.config.rateLimiter !== undefined) {
      this.rateLimiter = this.config.rateLimiter;
    } else {
      this.rateLimiter = this.config.rateLimitConfig
        ? new S3RateLimiter(this.config.rateLimitConfig)
        : createDefaultS3RateLimiter();
    }

    logger.info('S3 uploader initialized', { 
      region: this.config.region, 
      bucket: this.config.bucket,
      endpoint: this.config.endpoint 
    });
  }

  /**
   * Validate a relative key and return the full S3 key (prefix added). The byte budget
   * accounts for the prefix so the full key never exceeds S3's 1024-byte limit.
   * @throws {S3KeyError} for an invalid key
   */
  private toFullKey(relativeKey: string): string {
    const prefixBytes = this.keyPrefix ? Buffer.byteLength(this.keyPrefix, 'utf8') + 1 : 0;
    const key = normalizeS3Key(relativeKey, { maxBytes: S3_MAX_KEY_BYTES - prefixBytes });
    return joinKeyPrefix(this.keyPrefix, key);
  }

  /**
   * PutObject with a public-read ACL. Buckets created with ACLs disabled (the AWS default
   * since 2023) reject any ACL; those are expected to grant public read via bucket policy,
   * so retry without the ACL and skip it from then on.
   */
  private async putPublicObject(params: Omit<PutObjectCommandInput, 'ACL'>): Promise<void> {
    if (this.aclSupported) {
      try {
        await this.client.send(new PutObjectCommand({ ...params, ACL: 'public-read' }));
        return;
      } catch (error) {
        const name = (error as { name?: string }).name;
        if (name !== 'AccessControlListNotSupported') throw error;
        this.aclSupported = false;
        logger.info('Bucket does not support ACLs; uploading without public-read ACL (use a bucket policy for public access)');
      }
    }
    await this.client.send(new PutObjectCommand(params));
  }

  /** CopyObject counterpart of {@link putPublicObject} (a copy does not keep the source's ACL). */
  private async copyPublicObject(params: Omit<CopyObjectCommandInput, 'ACL'>): Promise<void> {
    if (this.aclSupported) {
      try {
        await this.client.send(new CopyObjectCommand({ ...params, ACL: 'public-read' }));
        return;
      } catch (error) {
        const name = (error as { name?: string }).name;
        if (name !== 'AccessControlListNotSupported') throw error;
        this.aclSupported = false;
        logger.info('Bucket does not support ACLs; copying without public-read ACL (use a bucket policy for public access)');
      }
    }
    await this.client.send(new CopyObjectCommand(params));
  }

  /**
   * Upload a file buffer to S3 with a custom filename.
   *
   * The Content-Type always comes from the stored name's extension (see
   * {@link SUPPORTED_UPLOAD_EXTENSIONS}), never from the caller: a Discord attachment's
   * `contentType` is whatever the sender's client declared, so trusting it would let a
   * `.txt` be served as `text/html` from the public bucket.
   */
  async uploadFile(
    userId: string,
    buffer: Buffer,
    originalFilename: string,
    customFilename?: string
  ): Promise<UploadResult> {
    try {
      // Check rate limit
      const limitCheck = this.rateLimiter?.checkLimit(userId);
      if (limitCheck && !limitCheck.allowed) {
        const retrySeconds = limitCheck.retryAfter || 60;
        throw new Error(`Rate limit exceeded. Try again in ${retrySeconds} seconds.`);
      }

      // Generate filename (relative key) and validate it before anything is sent
      const filename = normalizeS3Key(customFilename || this.generateFilename(originalFilename));
      const key = this.toFullKey(filename);

      // The stored name decides the Content-Type the bucket serves, so check it, not
      // just the original attachment name.
      if (!this.isSupportedFileType(filename)) {
        throw new Error(`File type not allowed: ${path.extname(filename) || '(no extension)'}`);
      }

      const contentType = this.getContentType(filename);

      await this.putPublicObject({
        Bucket: this.config.bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      });

      // Generate public URL
      const url = this.generatePublicUrl(key);

      logger.info('File uploaded successfully', { 
        key, 
        originalFilename, 
        customFilename, 
        size: buffer.length,
        contentType 
      });

      return {
        success: true,
        url,
        key: filename
      };

    } catch (error) {
      logger.error('S3 upload failed', { 
        originalFilename, 
        customFilename, 
        error: (error as Error).message 
      });

      return {
        success: false,
        error: (error as Error).message
      };
    }
  }

  /**
   * Generate a signed URL for private access (if needed)
   */
  async generateSignedUrl(key: string): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: key,
    });

    return await getSignedUrl(this.client, command, { 
      expiresIn: this.config.signedUrlExpiry 
    });
  }

  /**
   * Generate a unique filename while preserving extension
   */
  private generateFilename(originalFilename: string): string {
    const ext = path.extname(originalFilename);
    const basename = path.basename(originalFilename, ext);
    const timestamp = Date.now();
    const random = crypto.randomBytes(4).toString('hex');
    
    // Sanitize basename for URL safety
    const sanitized = basename
      .replace(/[^a-zA-Z0-9\-_]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');
    
    return `${sanitized}_${timestamp}_${random}${ext}`;
  }

  /**
   * Generate public URL for uploaded file
   */
  private generatePublicUrl(key: string): string {
    const encodedKey = encodeKeyForUrl(key);
    if (this.config.publicUrlBase) {
      const baseUrl = this.config.publicUrlBase.replace(/\/$/, '');
      return `${baseUrl}/${encodedKey}`;
    }

    if (this.config.endpoint) {
      // S3-compatible service
      const baseUrl = this.config.endpoint.replace(/\/$/, '');
      return `${baseUrl}/${this.config.bucket}/${encodedKey}`;
    }

    // Standard AWS S3
    return `https://${this.config.bucket}.s3.${this.config.region}.amazonaws.com/${encodedKey}`;
  }

  /**
   * Detect content type based on file extension
   */
  private getContentType(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    
    const mimeTypes: Record<string, string> = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.bmp': 'image/bmp',
      '.ico': 'image/x-icon',
      '.tiff': 'image/tiff',
      '.pdf': 'application/pdf',
      // charset: without it browsers guess, and UTF-8 text shows as mojibake
      '.txt': 'text/plain; charset=utf-8',
      '.json': 'application/json',
      '.xml': 'application/xml',
      '.zip': 'application/zip',
      '.mp4': 'video/mp4',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      // Uploadable only with allowHtml
      '.html': 'text/html; charset=utf-8',
      '.htm': 'text/html; charset=utf-8',
      // Uploadable only with allowMarkdown; plain text so every browser shows it inline
      '.md': 'text/plain; charset=utf-8',
      '.markdown': 'text/plain; charset=utf-8'
    };

    return mimeTypes[ext] || 'application/octet-stream';
  }

  /**
   * Validate S3 configuration
   */
  static validateConfig(config: Partial<S3Config>): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (!config.region) errors.push('S3 region is required');
    if (!config.bucket) errors.push('S3 bucket name is required');
    if (!config.accessKeyId) errors.push('S3 access key ID is required');
    if (!config.secretAccessKey) errors.push('S3 secret access key is required');

    return {
      valid: errors.length === 0,
      errors
    };
  }

  /**
   * Test S3 connection and permissions
   */
  async testConnection(): Promise<{ success: boolean; error?: string }> {
    try {
      // Try to upload a small test file
      const testBuffer = Buffer.from('test', 'utf8');
      const testKey = joinKeyPrefix(this.keyPrefix, `test_${Date.now()}.txt`);

      await this.putPublicObject({
        Bucket: this.config.bucket,
        Key: testKey,
        Body: testBuffer,
        ContentType: 'text/plain',
      });
      // Don't leave a public probe object behind on every start / config change
      await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: testKey }));
      logger.info('S3 connection test successful', { testKey });

      return { success: true };

    } catch (error) {
      const errorMessage = (error as Error).message;
      logger.error('S3 connection test failed', { error: errorMessage });

      return { 
        success: false, 
        error: errorMessage 
      };
    }
  }

  /** True when `.html`/`.htm` may be uploaded (per-guild opt-in). */
  get allowsHtml(): boolean {
    return this.config.allowHtml === true;
  }

  /** True when `.md`/`.markdown` may be uploaded (per-guild opt-in). */
  get allowsMarkdown(): boolean {
    return this.config.allowMarkdown === true;
  }

  /** Check if a file type is supported for upload (HTML/Markdown only when opted in). */
  isSupportedFileType(filename: string): boolean {
    return isSupportedUploadType(filename, { allowHtml: this.config.allowHtml, allowMarkdown: this.config.allowMarkdown });
  }

  /**
   * List objects with optional (relative) prefix filtering and pagination. Returned keys
   * are relative to keyPrefix, so they can be passed back to the other methods.
   */
  async listObjects(prefix?: string, continuationToken?: string): Promise<ListResult> {
    try {
      // `${keyPrefix}/` (with the slash) so prefix "a" does not also list "ab/..."
      const fullPrefix = this.keyPrefix ? `${this.keyPrefix}/${prefix ?? ''}` : prefix;

      const command = new ListObjectsV2Command({
        Bucket: this.config.bucket,
        Prefix: fullPrefix,
        MaxKeys: 20,
        ContinuationToken: continuationToken
      });

      const response = await this.client.send(command);

      const objects: S3Object[] = (response.Contents || []).map(obj => ({
        key: stripKeyPrefix(this.keyPrefix, obj.Key!),
        size: obj.Size || 0,
        lastModified: obj.LastModified || new Date(),
        etag: obj.ETag || ''
      }));

      logger.debug(`Listed ${objects.length} objects with prefix: ${fullPrefix || '(none)'}`);

      return {
        objects,
        isTruncated: response.IsTruncated || false,
        nextContinuationToken: response.NextContinuationToken
      };

    } catch (error) {
      logger.error('Failed to list S3 objects', { prefix, error: (error as Error).message });
      throw error;
    }
  }

  /**
   * Case-insensitive substring search over key names (relative to keyPrefix), optionally
   * under a relative `prefix`. S3 can only list by prefix, so this pages through the
   * listing (1000 keys per request) and stops after `maxScanned` keys or `limit` matches.
   */
  async searchObjects(
    query: string,
    options: { prefix?: string; limit?: number; maxScanned?: number } = {}
  ): Promise<SearchResult> {
    const needle = query.toLowerCase();
    const limit = options.limit ?? 25;
    const maxScanned = options.maxScanned ?? 10_000;
    const fullPrefix = this.keyPrefix ? `${this.keyPrefix}/${options.prefix ?? ''}` : options.prefix;
    const objects: S3Object[] = [];
    let scanned = 0;
    let token: string | undefined;
    try {
      do {
        const response = await this.client.send(new ListObjectsV2Command({
          Bucket: this.config.bucket,
          Prefix: fullPrefix,
          MaxKeys: Math.min(1000, maxScanned - scanned),
          ContinuationToken: token
        }));
        const contents = response.Contents || [];
        for (let i = 0; i < contents.length; i++) {
          scanned++;
          const obj = contents[i];
          const key = stripKeyPrefix(this.keyPrefix, obj.Key!);
          if (!key.toLowerCase().includes(needle)) continue;
          objects.push({ key, size: obj.Size || 0, lastModified: obj.LastModified || new Date(), etag: obj.ETag || '' });
          if (objects.length >= limit) {
            // Complete only if nothing is left unexamined on this page or after it
            return { objects, scanned, complete: i === contents.length - 1 && response.IsTruncated !== true };
          }
        }
        token = response.IsTruncated ? response.NextContinuationToken : undefined;
      } while (token && scanned < maxScanned);
      return { objects, scanned, complete: !token };
    } catch (error) {
      logger.error('Failed to search S3 objects', { query, error: (error as Error).message });
      throw error;
    }
  }

  /**
   * Get metadata for a specific object
   */
  async getObjectMetadata(key: string): Promise<ObjectMetadata> {
    try {
      const fullKey = this.toFullKey(key);

      const command = new HeadObjectCommand({
        Bucket: this.config.bucket,
        Key: fullKey
      });

      const response = await this.client.send(command);

      logger.debug(`Retrieved metadata for: ${fullKey}`);

      return {
        contentType: response.ContentType || 'application/octet-stream',
        contentLength: response.ContentLength || 0,
        lastModified: response.LastModified || new Date(),
        etag: response.ETag || '',
        metadata: response.Metadata || {}
      };

    } catch (error) {
      logger.error('Failed to get object metadata', { key, error: (error as Error).message });
      throw error;
    }
  }

  /**
   * Whether an object exists. Only a NotFound/404 answer means "absent"; any other
   * failure (403, network, throttling) is rethrown so callers never overwrite an object
   * they merely could not see.
   */
  async objectExists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: this.toFullKey(key) }));
      return true;
    } catch (error) {
      if (isS3NotFoundError(error)) return false;
      throw error;
    }
  }

  /**
   * Rename an object by copying to new key and deleting old key
   */
  async renameObject(oldKey: string, newKey: string): Promise<void> {
    try {
      const fullOldKey = this.toFullKey(oldKey);
      const fullNewKey = this.toFullKey(newKey);

      // The new name decides what the bucket serves: same allow-list as uploads
      if (!this.isSupportedFileType(newKey)) {
        throw new Error(`File type not allowed: ${path.extname(newKey) || '(no extension)'}`);
      }
      // Copy-then-delete onto the same key would delete the file
      if (fullOldKey === fullNewKey) {
        throw new Error('The new key is the same as the old key.');
      }
      if (!(await this.objectExists(oldKey))) {
        throw new Error(`File not found: ${oldKey}`);
      }
      // Never overwrite: a rename must not destroy another file
      if (await this.objectExists(newKey)) {
        throw new Error(`${newKey} already exists. Delete it first or choose another name.`);
      }

      // Copy object to new key. CopySource must be URL-encoded (spaces, unicode, '+').
      // REPLACE sets the Content-Type from the new name; COPY would keep the old one, so an
      // .html renamed to .txt would still be served as a page.
      await this.copyPublicObject({
        Bucket: this.config.bucket,
        CopySource: `${this.config.bucket}/${encodeKeyForUrl(fullOldKey)}`,
        Key: fullNewKey,
        MetadataDirective: 'REPLACE',
        ContentType: this.getContentType(newKey)
      });

      // Delete old key
      const deleteCommand = new DeleteObjectCommand({
        Bucket: this.config.bucket,
        Key: fullOldKey
      });

      await this.client.send(deleteCommand);

      logger.info(`Renamed object: ${fullOldKey} -> ${fullNewKey}`);

    } catch (error) {
      logger.error('Failed to rename object', { oldKey, newKey, error: (error as Error).message });
      throw error;
    }
  }

  /**
   * Delete an object from S3
   */
  async deleteObject(key: string): Promise<void> {
    try {
      const fullKey = this.toFullKey(key);

      const command = new DeleteObjectCommand({
        Bucket: this.config.bucket,
        Key: fullKey
      });

      await this.client.send(command);

      logger.info(`Deleted object: ${fullKey}`);

    } catch (error) {
      logger.error('Failed to delete object', { key, error: (error as Error).message });
      throw error;
    }
  }

  /**
   * Get a public or signed URL for an object
   */
  async getObjectUrl(key: string, expiresIn?: number): Promise<string> {
    const fullKey = this.toFullKey(key);

    if (expiresIn) {
      // Generate signed URL with expiration
      const command = new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: fullKey
      });

      return await getSignedUrl(this.client, command, { expiresIn });
    } else {
      // Return public URL
      return this.generatePublicUrl(fullKey);
    }
  }
}