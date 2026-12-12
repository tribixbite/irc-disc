import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  usersCommand,
  directPmCommand,
  dmsCommand,
  reconnectCommand,
  rateLimitCommand,
  metricsCommand,
  recoveryCommand,
  mentionCommand,
  statusNotificationCommand,
  ircUserInfoCommand,
  ircChannelInfoCommand,
  ircWhoCommand,
  ircCommandCommand,
  ircListsCommand,
  ircChannelDiscoveryCommand,
  type SlashCommand,
} from '../lib/slash-commands';
import type Bot from '../lib/bot';

const ADMIN_REQUIRED = '❌ You need administrator permissions to use this command.';
const IRC_DOWN = '❌ **IRC Not Connected**\n\nThe IRC connection is currently down. Please wait for reconnection or check bot status.';

interface FakeInteractionOptions {
  subcommand?: string;
  strings?: Record<string, string>;
  integers?: Record<string, number>;
  admin?: boolean;
}

/**
 * Minimal CommandInteraction that tracks deferred/replied the way discord.js v13 does
 * (editReply marks the interaction replied) and records acknowledgement order in `calls`.
 */
function makeInteraction(opts: FakeInteractionOptions = {}) {
  const calls: string[] = [];
  const interaction = {
    guildId: 'guild-1',
    guild: { id: 'guild-1' },
    channelId: 'chan-1',
    channel: { id: 'chan-1', isText: () => true },
    user: { id: 'user-1', username: 'alice', tag: 'alice#0001' },
    memberPermissions: { has: () => opts.admin ?? true },
    deferred: false,
    replied: false,
    options: {
      getSubcommand: () => opts.subcommand ?? '',
      getString: (name: string) => opts.strings?.[name] ?? null,
      getInteger: (name: string) => opts.integers?.[name] ?? null,
      getBoolean: () => null,
    },
    deferReply: vi.fn(async () => {
      calls.push('deferReply');
      interaction.deferred = true;
      return Promise.resolve();
    }),
    reply: vi.fn(async () => {
      calls.push('reply');
      interaction.replied = true;
      return Promise.resolve();
    }),
    editReply: vi.fn(async () => {
      calls.push('editReply');
      interaction.replied = true;
      return Promise.resolve();
    }),
    followUp: vi.fn(async () => {
      calls.push('followUp');
      return Promise.resolve();
    }),
  };
  return { interaction, calls };
}

/** First argument of the most recent call to a mock. */
function lastArg<T>(fn: { mock: { calls: unknown[][] } }): T {
  return fn.mock.calls.at(-1)?.[0] as T;
}

/** Content of the most recent call to a reply-like mock. */
function lastContent(fn: { mock: { calls: unknown[][] } }): string {
  return lastArg<{ content?: string } | undefined>(fn)?.content ?? '';
}

/** Bot stub whose every property access fails: proves a refused command never ran. */
const untouchableBot = new Proxy({} as Bot, {
  get(_target, property) {
    throw new Error(`handler touched bot.${String(property)}`);
  },
});

const run = async (command: SlashCommand, interaction: unknown, bot: unknown) =>
  command.execute(interaction as never, bot as Bot);

afterEach(() => {
  vi.useRealTimers();
});

describe('runCommand adoption: permissions', () => {
  it.each([
    usersCommand,
    directPmCommand,
    dmsCommand,
    reconnectCommand,
    rateLimitCommand,
    metricsCommand,
    recoveryCommand,
    mentionCommand,
    statusNotificationCommand,
    ircUserInfoCommand,
    ircChannelInfoCommand,
    ircWhoCommand,
    ircCommandCommand,
    ircListsCommand,
    ircChannelDiscoveryCommand,
  ].map((command) => [command.data.name, command] as const))('/%s refuses non-admins before doing any work', async (_name, command) => {
    const { interaction, calls } = makeInteraction({ admin: false, subcommand: 'status' });
    await run(command, interaction, untouchableBot);
    expect(calls).toEqual(['reply']);
    expect(interaction.reply).toHaveBeenCalledWith({ content: ADMIN_REQUIRED, ephemeral: true });
  });
});

describe('runCommand adoption: IRC connection check', () => {
  it.each([
    [ircUserInfoCommand, 'lookup'],
    [ircChannelInfoCommand, 'list'],
    [ircWhoCommand, ''],
    [ircChannelDiscoveryCommand, 'list'],
  ] as const)('/%s refuses while IRC is down, before deferring', async (command, subcommand) => {
    const bot = { isIRCConnected: () => false, ircUserManager: { whoQuery: vi.fn(), listChannels: vi.fn() } };
    const { interaction, calls } = makeInteraction({ subcommand, strings: { pattern: '*' } });
    await run(command, interaction, bot);
    expect(calls).toEqual(['reply']);
    expect(interaction.reply).toHaveBeenCalledWith({ content: IRC_DOWN, ephemeral: true });
    expect(bot.ircUserManager.whoQuery).not.toHaveBeenCalled();
    expect(bot.ircUserManager.listChannels).not.toHaveBeenCalled();
  });

  it('/irc-command keeps its own offline message', async () => {
    const bot = { isIRCConnected: () => false, executeIRCCommand: vi.fn() };
    const { interaction } = makeInteraction({ subcommand: 'send', strings: { command: 'PING' } });
    await run(ircCommandCommand, interaction, bot);
    expect(lastContent(interaction.reply)).toMatch(/Cannot send IRC commands/);
    expect(bot.executeIRCCommand).not.toHaveBeenCalled();
  });
});

describe('runCommand adoption: deferral', () => {
  it('/irc-who defers before sending the WHO query and answers through editReply', async () => {
    const order: string[] = [];
    const bot = {
      isIRCConnected: () => true,
      ircUserManager: {
        whoQuery: vi.fn(async () => {
          order.push('whoQuery');
          return Promise.resolve([]);
        }),
      },
    };
    const { interaction, calls } = makeInteraction({ strings: { pattern: 'nick*' } });
    interaction.deferReply.mockImplementation(async () => {
      order.push('deferReply');
      calls.push('deferReply');
      interaction.deferred = true;
      return Promise.resolve();
    });
    await run(ircWhoCommand, interaction, bot);
    expect(order).toEqual(['deferReply', 'whoQuery']);
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(lastContent(interaction.editReply)).toMatch(/No users found matching pattern: `nick\*`/);
  });

  it('/irc-who reports a timed-out query in the deferred reply', async () => {
    vi.useFakeTimers();
    const bot = {
      isIRCConnected: () => true,
      ircUserManager: { whoQuery: vi.fn(async () => new Promise<never>(() => undefined)) },
    };
    const { interaction } = makeInteraction({ strings: { pattern: 'x' } });
    const pending = run(ircWhoCommand, interaction, bot);
    await vi.advanceTimersByTimeAsync(30000);
    await pending;
    expect(lastContent(interaction.editReply)).toMatch(/WHO Query Failed[\s\S]*timed out after 30s/);
  });

  it('/irc-who clears its timeout once the query answers', async () => {
    vi.useFakeTimers();
    const bot = {
      isIRCConnected: () => true,
      ircUserManager: { whoQuery: vi.fn().mockResolvedValue([]) },
    };
    const { interaction } = makeInteraction({ strings: { pattern: 'x' } });
    await run(ircWhoCommand, interaction, bot);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('/irc-status-notifications test defers before posting to Discord', async () => {
    const order: string[] = [];
    const bot = {
      statusNotifications: {
        sendJoinNotification: vi.fn(async () => {
          order.push('send');
          return Promise.resolve(true);
        }),
      },
    };
    const { interaction, calls } = makeInteraction({ subcommand: 'test', strings: { type: 'join' } });
    interaction.deferReply.mockImplementation(async () => {
      order.push('deferReply');
      calls.push('deferReply');
      interaction.deferred = true;
      return Promise.resolve();
    });
    await run(statusNotificationCommand, interaction, bot);
    expect(order).toEqual(['deferReply', 'send']);
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(lastContent(interaction.editReply)).toBe('✅ **Test Notification Sent**\n\nSent a test join notification.');
  });

  it('/irc-channels list sends extra pages as ephemeral followUps after the deferred reply', async () => {
    const channels = Array.from({ length: 45 }, (_, i) => ({ name: `#c${i}`, userCount: 100 - i, topic: '' }));
    const bot = {
      isIRCConnected: () => true,
      ircUserManager: { listChannels: vi.fn().mockResolvedValue(channels) },
    };
    const { interaction, calls } = makeInteraction({ subcommand: 'list', integers: { limit: 50 } });
    await run(ircChannelDiscoveryCommand, interaction, bot);
    expect(calls).toEqual(['deferReply', 'editReply', 'followUp', 'followUp']);
    expect(interaction.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
  });

  it('/irc-users answers from memory without deferring', async () => {
    const bot = { channelUsers: {}, ircUserManager: { getStats: vi.fn() } };
    const { interaction, calls } = makeInteraction();
    await run(usersCommand, interaction, bot);
    expect(calls).toEqual(['reply']);
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
  });
});

describe('runCommand adoption: error path', () => {
  it('edits the deferred reply when a deferred handler throws (/irc-dms)', async () => {
    const bot = { getActivePMThreads: vi.fn().mockRejectedValue(new Error('SQLITE_BUSY')) };
    const { interaction, calls } = makeInteraction();
    await run(dmsCommand, interaction, bot);
    expect(calls).toEqual(['deferReply', 'editReply']);
    expect(lastContent(interaction.editReply)).toBe('❌ Failed to fetch DM threads.');
  });

  it('edits the deferred reply with the error text when /irc-channels throws', async () => {
    const bot = {
      isIRCConnected: () => true,
      joinIRCChannel: vi.fn(() => undefined),
    };
    const { interaction } = makeInteraction({ subcommand: 'join', strings: { channel: '#ok' } });
    // Both the success answer and the handler's own failure answer fail, so the error
    // escapes the handler and reaches runCommand's shared error path.
    interaction.editReply
      .mockRejectedValueOnce(new Error('Unknown Message'))
      .mockRejectedValueOnce(new Error('Unknown Message'));
    await run(ircChannelDiscoveryCommand, interaction, bot);
    expect(interaction.editReply).toHaveBeenCalledTimes(3);
    expect(lastContent(interaction.editReply)).toBe('❌ Failed to execute IRC channel command: Unknown Message');
  });

  it('replies ephemerally when an undeferred handler throws (/irc-metrics)', async () => {
    const bot = { metrics: { getSummary: () => { throw new Error('boom'); } } };
    const { interaction, calls } = makeInteraction({ subcommand: 'summary' });
    await run(metricsCommand, interaction, bot);
    expect(calls).toEqual(['reply']);
    expect(interaction.reply).toHaveBeenCalledWith({ content: '❌ Failed to retrieve metrics information.', ephemeral: true });
  });

  it('follows up when /irc-reconnect fails after its first reply', async () => {
    const bot = { ircClient: { disconnect: () => { throw new Error('socket gone'); } } };
    const { interaction, calls } = makeInteraction();
    await run(reconnectCommand, interaction, bot);
    expect(calls).toEqual(['reply', 'followUp']);
    expect(interaction.followUp).toHaveBeenCalledWith({ content: '❌ Failed to reconnect IRC client.', ephemeral: true });
  });

  it('keeps /irc-recovery force reporting its own failure in the reply it deferred', async () => {
    const bot = { recoveryManager: { forceRecovery: vi.fn().mockRejectedValue(new Error('still down')) } };
    const { interaction, calls } = makeInteraction({ subcommand: 'force', strings: { service: 'irc' } });
    await run(recoveryCommand, interaction, bot);
    expect(calls).toEqual(['deferReply', 'editReply']);
    expect(lastContent(interaction.editReply)).toMatch(/Manual Recovery Failed[\s\S]*still down/);
  });

  it('never throws when the error reply itself fails (expired token)', async () => {
    const bot = { getActivePMThreads: vi.fn().mockRejectedValue(new Error('db')) };
    const { interaction } = makeInteraction();
    interaction.editReply.mockRejectedValue(new Error('Unknown interaction'));
    await expect(run(dmsCommand, interaction, bot)).resolves.toBeUndefined();
  });
});
