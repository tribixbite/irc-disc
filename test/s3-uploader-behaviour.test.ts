import { beforeEach, describe, expect, it, vi } from 'vitest';

// Record every command sent through the mocked S3 client
const { sent, sendImpl, clientConfigs } = vi.hoisted(() => ({
  clientConfigs: [] as Array<Record<string, unknown>>,
  sent: [] as Array<{ type: string; input: Record<string, unknown> }>,
  sendImpl: { current: async (_command: { type: string; input: Record<string, unknown> }): Promise<unknown> => Promise.resolve({}) },
}));

vi.mock('@aws-sdk/client-s3', () => {
  const command = (type: string) =>
    class {
      type = type;
      constructor(public input: Record<string, unknown>) {}
    };
  return {
    S3Client: class {
      constructor(config: Record<string, unknown>) {
        clientConfigs.push(config);
      }
      async send(cmd: { type: string; input: Record<string, unknown> }) {
        sent.push(cmd);
        return sendImpl.current(cmd);
      }
    },
    PutObjectCommand: command('put'),
    DeleteObjectCommand: command('delete'),
    ListObjectsV2Command: command('list'),
    HeadObjectCommand: command('head'),
    CopyObjectCommand: command('copy'),
    GetObjectCommand: command('get'),
  };
});

vi.mock('../lib/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { Agent } from 'https';
import { S3Uploader } from '../lib/s3-uploader';
import { publicOnlyLookup } from '../lib/url-safety';

/** HeadObject 404 for these full keys (rename targets must not exist); everything else succeeds. */
const absent = (...keys: string[]) => async (cmd: { type: string; input: Record<string, unknown> }) =>
  cmd.type === 'head' && keys.includes(cmd.input.Key as string)
    ? Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
    : Promise.resolve({});

const config = { region: 'us-east-1', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' };

describe('S3Uploader behaviour', () => {
  beforeEach(() => {
    sent.length = 0;
    sendImpl.current = async () => Promise.resolve({});
  });

  it('retries without an ACL when the bucket has ACLs disabled, and remembers it', async () => {
    sendImpl.current = async (cmd) => {
      if (cmd.type === 'put' && cmd.input.ACL) {
        throw Object.assign(new Error('The bucket does not allow ACLs'), { name: 'AccessControlListNotSupported' });
      }
      return Promise.resolve({});
    };
    const uploader = new S3Uploader({ ...config, rateLimiter: null });

    expect((await uploader.uploadFile('u', Buffer.from('x'), 'a.png')).success).toBe(true);
    expect((await uploader.uploadFile('u', Buffer.from('y'), 'b.png')).success).toBe(true);

    const acls = sent.filter((c) => c.type === 'put').map((c) => c.input.ACL);
    expect(acls).toEqual(['public-read', undefined, undefined]);
  });

  it('removes the connection-test object after writing it', async () => {
    const uploader = new S3Uploader({ ...config, rateLimiter: null });
    expect((await uploader.testConnection()).success).toBe(true);
    const [put, del] = sent;
    expect(put.type).toBe('put');
    expect(del).toMatchObject({ type: 'delete', input: { Key: put.input.Key } });
  });

  it('does not rate limit when the caller enforces limits (rateLimiter: null)', async () => {
    const uploader = new S3Uploader({ ...config, rateLimiter: null });
    for (let i = 0; i < 10; i++) {
      expect((await uploader.uploadFile('same-user', Buffer.from('x'), `${i}.png`)).success).toBe(true);
    }
  });

  it('rejects active-content file types such as .svg and .html', async () => {
    const uploader = new S3Uploader({ ...config, rateLimiter: null });
    for (const name of ['x.svg', 'x.html', 'x.xml', 'x']) {
      const result = await uploader.uploadFile('u', Buffer.from('<svg/>'), 'a.png', name);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not allowed/);
    }
    expect(sent).toHaveLength(0);
  });

  it('sets Content-Type from the stored name, ignoring any type a caller passes', async () => {
    const uploader = new S3Uploader({ ...config, rateLimiter: null });
    // A Discord attachment's contentType is sender-controlled: an extra argument such as
    // 'text/html' (what bot.ts used to forward) must not reach S3
    const upload = uploader.uploadFile.bind(uploader) as (...args: unknown[]) => ReturnType<S3Uploader['uploadFile']>;
    expect((await upload('u', Buffer.from('<script>'), 'a.txt', 'a.txt', 'text/html')).success).toBe(true);
    expect((await uploader.uploadFile('u', Buffer.from('x'), 'b.PNG')).success).toBe(true);
    const types = sent.filter((c) => c.type === 'put').map((c) => c.input.ContentType);
    expect(types).toEqual(['text/plain; charset=utf-8', 'image/png']);
  });

  it('renames without an ACL when the bucket has ACLs disabled', async () => {
    sendImpl.current = async (cmd) => {
      if (cmd.type === 'copy' && cmd.input.ACL) {
        throw Object.assign(new Error('The bucket does not allow ACLs'), { name: 'AccessControlListNotSupported' });
      }
      return absent('b.png')(cmd);
    };
    const uploader = new S3Uploader({ ...config, rateLimiter: null });
    await uploader.renameObject('a.png', 'b.png');
    const copies = sent.filter((c) => c.type === 'copy').map((c) => c.input.ACL);
    expect(copies).toEqual(['public-read', undefined]);
    expect(sent.at(-1)).toMatchObject({ type: 'delete', input: { Key: 'a.png' } });
  });

  it('refuses HTML unless allowHtml is set', async () => {
    const strict = new S3Uploader({ ...config, rateLimiter: null });
    expect((await strict.uploadFile('u', Buffer.from('<p>'), 'a.html')).success).toBe(false);
    await expect(strict.renameObject('a.txt', 'a.html')).rejects.toThrow(/not allowed/);
    expect(sent).toHaveLength(0);
    const html = new S3Uploader({ ...config, rateLimiter: null, allowHtml: true });
    expect((await html.uploadFile('u', Buffer.from('<p>'), 'a.html', 'a.htm')).success).toBe(true);
    expect(sent[0].input).toMatchObject({ Key: 'a.htm', ContentType: 'text/html; charset=utf-8' });
  });

  it('refuses Markdown unless allowMarkdown is set, then serves it as UTF-8 plain text', async () => {
    const strict = new S3Uploader({ ...config, rateLimiter: null });
    const refused = await strict.uploadFile('u', Buffer.from('# hi'), 'notes.md');
    expect(refused.success).toBe(false);
    expect(sent).toHaveLength(0);
    const md = new S3Uploader({ ...config, rateLimiter: null, allowMarkdown: true });
    expect(md.allowsMarkdown).toBe(true);
    expect((await md.uploadFile('u', Buffer.from('# hi'), 'notes.md', 'notes.md')).success).toBe(true);
    expect((await md.uploadFile('u', Buffer.from('# hi'), 'README.MARKDOWN', 'README.MARKDOWN')).success).toBe(true);
    expect(sent.map((c) => c.input)).toMatchObject([
      { Key: 'notes.md', ContentType: 'text/plain; charset=utf-8' },
      { Key: 'README.MARKDOWN', ContentType: 'text/plain; charset=utf-8' },
    ]);
    // Markdown opt-in does not open the door to HTML
    expect((await md.uploadFile('u', Buffer.from('<p>'), 'a.html')).success).toBe(false);
  });

  describe('searchObjects', () => {
    const page = (keys: string[], next?: string) => ({ Contents: keys.map((Key) => ({ Key, Size: 1 })), IsTruncated: !!next, NextContinuationToken: next });

    it('reports an incomplete scan when it stops at the match limit mid-page', async () => {
      sendImpl.current = async () => Promise.resolve(page(['x1.png', 'x2.png', 'y.png']));
      const uploader = new S3Uploader({ ...config, rateLimiter: null });
      const result = await uploader.searchObjects('x', { limit: 1 });
      expect(result).toMatchObject({ scanned: 1, complete: false });
      expect(result.objects.map((o) => o.key)).toEqual(['x1.png']);
    });

    it('is complete when the limit is reached on the very last key', async () => {
      sendImpl.current = async () => Promise.resolve(page(['a.png', 'x.png']));
      const uploader = new S3Uploader({ ...config, rateLimiter: null });
      expect(await uploader.searchObjects('X', { limit: 1 })).toMatchObject({ scanned: 2, complete: true });
    });

    it('stops at maxScanned and asks S3 for no more than that', async () => {
      sendImpl.current = async (cmd) => Promise.resolve(page(Array.from({ length: cmd.input.MaxKeys as number }, (_, i) => `f${i}.png`), 'more'));
      const uploader = new S3Uploader({ ...config, rateLimiter: null });
      const result = await uploader.searchObjects('nomatch', { maxScanned: 1500 });
      expect(sent.map((c) => c.input.MaxKeys)).toEqual([1000, 500]);
      expect(result).toMatchObject({ scanned: 1500, complete: false, objects: [] });
    });
  });

  it('connects through the public-only lookup only when publicAddressesOnly is set', () => {
    clientConfigs.length = 0;
    new S3Uploader({ ...config, rateLimiter: null, endpoint: 'https://s3.example.com', publicAddressesOnly: true });
    new S3Uploader({ ...config, rateLimiter: null, endpoint: 'http://minio:9000' });
    const [guarded, open] = clientConfigs as Array<{ requestHandler?: { httpsAgent: InstanceType<typeof Agent> & { options: { lookup?: unknown } } } }>;
    expect(guarded.requestHandler?.httpsAgent).toBeInstanceOf(Agent);
    expect(guarded.requestHandler?.httpsAgent.options.lookup).toBe(publicOnlyLookup);
    expect(open.requestHandler).toBeUndefined();
  });

  it('rejects invalid keys before contacting S3', async () => {
    const uploader = new S3Uploader({ ...config, rateLimiter: null });
    expect((await uploader.uploadFile('u', Buffer.from('x'), 'a.png', '../a.png')).success).toBe(false);
    await expect(uploader.getObjectMetadata('a//b.png')).rejects.toThrow(/empty path segment/);
    await expect(uploader.deleteObject('a\\b.png')).rejects.toThrow(/separator/);
    expect(sent).toHaveLength(0);
  });

  it('URL-encodes key segments in public URLs and copy sources', async () => {
    const uploader = new S3Uploader({ ...config, rateLimiter: null });
    const result = await uploader.uploadFile('u', Buffer.from('x'), 'a.png', 'my photos/cat #1.png');
    expect(result.url).toBe('https://b.s3.us-east-1.amazonaws.com/my%20photos/cat%20%231.png');
    sendImpl.current = absent('c.png');
    await uploader.renameObject('a b.png', 'c.png');
    expect(sent.find((c) => c.type === 'copy')?.input.CopySource).toBe('b/a%20b.png');
  });

  describe('keyPrefix', () => {
    const prefixed = { ...config, rateLimiter: null, keyPrefix: '/guild-1/' };

    it('adds the prefix exactly once and returns relative keys from uploads', async () => {
      const uploader = new S3Uploader(prefixed);
      const result = await uploader.uploadFile('u', Buffer.from('x'), 'a.png', 'docs/a.png');
      expect(sent[0].input.Key).toBe('guild-1/docs/a.png');
      expect(result.key).toBe('docs/a.png');
      expect(result.url).toBe('https://b.s3.us-east-1.amazonaws.com/guild-1/docs/a.png');
    });

    it('lists under "<prefix>/" and strips it, so listed keys round-trip', async () => {
      sendImpl.current = async (cmd) => {
        if (cmd.type === 'list') {
          return Promise.resolve({
            Contents: [{ Key: 'guild-1/docs/a.png', Size: 1 }, { Key: 'guild-1/b.txt', Size: 2 }],
            IsTruncated: false,
          });
        }
        return absent('guild-1/docs/c.png')(cmd);
      };
      const uploader = new S3Uploader(prefixed);

      const listed = await uploader.listObjects();
      expect(sent[0].input.Prefix).toBe('guild-1/');
      expect(listed.objects.map((o) => o.key)).toEqual(['docs/a.png', 'b.txt']);

      await uploader.listObjects('docs/');
      expect(sent[1].input.Prefix).toBe('guild-1/docs/');

      // Feed a listed key back into info / rename / delete: the prefix is not doubled
      sent.length = 0;
      await uploader.getObjectMetadata(listed.objects[0].key);
      await uploader.renameObject(listed.objects[0].key, 'docs/c.png');
      await uploader.deleteObject(listed.objects[1].key);
      expect(sent.map((c) => [c.type, c.input.Key, c.input.CopySource])).toEqual([
        ['head', 'guild-1/docs/a.png', undefined],
        // rename: source exists, target does not
        ['head', 'guild-1/docs/a.png', undefined],
        ['head', 'guild-1/docs/c.png', undefined],
        ['copy', 'guild-1/docs/c.png', 'b/guild-1/docs/a.png'],
        ['delete', 'guild-1/docs/a.png', undefined],
        ['delete', 'guild-1/b.txt', undefined],
      ]);
      expect(await uploader.getObjectUrl('b.txt')).toBe('https://b.s3.us-east-1.amazonaws.com/guild-1/b.txt');
    });

    it('counts the prefix against the 1024-byte key limit', async () => {
      const uploader = new S3Uploader(prefixed);
      // 'guild-1/' is 8 bytes, so 1017 + 8 > 1024
      await expect(uploader.deleteObject('a'.repeat(1017))).rejects.toThrow(/too long/);
      await uploader.deleteObject('a'.repeat(1016));
      expect(sent).toHaveLength(1);
    });

    it('refuses an unusable configured prefix', () => {
      expect(() => new S3Uploader({ ...prefixed, keyPrefix: 'a/../b' })).toThrow(/\.\./);
    });
  });

  describe('objectExists', () => {
    const uploader = () => new S3Uploader({ ...config, rateLimiter: null });

    it('is true when HeadObject succeeds', async () => {
      await expect(uploader().objectExists('a.png')).resolves.toBe(true);
    });

    it.each([
      Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }),
      Object.assign(new Error('Unknown'), { name: 'Unknown', $metadata: { httpStatusCode: 404 } }),
      Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }),
    ])('is false only for a not-found answer (%s)', async (error) => {
      sendImpl.current = async () => Promise.reject(error);
      await expect(uploader().objectExists('a.png')).resolves.toBe(false);
    });

    it('rethrows other errors (403, network) instead of reporting "absent"', async () => {
      sendImpl.current = async () =>
        Promise.reject(Object.assign(new Error('Forbidden'), { name: '403', $metadata: { httpStatusCode: 403 } }));
      await expect(uploader().objectExists('a.png')).rejects.toThrow('Forbidden');
      sendImpl.current = async () => Promise.reject(new Error('socket hang up'));
      await expect(uploader().objectExists('a.png')).rejects.toThrow('socket hang up');
    });
  });
});
