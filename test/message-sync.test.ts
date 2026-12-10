import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageSynchronizer } from '../lib/message-sync';
import type Bot from '../lib/bot';

// Mock bot for testing
const createMockBot = (): Partial<Bot> => {
  return {
    ircClient: {
      say: vi.fn(),
    } as Bot['ircClient'],
    isIRCConnected: vi.fn().mockReturnValue(true),
    parseText: vi.fn().mockReturnValue('test message'),
    metrics: { recordEdit: vi.fn(), recordDelete: vi.fn() } as unknown as Bot['metrics'],
    persistence: undefined
  };
};

describe('MessageSynchronizer', () => {
  let messageSync: MessageSynchronizer;
  let mockBot: Partial<Bot>;

  beforeEach(() => {
    mockBot = createMockBot();
    messageSync = new MessageSynchronizer(mockBot as Bot);
  });

  it('should record messages correctly', () => {
    messageSync.recordMessage('123', '#test', 'Hello world', 'testuser');
    
    const stats = messageSync.getStats();
    expect(stats.trackedMessages).toBe(1);
  });

  it('should provide correct statistics', () => {
    messageSync.recordMessage('123', '#test', 'Hello world', 'testuser');
    messageSync.recordMessage('456', '#test', 'Another message', 'testuser2');
    
    const stats = messageSync.getStats();
    expect(stats.trackedMessages).toBe(2);
    expect(stats.editWindowMinutes).toBe(5); // Default 5 minute window
    expect(stats.oldestMessage).toBeTypeOf('number');
  });

  it('should clear history correctly', () => {
    messageSync.recordMessage('123', '#test', 'Hello world', 'testuser');
    messageSync.recordMessage('456', '#test', 'Another message', 'testuser2');
    
    expect(messageSync.getStats().trackedMessages).toBe(2);
    
    messageSync.clearHistory();
    expect(messageSync.getStats().trackedMessages).toBe(0);
  });

  it('should handle empty history gracefully', () => {
    const stats = messageSync.getStats();
    expect(stats.trackedMessages).toBe(0);
    expect(stats.oldestMessage).toBe(null);
  });

  // A full (non-partial) discord.js message as seen by the update/delete handlers
  const discordMessage = (id: string, content: string) =>
    ({ id, content, partial: false, author: { bot: false } }) as never;

  it('ignores updates that do not change the text (e.g. link embeds resolving)', async () => {
    messageSync.recordMessage('m1', '#test', 'look https://example.com', 'alice');
    vi.mocked(mockBot.parseText!).mockReturnValue('look https://example.com');

    await messageSync.handleMessageEdit(discordMessage('m1', 'x'), discordMessage('m1', 'look https://example.com'));

    expect(mockBot.ircClient!.say).not.toHaveBeenCalled();
  });

  it('relays a real edit on one line with the previous text', async () => {
    messageSync.recordMessage('m2', '#test', 'helo\nworld', 'alice');
    vi.mocked(mockBot.parseText!).mockReturnValue('hello\nworld');

    await messageSync.handleMessageEdit(discordMessage('m2', 'x'), discordMessage('m2', 'hello\nworld'));

    expect(mockBot.ircClient!.say).toHaveBeenCalledWith('#test', '[EDIT] alice: hello world (was: helo world)');
  });

  it('relays deletions and does not relay while IRC is down', async () => {
    messageSync.recordMessage('m3', '#test', 'oops', 'alice');
    vi.mocked(mockBot.isIRCConnected!).mockReturnValue(false);
    await messageSync.handleMessageDelete(discordMessage('m3', 'oops'));
    expect(mockBot.ircClient!.say).not.toHaveBeenCalled();

    vi.mocked(mockBot.isIRCConnected!).mockReturnValue(true);
    messageSync.recordMessage('m4', '#test', 'second', 'alice');
    await messageSync.handleMessageDelete(discordMessage('m4', 'second'));
    expect(mockBot.ircClient!.say).toHaveBeenCalledWith('#test', '[DELETED] alice deleted: second');
  });
});
