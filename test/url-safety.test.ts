import { describe, expect, it, vi } from 'vitest';
import https from 'https';
import { UnsafeUrlError, assertSafeEndpoint, createPublicOnlyLookup, isPrivateAddress, parseEndpointUrl } from '../lib/url-safety';

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '198.18.0.1', '192.0.2.10',
    '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1', '::127.0.0.1',
    '64:ff9b::10.0.0.1', '[::1]', '2001:db8::1',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each([
    '8.8.8.8', '1.1.1.1', '52.216.0.1', '172.32.0.1', '172.15.255.255', '100.128.0.1', '169.255.0.1',
    '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8', '64:ff9b::8.8.8.8',
  ])('allows public %s', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });
});

describe('assertSafeEndpoint', () => {
  const publicResolver = vi.fn(async (_host: string) => Promise.resolve(['52.216.0.1']));

  it('accepts a public https endpoint and checks its resolved addresses', async () => {
    const url = await assertSafeEndpoint('https://s3.example.com', publicResolver);
    expect(url.hostname).toBe('s3.example.com');
    expect(publicResolver).toHaveBeenCalledWith('s3.example.com');
  });

  it.each([
    ['http://s3.example.com', /https/],
    ['ftp://s3.example.com', /https/],
    ['not a url', /valid URL/],
    ['https://user:pass@s3.example.com', /credentials/],
    ['https://127.0.0.1:9000', /private/],
    ['https://169.254.169.254/latest/meta-data', /private/],
    ['https://[::1]', /private/],
    ['https://[::ffff:10.0.0.1]', /private/],
    ['https://localhost:9000', /local name/],
    ['https://minio.localhost', /local name/],
    ['https://metadata.google.internal', /local name/],
    ['https://nas.local', /local name/],
  ])('rejects %s', async (endpoint, message) => {
    await expect(assertSafeEndpoint(endpoint, publicResolver)).rejects.toThrow(message);
    await expect(assertSafeEndpoint(endpoint, publicResolver)).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it('rejects a name if any resolved address is private', async () => {
    const resolver = async (_host: string) => Promise.resolve(['52.216.0.1', '10.0.0.5']);
    await expect(assertSafeEndpoint('https://s3.example.com', resolver)).rejects.toThrow(/resolves to a private/);
  });

  it('rejects names that do not resolve', async () => {
    const failing = async (_host: string): Promise<string[]> =>
      Promise.reject(Object.assign(new Error('nope'), { code: 'ENOTFOUND' }));
    await expect(assertSafeEndpoint('https://nx.example.com', failing)).rejects.toThrow(/ENOTFOUND/);
    await expect(assertSafeEndpoint('https://nx.example.com', async () => Promise.resolve([]))).rejects.toThrow(/did not resolve/);
  });

  it('accepts a public IP literal without a lookup', async () => {
    const resolver = vi.fn(async (_host: string) => Promise.resolve(['10.0.0.1']));
    await expect(assertSafeEndpoint('https://52.216.0.1', resolver)).resolves.toBeInstanceOf(URL);
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe('createPublicOnlyLookup (connection-time check against DNS rebinding)', () => {
  /** A dns.lookup stand-in that always answers with `addresses`. */
  const fakeDns = (addresses: string[]) =>
    vi.fn((_host: string, _opts: unknown, cb: (err: Error | null, list: Array<{ address: string; family: number }>) => void) =>
      cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))));

  /** Run the lookup the way net.connect does and collect the callback arguments. */
  const run = async (addresses: string[], all: boolean) =>
    new Promise<{ err: NodeJS.ErrnoException | null; result: unknown; family?: number }>((resolve) => {
      const lookup = createPublicOnlyLookup(fakeDns(addresses) as never);
      lookup('s3.example.com', { all } as never, ((err: NodeJS.ErrnoException | null, result: unknown, family?: number) =>
        resolve({ err, result, family })) as never);
    });

  it('passes public addresses through, single or all', async () => {
    expect(await run(['52.216.0.1', '2606:4700::1'], false)).toEqual({ err: null, result: '52.216.0.1', family: 4 });
    const all = await run(['52.216.0.1', '2606:4700::1'], true);
    expect(all.err).toBeNull();
    expect(all.result).toEqual([{ address: '52.216.0.1', family: 4 }, { address: '2606:4700::1', family: 6 }]);
  });

  it.each([[['10.0.0.5']], [['52.216.0.1', '169.254.169.254']], [['::1']], [[]]])('refuses %j', async (addresses) => {
    const { err } = await run(addresses, false);
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect(err?.code).toBe('EPRIVATEADDRESS');
  });

  it('works as an https.Agent lookup: a re-pointed name never gets a connection', async () => {
    const agent = new https.Agent({ lookup: createPublicOnlyLookup(fakeDns(['127.0.0.1']) as never) });
    const error = await new Promise<NodeJS.ErrnoException>((resolve) => {
      https.get({ host: 'rebound.example', port: 443, agent, timeout: 2000 }, () => resolve(new Error('connected') as never))
        .on('error', resolve);
    });
    expect(error.code).toBe('EPRIVATEADDRESS');
    agent.destroy();
  });
});

describe('parseEndpointUrl (operator allowPrivateS3Endpoints)', () => {
  it('accepts http and private hosts', () => {
    expect(parseEndpointUrl('http://192.168.1.5:9000').host).toBe('192.168.1.5:9000');
    expect(parseEndpointUrl('https://minio.local').hostname).toBe('minio.local');
  });

  it.each(['ftp://x', 'not a url', 'https://user:pw@s3.example.com'])('refuses %s', (url) => {
    expect(() => parseEndpointUrl(url)).toThrow(UnsafeUrlError);
  });
});
