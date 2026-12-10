import { beforeEach, describe, expect, it, vi } from 'vitest';

// Record every command sent through the mocked S3 client
const { sent, sendImpl } = vi.hoisted(() => ({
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

import { S3Uploader } from '../lib/s3-uploader';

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
});
