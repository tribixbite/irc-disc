import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Bot from '../lib/bot';
import { validateConfig, unknownConfigKeys } from '../lib/config/schema';
import { MetricsServer } from '../lib/metrics-server';
import { MetricsCollector } from '../lib/metrics';

vi.mock('../lib/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const baseConfig = {
  server: 'irc.example.net',
  nickname: 'bridgebot',
  discordToken: 'token',
  channelMapping: { '#discord': '#irc' },
};

describe('config schema', () => {
  it('keeps the option groups the bot reads instead of stripping them', () => {
    const validated = validateConfig({
      ...baseConfig,
      mentions: { enabled: false },
      metrics: { enabled: true, port: 9100 },
      rateLimiting: { enabled: false },
      pmThreadCacheSize: 50,
      s3: { bucket: 'b', accessKeyId: 'a', secretAccessKey: 's', keyPrefix: 'irc/' },
    });

    expect(validated.mentions).toEqual({ enabled: false });
    expect(validated.metrics).toMatchObject({ enabled: true, port: 9100, host: '127.0.0.1' });
    expect(validated.rateLimiting?.enabled).toBe(false);
    expect(validated.pmThreadCacheSize).toBe(50);
    // endpoint is optional (plain AWS S3) and keyPrefix survives validation
    expect(validated.s3?.keyPrefix).toBe('irc/');
  });

  it('passes unknown keys through and reports them', () => {
    const raw = { ...baseConfig, channelMaping: {} };
    expect(validateConfig(raw)).toHaveProperty('channelMaping');
    expect(unknownConfigKeys(raw)).toEqual(['channelMaping']);
  });
});

describe('IRC client options', () => {
  it('applies top-level connection settings over ircOptions and keeps bridge-owned settings', () => {
    const bot = new Bot({
      ...baseConfig,
      port: 6697,
      secure: true,
      sasl: { username: 'account', password: 'hunter2' },
      ircOptions: { port: 6667, userName: 'ident', realName: 'Real', channels: ['#other'], retryCount: 10 },
    });

    const options = bot.buildIrcClientOptions();

    expect(options.port).toBe(6697);
    expect(options.sasl).toBe(true);
    expect(options.userName).toBe('account'); // SASL account, not the nickname
    expect(options.password).toBe('hunter2');
    expect(options.realName).toBe('Real');
    expect(options.channels).toEqual(['#irc']); // channel mapping always wins
    expect(options.retryCount).toBe(0);
    expect(options.autoConnect).toBe(false);
    expect(options.secure).toEqual({ servername: 'irc.example.net' }); // SNI for resolved IP
    expect(bot.ircPassword).toBe('hunter2');
  });

  it('defaults userName to the nickname and leaves TLS off unless requested', () => {
    const options = new Bot(baseConfig).buildIrcClientOptions();
    expect(options.userName).toBe('bridgebot');
    expect(options.secure).toBe(false);
  });

  it('honours rateLimiting.enabled = false', () => {
    const bot = new Bot({ ...baseConfig, rateLimiting: { enabled: false } });
    for (let i = 0; i < 50; i++) {
      expect(bot.rateLimiter.checkMessage('u1', 'user', 'same message')).toBeNull();
    }
    bot.rateLimiter.destroy();
  });
});

describe('MetricsServer', () => {
  let server: MetricsServer | undefined;

  afterEach(() => {
    server?.stop();
    server = undefined;
  });

  const startServer = async (token?: string): Promise<{ port: number; address: string }> => {
    server = new MetricsServer(new MetricsCollector(null), 0, '127.0.0.1', token);
    server.start();
    const httpServer = (server as unknown as { server: http.Server }).server;
    await new Promise<void>((resolve) => httpServer.once('listening', resolve));
    const info = httpServer.address() as AddressInfo;
    return { port: info.port, address: info.address };
  };

  const get = async (port: number, path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
    return { status: response.status, cors: response.headers.get('access-control-allow-origin'), body: await response.text() };
  };

  it('binds to loopback and sends no CORS headers', async () => {
    const { port, address } = await startServer();
    expect(address).toBe('127.0.0.1');
    const res = await get(port, '/metrics');
    expect(res.status).toBe(200);
    expect(res.cors).toBeNull();
  });

  it('requires the bearer token for metrics but not for /health', async () => {
    const { port } = await startServer('a-very-long-secret-token');
    expect((await get(port, '/health')).status).toBe(200);
    expect((await get(port, '/metrics')).status).toBe(401);
    expect((await get(port, '/metrics', { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await get(port, '/metrics', { Authorization: 'Bearer a-very-long-secret-token' })).status).toBe(200);
  });

  it('reports user counts, not identities, in /metrics/detailed', async () => {
    const { port } = await startServer();
    const body = JSON.parse((await get(port, '/metrics/detailed')).body) as Record<string, unknown>;
    expect(typeof body.uniqueDiscordUsers).toBe('number');
    expect(typeof body.uniqueIRCUsers).toBe('number');
    expect(body).not.toHaveProperty('userActivity');
  });
});
