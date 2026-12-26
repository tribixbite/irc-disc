import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { S3Uploader, S3Config, servedAs } from '../lib/s3-uploader';

// Type helper to access private members for testing
interface S3UploaderWithPrivates {
  generateFilename(originalFilename: string): string;
  generatePublicUrl(key: string): string;
  config: S3Config & { signedUrlExpiry?: number; keyPrefix?: string; forcePathStyle?: boolean };
}

// Mock AWS SDK
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn(() => ({
    send: vi.fn()
  })),
  PutObjectCommand: vi.fn()
}));

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => Promise.resolve('https://signed-url.example.com'))
}));

describe('S3Uploader', () => {
  let s3Config: S3Config;
  let uploader: S3Uploader;

  beforeEach(() => {
    s3Config = {
      region: 'us-east-1',
      bucket: 'test-bucket',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key'
    };
    
    // Don't initialize uploader here to allow for different configs per test
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('Configuration Validation', () => {
    it('should validate complete S3 config', () => {
      const validation = S3Uploader.validateConfig(s3Config);
      expect(validation.valid).toBe(true);
      expect(validation.errors).toHaveLength(0);
    });

    it('should reject incomplete S3 config', () => {
      const incompleteConfig = { region: 'us-east-1' };
      const validation = S3Uploader.validateConfig(incompleteConfig);
      expect(validation.valid).toBe(false);
      expect(validation.errors).toContain('S3 bucket name is required');
      expect(validation.errors).toContain('S3 access key ID is required');
      expect(validation.errors).toContain('S3 secret access key is required');
    });

    it('should handle empty config', () => {
      const validation = S3Uploader.validateConfig({});
      expect(validation.valid).toBe(false);
      expect(validation.errors).toHaveLength(4);
    });
  });

  describe('servedAs', () => {
    it('serves images, PDFs, text, Markdown and media inline', () => {
      expect(servedAs('image.JPG')).toEqual({ ContentType: 'image/jpeg' });
      expect(servedAs('image.webp')).toEqual({ ContentType: 'image/webp' });
      expect(servedAs('document.pdf')).toEqual({ ContentType: 'application/pdf' });
      expect(servedAs('text.txt')).toEqual({ ContentType: 'text/plain; charset=utf-8' });
      expect(servedAs('notes.md')).toEqual({ ContentType: 'text/plain; charset=utf-8' });
      expect(servedAs('clip.webm')).toEqual({ ContentType: 'video/webm' });
    });

    it('stores every other type as a download', () => {
      const download = { ContentType: 'application/octet-stream', ContentDisposition: 'attachment' };
      for (const name of ['part.3mf', 'part.STL', 'setup.exe', 'file.xyz', 'filename', 'x.svg', 'x.xml', 'x.js', 'x.html']) {
        expect(servedAs(name)).toEqual(download);
      }
    });

    it('serves HTML as a page only with allowHtml', () => {
      expect(servedAs('page.htm', true)).toEqual({ ContentType: 'text/html; charset=utf-8' });
      // the opt-in covers HTML only, not other active content
      expect(servedAs('x.svg', true).ContentDisposition).toBe('attachment');
    });

    it('follows the uploader config', () => {
      expect(new S3Uploader(s3Config).servedAs('a.html').ContentDisposition).toBe('attachment');
      expect(new S3Uploader({ ...s3Config, allowHtml: true }).servedAs('a.html').ContentType).toMatch(/^text\/html/);
    });
  });

  describe('Filename Generation', () => {
    beforeEach(() => {
      uploader = new S3Uploader(s3Config);
    });

    it('should generate unique filenames', () => {
      // Generate multiple filenames
      const filename1 = (uploader as unknown as S3UploaderWithPrivates).generateFilename('test.jpg');
      const filename2 = (uploader as unknown as S3UploaderWithPrivates).generateFilename('test.jpg');
      
      expect(filename1).not.toBe(filename2);
      expect(filename1).toMatch(/test_\d+_[a-f0-9]{8}\.jpg/);
      expect(filename2).toMatch(/test_\d+_[a-f0-9]{8}\.jpg/);
    });

    it('should sanitize filenames', () => {
      const filename = (uploader as unknown as S3UploaderWithPrivates).generateFilename('test file@#$%.jpg');
      expect(filename).toMatch(/test_file_\d+_[a-f0-9]{8}\.jpg/);
    });

    it('should preserve file extensions', () => {
      const filename = (uploader as unknown as S3UploaderWithPrivates).generateFilename('image.PNG');
      expect(filename).toMatch(/\.PNG$/);
    });

    it('should handle files without extensions', () => {
      const filename = (uploader as unknown as S3UploaderWithPrivates).generateFilename('filename');
      expect(filename).toMatch(/filename_\d+_[a-f0-9]{8}$/);
    });
  });

  describe('Content Type Detection', () => {
    it('should detect image content types', () => {
      expect(servedAs('image.jpg').ContentType).toBe('image/jpeg');
      expect(servedAs('image.png').ContentType).toBe('image/png');
      expect(servedAs('image.gif').ContentType).toBe('image/gif');
    });

    it('should detect document content types', () => {
      expect(servedAs('document.pdf').ContentType).toBe('application/pdf');
      expect(servedAs('data.json').ContentType).toBe('application/json');
      expect(servedAs('text.txt').ContentType).toBe('text/plain; charset=utf-8');
    });

    it('should handle unknown extensions', () => {
      expect(servedAs('file.unknown').ContentType).toBe('application/octet-stream');
    });

    it('should be case insensitive', () => {
      expect(servedAs('IMAGE.JPG').ContentType).toBe('image/jpeg');
      expect(servedAs('Document.PDF').ContentType).toBe('application/pdf');
    });
  });

  describe('URL Generation', () => {
    it('should generate standard AWS S3 URLs', () => {
      uploader = new S3Uploader(s3Config);
      const url = (uploader as unknown as S3UploaderWithPrivates).generatePublicUrl('test/file.jpg');
      expect(url).toBe('https://test-bucket.s3.us-east-1.amazonaws.com/test/file.jpg');
    });

    it('should generate URLs with custom endpoint', () => {
      const configWithEndpoint = {
        ...s3Config,
        endpoint: 'https://nyc3.digitaloceanspaces.com'
      };
      uploader = new S3Uploader(configWithEndpoint);
      const url = (uploader as unknown as S3UploaderWithPrivates).generatePublicUrl('test/file.jpg');
      expect(url).toBe('https://nyc3.digitaloceanspaces.com/test-bucket/test/file.jpg');
    });

    it('should generate URLs with custom public URL base', () => {
      const configWithCustomUrl = {
        ...s3Config,
        publicUrlBase: 'https://cdn.example.com'
      };
      uploader = new S3Uploader(configWithCustomUrl);
      const url = (uploader as unknown as S3UploaderWithPrivates).generatePublicUrl('test/file.jpg');
      expect(url).toBe('https://cdn.example.com/test/file.jpg');
    });

    it('should handle trailing slashes in custom URLs', () => {
      const configWithTrailingSlash = {
        ...s3Config,
        publicUrlBase: 'https://cdn.example.com/',
        endpoint: 'https://s3.example.com/'
      };
      uploader = new S3Uploader(configWithTrailingSlash);
      const url = (uploader as unknown as S3UploaderWithPrivates).generatePublicUrl('test/file.jpg');
      expect(url).toBe('https://cdn.example.com/test/file.jpg');
    });
  });

  describe('Configuration Loading', () => {
    it('should prefer explicit config over defaults', () => {
      const configWithDefaults = {
        ...s3Config,
        signedUrlExpiry: 7200 // 2 hours
      };
      uploader = new S3Uploader(configWithDefaults);
      expect((uploader as unknown as S3UploaderWithPrivates).config.signedUrlExpiry).toBe(7200);
    });

    it('should use default values when not specified', () => {
      uploader = new S3Uploader(s3Config);
      expect((uploader as unknown as S3UploaderWithPrivates).config.signedUrlExpiry).toBe(3600); // 1 hour default
    });

    it('should handle optional configuration', () => {
      const minimalConfig = {
        ...s3Config,
        keyPrefix: 'uploads/',
        forcePathStyle: true
      };
      uploader = new S3Uploader(minimalConfig);
      expect((uploader as unknown as S3UploaderWithPrivates).config.keyPrefix).toBe('uploads/');
      expect((uploader as unknown as S3UploaderWithPrivates).config.forcePathStyle).toBe(true);
    });
  });
});