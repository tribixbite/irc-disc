import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CappedSet, MetricsCollector, incrementBoundedCount } from '../lib/metrics';
import type { PersistenceService } from '../lib/persistence';

describe('MetricsCollector', () => {
  let metrics: MetricsCollector;

  beforeEach(() => {
    metrics = new MetricsCollector(null); // No persistence for testing
  });

  afterEach(() => {
    metrics.destroy();
  });

  it('should initialize with zero metrics', () => {
    const summary = metrics.getSummary();
    expect(summary.totalMessages).toBe(0);
    expect(summary.uniqueUsers).toBe(0);
    expect(summary.errorRate).toBe(0);
  });

  it('should record Discord to IRC messages', () => {
    metrics.recordDiscordToIRC('user123', '#test');
    
    const summary = metrics.getSummary();
    expect(summary.totalMessages).toBe(1);
    expect(summary.uniqueUsers).toBe(1);
    
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.messagesDiscordToIRC).toBe(1);
    expect(detailed.messagesIRCToDiscord).toBe(0);
  });

  it('should record IRC to Discord messages', () => {
    metrics.recordIRCToDiscord('ircuser', '#test');
    
    const summary = metrics.getSummary();
    expect(summary.totalMessages).toBe(1);
    expect(summary.uniqueUsers).toBe(1);
    
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.messagesIRCToDiscord).toBe(1);
    expect(detailed.messagesDiscordToIRC).toBe(0);
  });

  it('should track unique users separately for Discord and IRC', () => {
    metrics.recordDiscordToIRC('discord123', '#test');
    metrics.recordIRCToDiscord('ircuser', '#test');
    
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.uniqueDiscordUsers.size).toBe(1);
    expect(detailed.uniqueIRCUsers.size).toBe(1);
    
    const summary = metrics.getSummary();
    expect(summary.uniqueUsers).toBe(2);
  });

  it('should record various message types', () => {
    metrics.recordCommand();
    metrics.recordAttachment();
    metrics.recordEdit();
    metrics.recordDelete();
    
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.commandsProcessed).toBe(1);
    expect(detailed.attachmentsSent).toBe(1);
    expect(detailed.editsProcessed).toBe(1);
    expect(detailed.deletesProcessed).toBe(1);
  });

  it('should record rate limiting events', () => {
    metrics.recordMessageBlocked();
    metrics.recordUserWarned();
    metrics.recordUserBlocked();
    metrics.recordSpamDetected();
    
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.messagesBlocked).toBe(1);
    expect(detailed.usersWarned).toBe(1);
    expect(detailed.usersBlocked).toBe(1);
    expect(detailed.spamDetected).toBe(1);
  });

  it('should track PM events', () => {
    metrics.recordPMThreadCreated();
    metrics.recordPMMessage();
    metrics.recordPMThreadArchived();
    
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.pmThreadsCreated).toBe(1);
    expect(detailed.pmMessagesExchanged).toBe(1);
    expect(detailed.pmThreadsArchived).toBe(1);
  });

  it('should track errors and connection events', () => {
    metrics.recordError();
    metrics.recordConnectionError();
    metrics.recordWebhookError();
    
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.errorCount).toBe(3); // recordConnectionError and recordWebhookError also call recordError
    expect(detailed.connectionErrors).toBe(1);
    expect(detailed.webhookErrors).toBe(1);
  });

  it('should record latency measurements', () => {
    metrics.recordLatency(100);
    metrics.recordLatency(200);
    metrics.recordLatency(150);
    
    const summary = metrics.getSummary();
    expect(summary.averageLatency).toBe(150); // Average of 100, 200, 150
  });

  it('should track channel activity', () => {
    metrics.recordDiscordToIRC('user1', '#general');
    metrics.recordDiscordToIRC('user2', '#general');
    metrics.recordIRCToDiscord('user3', '#dev');
    
    const summary = metrics.getSummary();
    expect(summary.topChannels).toEqual([
      { channel: '#general', messages: 2 },
      { channel: '#dev', messages: 1 }
    ]);
  });

  it('should track user activity', () => {
    metrics.recordDiscordToIRC('alice', '#test');
    metrics.recordDiscordToIRC('alice', '#test');
    metrics.recordIRCToDiscord('bob', '#test');
    
    const summary = metrics.getSummary();
    expect(summary.topUsers).toEqual([
      { user: 'alice', messages: 2 },
      { user: 'irc:bob', messages: 1 }
    ]);
  });

  it('should calculate error rate correctly', () => {
    // Send 10 messages
    for (let i = 0; i < 10; i++) {
      metrics.recordDiscordToIRC(`user${i}`, '#test');
    }
    
    // Record 2 errors
    metrics.recordError();
    metrics.recordError();
    
    const summary = metrics.getSummary();
    expect(summary.errorRate).toBe(20); // 2 errors out of 10 messages = 20%
  });

  it('should export Prometheus metrics format', () => {
    metrics.recordDiscordToIRC('user', '#test');
    metrics.recordCommand();
    
    const prometheus = metrics.exportPrometheusMetrics();
    
    expect(prometheus).toContain('discord_irc_messages_total{direction="discord_to_irc"} 1');
    expect(prometheus).toContain('discord_irc_commands_total 1');
    expect(prometheus).toContain('discord_irc_users_unique{platform="discord"} 1');
  });

  it('should reset metrics correctly', () => {
    metrics.recordDiscordToIRC('user', '#test');
    metrics.recordCommand();
    
    expect(metrics.getSummary().totalMessages).toBe(1);
    
    metrics.resetMetrics();
    
    const summary = metrics.getSummary();
    expect(summary.totalMessages).toBe(0);
    expect(summary.uniqueUsers).toBe(0);
  });

  it('should track recent activity', () => {
    metrics.recordDiscordToIRC('user', '#test');
    metrics.recordError();
    metrics.recordLatency(100);
    
    const recent = metrics.getRecentActivity();
    expect(recent.messagesLastHour).toBe(1);
    expect(recent.errorsLastHour).toBe(1);
    expect(recent.averageLatencyLastHour).toBe(100);
  });

  it('should calculate uptime correctly', () => {
    // Wait a tiny bit to ensure uptime > 0
    const start = Date.now();
    while (Date.now() - start < 1) { /* wait 1ms */ }
    
    const summary = metrics.getSummary();
    expect(summary.uptime).toBeGreaterThan(0);
    expect(summary.uptime).toBeLessThan(1000); // Should be very small for new instance
  });
});

describe('MetricsCollector bounds (attacker-chosen IRC nicks)', () => {
  let metrics: MetricsCollector;

  afterEach(() => {
    metrics.destroy();
  });

  it('caps the unique IRC user count and reports it as saturated', () => {
    metrics = new MetricsCollector(null, { maxTrackedUsers: 5 });
    for (let i = 0; i < 50; i++) {
      metrics.recordIRCToDiscord(`nick${i}`, '#test');
    }

    const detailed = metrics.getDetailedMetrics();
    expect(detailed.uniqueIRCUsers.size).toBe(5);
    expect(detailed.uniqueIRCUsers.saturated).toBe(true);
    expect(detailed.uniqueDiscordUsers.saturated).toBe(false);
    expect(metrics.getSummary().uniqueUsers).toBe(5);
    expect(metrics.exportPrometheusMetrics()).toContain('discord_irc_users_unique_saturated{platform="irc"} 1');
    // Every message is still counted even though the identities are not all kept.
    expect(detailed.messagesIRCToDiscord).toBe(50);
  });

  it('keeps per-user activity bounded and retains the most active users', () => {
    metrics = new MetricsCollector(null, { maxTrackedUsers: 10 });
    for (let i = 0; i < 5; i++) {
      metrics.recordIRCToDiscord('regular', '#test');
    }
    for (let i = 0; i < 1000; i++) {
      metrics.recordIRCToDiscord(`flood${i}`, '#test');
    }

    const detailed = metrics.getDetailedMetrics();
    expect(detailed.userActivity.size).toBeLessThanOrEqual(10);
    expect(detailed.userActivity.get('irc:regular')).toBe(5);
    expect(metrics.getSummary().topUsers[0]).toEqual({ user: 'irc:regular', messages: 5 });
  });

  it('clears saturation on reset', () => {
    metrics = new MetricsCollector(null, { maxTrackedUsers: 2 });
    for (let i = 0; i < 3; i++) metrics.recordIRCToDiscord(`n${i}`, '#test');
    expect(metrics.getDetailedMetrics().uniqueIRCUsers.saturated).toBe(true);

    metrics.resetMetrics();
    const detailed = metrics.getDetailedMetrics();
    expect(detailed.uniqueIRCUsers.size).toBe(0);
    expect(detailed.uniqueIRCUsers.saturated).toBe(false);
    expect(detailed.uniqueIRCUsers.capacity).toBe(2);
  });

  it('rejects a non-positive cap', () => {
    expect(() => new MetricsCollector(null, { maxTrackedUsers: 0 })).toThrow(RangeError);
    metrics = new MetricsCollector(null);
  });

  it('persists bounded counters and restores from previously saved rows', async () => {
    const store = new Map<string, string>([
      // Rows as written by earlier versions
      ['total_messages', '11'],
      ['unique_irc_users', '123456'],
      ['commands_processed', '4'],
    ]);
    const persistence = {
      saveMetric: vi.fn((key: string, value: string) => { store.set(key, value); }),
      getMetric: vi.fn((key: string) => store.get(key) ?? null),
    } as unknown as PersistenceService;

    metrics = new MetricsCollector(persistence, { maxTrackedUsers: 3 });
    await metrics.load();
    expect(metrics.getSummary().totalMessages).toBe(11);
    expect(metrics.getDetailedMetrics().commandsProcessed).toBe(4);

    for (let i = 0; i < 20; i++) metrics.recordIRCToDiscord(`nick${i}`, '#test');
    metrics.destroy(); // triggers the final save
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(store.get('unique_irc_users')).toBe('3');
    expect(store.get('total_messages')).toBe('31');
    for (const [key, value] of store) {
      if (key.endsWith('_user_keys')) continue;
      expect(value).toMatch(/^\d+$/);
    }
    // The unique-user set is stored capped and hashed: no nicks
    const keys = JSON.parse(store.get('unique_irc_user_keys')!) as string[];
    expect(keys).toHaveLength(3);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(store.get('unique_irc_user_keys')).not.toContain('nick');
    metrics = new MetricsCollector(null);
  });

  it('keeps unique-user counts and message directions across a restart', async () => {
    const store = new Map<string, string>();
    const persistence = {
      saveMetric: vi.fn((key: string, value: string) => { store.set(key, value); }),
      getMetric: vi.fn((key: string) => store.get(key) ?? null),
    } as unknown as PersistenceService;
    const flush = async () => {
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    };

    const first = new MetricsCollector(persistence);
    await first.load();
    first.recordIRCToDiscord('alice', '#c');
    first.recordIRCToDiscord('bob', '#c');
    first.recordDiscordToIRC('111', '#c');
    first.destroy();
    await flush();

    const second = new MetricsCollector(persistence);
    await second.load();
    // A returning user is not counted twice; a new one is added
    second.recordIRCToDiscord('alice', '#c');
    second.recordIRCToDiscord('carol', '#c');
    const detailed = second.getDetailedMetrics();
    expect(detailed.uniqueIRCUsers.size).toBe(3);
    expect(detailed.uniqueDiscordUsers.size).toBe(1);
    expect(detailed.messagesIRCToDiscord).toBe(4);
    expect(detailed.messagesDiscordToIRC).toBe(1);
    second.destroy();
    await flush();
    expect(store.get('unique_irc_users')).toBe('3');
  });
});

describe('CappedSet', () => {
  it('accepts re-adds of existing members when full', () => {
    const set = new CappedSet(2);
    set.add('a').add('b').add('a');
    expect(set.size).toBe(2);
    expect(set.saturated).toBe(false);
    set.add('c');
    expect(set.has('c')).toBe(false);
    expect(set.saturated).toBe(true);
  });
});

describe('incrementBoundedCount', () => {
  it('evicts lowest counts first, oldest first among ties, down to 90% of the cap', () => {
    const map = new Map<string, number>();
    for (let i = 0; i < 3; i++) incrementBoundedCount(map, 'busy', 10);
    for (let i = 0; i < 10; i++) incrementBoundedCount(map, `once${i}`, 10);

    expect(map.size).toBe(9);
    expect(map.get('busy')).toBe(3);
    // once0 and once1 were the oldest single-count entries
    expect(map.has('once0')).toBe(false);
    expect(map.has('once1')).toBe(false);
    expect(map.has('once9')).toBe(true);
  });
});
