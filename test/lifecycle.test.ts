import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import irc from 'irc-upd';
import discord from 'discord.js';
import Bot from '../lib/bot';
import { RecoveryManager } from '../lib/recovery-manager';
import createDiscordStub from './stubs/discord-stub';
import createWebhookStub from './stubs/webhook-stub';
import ClientStub from './stubs/irc-client-stub';
import config from './fixtures/single-test-config.json';

vi.mock('../lib/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), level: 'info' },
}));

type BotInternals = {
  ircHealthCheckInterval?: NodeJS.Timeout;
  resolveViaGetent: () => Promise<string>;
};

describe('IRC/Discord lifecycle', () => {
  let bot: Bot;
  let say: ReturnType<typeof vi.fn>;
  let send: ReturnType<typeof vi.fn>;
  let join: ReturnType<typeof vi.fn>;

  const startBot = async (extra: Record<string, unknown> = {}) => {
    bot = new Bot({ ...config, ...extra });
    bot.sendToDiscord = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(bot as unknown as BotInternals, 'resolveViaGetent').mockResolvedValue('203.0.113.1');
    await bot.connect();
    await vi.waitFor(() => expect(bot.ircClient).toBeDefined());
  };

  beforeEach(() => {
    say = vi.fn();
    send = vi.fn();
    join = vi.fn();
    irc.Client = ClientStub as typeof irc.Client;
    discord.Client = createDiscordStub(vi.fn()) as never;
    discord.WebhookClient = createWebhookStub(vi.fn()) as never;
    ClientStub.prototype.say = say;
    ClientStub.prototype.send = send;
    ClientStub.prototype.join = join;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await bot?.disconnect();
  });

  describe('NickServ GHOST', () => {
    const nickInUse = () =>
      bot.ircClient.emit('raw', { rawCommand: '433', args: ['*', config.nickname, 'Nickname is already in use'] });

    it('sends GHOST at most once per connection, however many 433s arrive', async () => {
      await startBot({ password: 'pw' });
      nickInUse();
      nickInUse();
      nickInUse();
      const ghosts = say.mock.calls.filter(([target, text]) => target === 'NickServ' && String(text).startsWith('GHOST'));
      expect(ghosts).toEqual([['NickServ', `GHOST ${config.nickname} pw`]]);
    });

    it('never sends GHOST without a password or when opted out', async () => {
      await startBot();
      nickInUse();
      await bot.disconnect();

      await startBot({ password: 'pw', nickServGhost: false });
      nickInUse();
      expect(say).not.toHaveBeenCalledWith('NickServ', expect.anything());
    });

    it('identifies only after the nick is actually reclaimed', async () => {
      await startBot({ password: 'pw' });
      bot.ircClient.nick = 'fallback_'; // registered under a fallback nick
      nickInUse();
      expect(say).not.toHaveBeenCalledWith('NickServ', 'IDENTIFY pw');

      // NickServ confirms; we request the nick and the server grants it
      bot.ircClient.emit('notice', 'NickServ', 'fallback_', `${config.nickname} has been ghosted.`);
      expect(send).toHaveBeenCalledWith('NICK', config.nickname);
      bot.ircClient.nick = config.nickname;
      bot.ircClient.emit('nick', 'fallback_', config.nickname, []);

      expect(say).toHaveBeenCalledWith('NickServ', 'IDENTIFY pw');
    });

    it('does not IDENTIFY over SASL (the account is already authenticated)', async () => {
      await startBot({ sasl: { username: 'acct', password: 'pw' } });
      nickInUse();
      bot.ircClient.nick = config.nickname;
      bot.ircClient.emit('nick', 'fallback_', config.nickname, []);
      expect(say).not.toHaveBeenCalledWith('NickServ', 'IDENTIFY pw');
    });
  });

  it('rejoins a bridged channel after being kicked, with its channel key', async () => {
    await startBot();
    vi.useFakeTimers();
    bot.ircClient.nick = config.nickname;
    bot.ircClient.emit('kick', '#irc', config.nickname, 'op', 'bye');
    expect(join).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(join).toHaveBeenCalledWith('#irc channelKey');
  });

  it('starts the IRC supervisor at connect, before any registration', async () => {
    await startBot();
    expect((bot as unknown as BotInternals).ircHealthCheckInterval).toBeDefined();
  });

  it('disconnects cleanly even if the IRC client was never created', async () => {
    bot = new Bot(config);
    await expect(bot.disconnect()).resolves.toBeUndefined();
  });

  it('does not treat a deliberate shutdown as an IRC failure', async () => {
    await startBot();
    const recordFailure = vi.spyOn(bot.recoveryManager, 'recordFailure');
    const client = bot.ircClient;
    await bot.disconnect();
    client.emit('abort');
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('only escalates Discord problems discord.js will not recover from itself', async () => {
    await startBot();
    const recordFailure = vi.spyOn(bot.recoveryManager, 'recordFailure').mockImplementation(() => {});

    bot.discord.emit('error', new Error('transient'));
    expect(recordFailure).not.toHaveBeenCalled();

    bot.discord.emit('shardDisconnect', { code: 4004 } as never, 0);
    expect(recordFailure).toHaveBeenCalledWith('discord', expect.any(Error));
  });
});

describe('RecoveryManager', () => {
  const fastConfig = { maxRetries: 2, baseDelay: 1, maxDelay: 2, jitterRange: 0, attemptTimeout: 50, circuitBreakerThreshold: 99 };

  it('emits recoveryFailed once every attempt has failed', async () => {
    const manager = new RecoveryManager(fastConfig);
    manager.on('attemptReconnection', (_service, callback: (ok: boolean) => void) => callback(false));
    const failed = new Promise((resolve) => manager.once('recoveryFailed', resolve));

    manager.recordFailure('irc', new Error('down'));

    await expect(failed).resolves.toBe('irc');
    manager.destroy();
  });

  it('times out an attempt that never answers', async () => {
    const manager = new RecoveryManager(fastConfig);
    manager.on('attemptReconnection', () => {}); // never calls back
    const failed = new Promise((resolve) => manager.once('recoveryFailed', resolve));

    manager.recordFailure('irc', new Error('down'));

    await expect(failed).resolves.toBe('irc');
    manager.destroy();
  });

  it('recovers IRC and Discord independently', async () => {
    const manager = new RecoveryManager({ ...fastConfig, maxRetries: 1 });
    const attempted: string[] = [];
    manager.on('attemptReconnection', (service: string, callback: (ok: boolean) => void) => {
      attempted.push(service);
      setTimeout(() => callback(true), 10);
    });

    manager.recordFailure('discord', new Error('d'));
    manager.recordFailure('irc', new Error('i')); // must not be dropped while discord recovers

    await vi.waitFor(() => expect(attempted.sort()).toEqual(['discord', 'irc']));
    manager.destroy();
  });
});
