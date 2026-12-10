import { describe, it, expect, vi } from 'vitest';
import Bot from '../lib/bot';

describe('Private Message Configuration', () => {
  it('should initialize PM configuration with defaults', () => {
    const config = {
      server: 'irc.test.net',
      nickname: 'testbot',
      channelMapping: { '#discord': '#irc' },
      discordToken: 'token',
      privateMessages: {
        channelId: '#private-messages',
        threadPrefix: 'PM: ',
        autoArchive: 60
      }
    };

    const bot = new Bot(config);
    
    expect(bot.pmChannelId).toBe('#private-messages');
    expect(bot.pmThreadPrefix).toBe('PM: ');
    expect(bot.pmAutoArchive).toBe(60);
    // pmThreads is an LRUCache which implements Map interface
    expect(typeof bot.pmThreads.get).toBe('function');
    expect(typeof bot.pmThreads.set).toBe('function');
  });

  it('should handle missing PM configuration gracefully', () => {
    const config = {
      server: 'irc.test.net',
      nickname: 'testbot',
      channelMapping: { '#discord': '#irc' },
      discordToken: 'token'
    };

    const bot = new Bot(config);
    expect(bot.pmChannelId).toBeUndefined();
    expect(bot.pmThreadPrefix).toBe('PM: ');
    expect(bot.pmAutoArchive).toBe(60);
  });

  it('should sanitize nicknames correctly', () => {
    const config = {
      server: 'irc.test.net',
      nickname: 'testbot',
      channelMapping: { '#discord': '#irc' },
      discordToken: 'token'
    };

    const bot = new Bot(config);
    
    expect(bot.sanitizeNickname('test@user')).toBe('test_user');
    expect(bot.sanitizeNickname('user#123')).toBe('user_123');
    expect(bot.sanitizeNickname('nick<script>')).toBe('nick_script_');
    
    // Test length limit
    const longNick = 'a'.repeat(100);
    expect(bot.sanitizeNickname(longNick)).toHaveLength(80);
  });

  it('should update PM thread mapping for nick changes', async () => {
    const config = {
      server: 'irc.test.net',
      nickname: 'testbot',
      channelMapping: { '#discord': '#irc' },
      discordToken: 'token',
      privateMessages: {
        channelId: '#private-messages'
      }
    };

    const bot = new Bot(config);

    // Set up a thread mapping
    bot.pmThreads.set('oldnick', 'thread123');

    // Mock the persistence layer
    const mockUpdatePMThreadNick = vi.fn().mockResolvedValue(undefined);
    bot.persistence.updatePMThreadNick = mockUpdatePMThreadNick;

    // Mock the PM channel finding to return null (no actual channel)
    // eslint-disable-next-line @typescript-eslint/require-await
    bot.findPmChannel = async () => null;

    // Update nick change
    await bot.updatePmThreadForNickChange('oldnick', 'newnick');

    // Verify mapping was updated
    expect(bot.pmThreads.has('oldnick')).toBe(false);
    expect(bot.pmThreads.get('newnick')).toBe('thread123');

    // Verify persistence was called
    expect(mockUpdatePMThreadNick).toHaveBeenCalledWith('oldnick', 'newnick');
  });
});
describe('PM thread routing security', () => {
  const makeBot = () => {
    const bot = new Bot({
      server: 'irc.test.net',
      nickname: 'testbot',
      channelMapping: { '#discord': '#irc' },
      discordToken: 'token',
      privateMessages: { channelId: 'pm-channel-id', threadPrefix: 'PM: ' },
    });
    // discord.js sets client.user on login; simulate a logged-in bot user
    bot.discord.user = { id: 'bot-user-id' } as never;
    return bot;
  };

  it('accepts a bot-created PM thread with a valid nick', () => {
    const bot = makeBot();
    expect(bot.pmThreadNick({ name: 'PM: alice', ownerId: 'bot-user-id' })).toBe('alice');
    expect(bot.pmThreadNick({ name: 'PM: [away]bob|zzz', ownerId: 'bot-user-id' })).toBe('[away]bob|zzz');
  });

  it('rejects a user-created thread even if it is named like a PM thread', () => {
    const bot = makeBot();
    expect(bot.pmThreadNick({ name: 'PM: NickServ', ownerId: 'some-user-id' })).toBeNull();
  });

  it('rejects channel and multi-target names', () => {
    const bot = makeBot();
    for (const name of ['PM: #ops', 'PM: alice,bob', 'PM: alice bob', 'PM: ', 'PM: 1abc']) {
      expect(bot.pmThreadNick({ name, ownerId: 'bot-user-id' })).toBeNull();
    }
  });

  it('rejects threads whose parent is not the configured PM channel', async () => {
    const bot = makeBot();
    vi.spyOn(bot, 'findPmChannel').mockResolvedValue({ id: 'pm-channel-id' } as never);
    const thread = { name: 'PM: alice', ownerId: 'bot-user-id' };

    await expect(bot.resolvePmThreadTarget({ ...thread, parentId: 'other-channel' } as never)).resolves.toBeNull();
    await expect(bot.resolvePmThreadTarget({ ...thread, parentId: 'pm-channel-id' } as never)).resolves.toBe('alice');
  });

  it('rejects all threads when private messages are not configured', async () => {
    const bot = makeBot();
    vi.spyOn(bot, 'findPmChannel').mockResolvedValue(null);
    await expect(
      bot.resolvePmThreadTarget({ name: 'PM: alice', ownerId: 'bot-user-id', parentId: 'x' } as never)
    ).resolves.toBeNull();
  });
});

describe('PM thread creation', () => {
  it('serialises concurrent lookups for the same nick', async () => {
    const bot = new Bot({
      server: 'irc.test.net',
      nickname: 'testbot',
      channelMapping: { '#discord': '#irc' },
      discordToken: 'token',
    });
    let active = 0;
    let maxActive = 0;
    const unlocked = vi
      .spyOn(bot as unknown as { findOrCreatePmThreadUnlocked: () => Promise<null> }, 'findOrCreatePmThreadUnlocked')
      .mockImplementation(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return null;
      });

    await Promise.all([bot.findOrCreatePmThread('Alice'), bot.findOrCreatePmThread('alice'), bot.findOrCreatePmThread('ALICE')]);

    expect(unlocked).toHaveBeenCalledTimes(3);
    expect(maxActive).toBe(1);
  });
});
