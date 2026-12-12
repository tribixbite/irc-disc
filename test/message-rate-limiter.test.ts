import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RateLimiter } from '../lib/rate-limiter';

/**
 * Tests for the chat-message RateLimiter (lib/rate-limiter.ts). The S3 upload limiter has
 * its own tests in rate-limiter.test.ts.
 */
describe('RateLimiter (chat messages)', () => {
  let limiter: RateLimiter;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    limiter = new RateLimiter({
      duplicateMessageThreshold: 3,
      duplicateTimeWindow: 30_000,
      burstLimit: 5,
      burstWindow: 10_000,
      maxMessagesPerMinute: 20,
      maxMessagesPerHour: 300,
      rateLimitCooldownSeconds: 30,
      spamCooldownMinutes: 5
    });
  });

  afterEach(() => {
    limiter.destroy();
    vi.useRealTimers();
  });

  /** Send a message and advance the clock so the burst limit is not what we are testing. */
  const send = (content: string, user = 'u1', gapMs = 3_000): string | null => {
    const result = limiter.checkMessage(user, user, content);
    vi.advanceTimersByTime(gapMs);
    return result;
  };

  describe('duplicate detection', () => {
    it('blocks the threshold-th identical message inside the window', () => {
      expect(send('buy now')).toBeNull();
      expect(send('buy now')).toBeNull();
      const result = send('buy now');
      expect(result).toMatch(/spam detected/);
      expect(result).toMatch(/3 identical messages/);
      expect(limiter.getUserInfo('u1')?.isBlocked).toBe(true);
    });

    it('does not count distinct messages as duplicates', () => {
      for (let i = 0; i < 6; i++) {
        expect(send(`message ${i}`, 'u1', 5_000)).toBeNull();
      }
      expect(limiter.getUserInfo('u1')?.warningCount).toBe(0);
    });

    it('does not count a repeat interleaved with other messages unless it is inside the window', () => {
      expect(send('ok', 'u1', 1_000)).toBeNull();
      expect(send('ok', 'u1', 1_000)).toBeNull();
      // The two earlier copies fall out of the 30 s window while the user keeps chatting;
      // previously any recent message kept every old duplicate "in the window".
      vi.advanceTimersByTime(25_000);
      expect(send('something else', 'u1', 4_000)).toBeNull();
      expect(send('ok')).toBeNull();
      expect(limiter.getUserInfo('u1')?.isBlocked).toBe(false);
    });

    it('tracks duplicates per user', () => {
      expect(send('hello', 'a')).toBeNull();
      expect(send('hello', 'b')).toBeNull();
      expect(send('hello', 'a')).toBeNull();
      expect(send('hello', 'b')).toBeNull();
      expect(send('hello', 'c')).toBeNull();
    });

    it('keeps the spam block for spamCooldownMinutes, then lets the user back in', () => {
      send('x');
      send('x');
      expect(send('x', 'u1', 0)).toMatch(/Spam detected/);

      vi.advanceTimersByTime(4 * 60_000);
      const during = limiter.checkMessage('u1', 'u1', 'unrelated');
      expect(during).toMatch(/paused for \d+ more seconds/);

      vi.advanceTimersByTime(60_000);
      expect(limiter.checkMessage('u1', 'u1', 'unrelated')).toBeNull();
      expect(limiter.getUserInfo('u1')).toMatchObject({ isBlocked: false, warningCount: 0 });
    });
  });

  describe('rate-limit cooldown', () => {
    /** Exceed the burst limit (5 in 10 s) with distinct messages; returns the 6th result. */
    const triggerBurst = (user = 'u1'): string | null => {
      for (let i = 0; i < 5; i++) {
        expect(limiter.checkMessage(user, user, `burst ${i}`)).toBeNull();
      }
      return limiter.checkMessage(user, user, 'burst 5');
    };

    it('rejects every message until the cooldown expires', () => {
      const first = triggerBurst();
      expect(first).toMatch(/Rate limit exceeded \(warning 1\/3\)/);

      // Well past the 10 s burst window but inside the 30 s cooldown: still rejected,
      // which is what was missing before (blockedUntil was set but never checked).
      vi.advanceTimersByTime(15_000);
      const during = limiter.checkMessage('u1', 'u1', 'polite message');
      expect(during).toMatch(/cooldown: please wait 15 more seconds/);
      // A rejection during the cooldown is not a new warning
      expect(limiter.getUserInfo('u1')?.warningCount).toBe(1);

      vi.advanceTimersByTime(14_999);
      expect(limiter.checkMessage('u1', 'u1', 'polite message')).not.toBeNull();

      vi.advanceTimersByTime(1);
      expect(limiter.checkMessage('u1', 'u1', 'polite message')).toBeNull();
    });

    it('reports cooling-down users as blocked and lets an admin lift the cooldown', () => {
      triggerBurst();
      expect(limiter.getStats().blockedUsers).toBe(1);
      expect(limiter.getBlockedUsers().map(u => u.userId)).toEqual(['u1']);

      expect(limiter.unblockUser('u1')).toBe(true);
      expect(limiter.getStats().blockedUsers).toBe(0);
      // Lifting the cooldown does not clear the burst history; wait out the burst window
      vi.advanceTimersByTime(10_000);
      expect(limiter.checkMessage('u1', 'u1', 'back again')).toBeNull();
      expect(limiter.unblockUser('u1')).toBe(false);
    });

    it('escalates to a hard block on the third warning', () => {
      expect(triggerBurst()).toMatch(/warning 1\/3/);
      vi.advanceTimersByTime(30_000);
      expect(triggerBurst()).toMatch(/warning 2\/3/);
      vi.advanceTimersByTime(30_000);
      expect(triggerBurst()).toMatch(/User blocked for 5 minutes/);
      expect(limiter.getUserInfo('u1')?.isBlocked).toBe(true);

      vi.advanceTimersByTime(5 * 60_000);
      expect(limiter.checkMessage('u1', 'u1', 'hi')).toBeNull();
    });

    it('reports what kind of rejection it was, and notifies only when a penalty starts', () => {
      const sixth = (tag: string) => {
        for (let i = 0; i < 5; i++) expect(limiter.check('u1', 'u1', `${tag} ${i}`)).toBeNull();
        return limiter.check('u1', 'u1', `${tag} 5`);
      };
      expect(sixth('a')).toMatchObject({ kind: 'warning', notify: true });
      expect(limiter.check('u1', 'u1', 'during')).toMatchObject({ kind: 'penalised', notify: false });
      vi.advanceTimersByTime(30_000);
      expect(sixth('b')).toMatchObject({ kind: 'warning', notify: true });
      vi.advanceTimersByTime(30_000);
      expect(sixth('c')).toMatchObject({ kind: 'blocked', notify: true });
      expect(limiter.check('u1', 'u1', 'y')).toMatchObject({ kind: 'penalised', notify: false });

      send('dup', 'u2'); send('dup', 'u2');
      expect(limiter.check('u2', 'u2', 'dup')).toMatchObject({ kind: 'spam', notify: true });
    });

    it('forgets warnings after warningDecayMinutes, so far-apart bursts do not escalate', () => {
      expect(triggerBurst()).toMatch(/warning 1\/3/);
      vi.advanceTimersByTime(30_000);
      expect(triggerBurst()).toMatch(/warning 2\/3/);
      vi.advanceTimersByTime(60 * 60_000); // the default decay
      expect(triggerBurst()).toMatch(/warning 1\/3/);
    });

    it('does not affect other users', () => {
      triggerBurst('flooder');
      expect(limiter.checkMessage('bystander', 'bystander', 'hello')).toBeNull();
    });
  });

  it('short-circuits when disabled', () => {
    const disabled = new RateLimiter({ enabled: false });
    for (let i = 0; i < 50; i++) {
      expect(disabled.checkMessage('u1', 'u1', 'same message')).toBeNull();
    }
    expect(disabled.getStats().totalUsers).toBe(0);
    disabled.destroy();
  });

  describe('memory', () => {
    it('drops users idle for a week on the periodic cleanup', () => {
      expect(limiter.checkMessage('old', 'old', 'hi')).toBeNull();
      vi.advanceTimersByTime(6 * 24 * 60 * 60_000);
      expect(limiter.checkMessage('recent', 'recent', 'hi')).toBeNull();
      expect(limiter.getStats().totalUsers).toBe(2);

      // Past a week for 'old' only; the cleanup runs every 5 minutes
      vi.advanceTimersByTime(24 * 60 * 60_000 + 5 * 60_000);
      expect(limiter.getStats().totalUsers).toBe(1);
      expect(limiter.getUserInfo('old')).toBeNull();
      expect(limiter.getUserInfo('recent')).not.toBeNull();
    });

    it('trims remembered message contents once they leave the duplicate window', () => {
      expect(limiter.checkMessage('u1', 'u1', 'secret')).toBeNull();
      expect(limiter.getUserInfo('u1')?.messageHistory).toHaveLength(1);

      vi.advanceTimersByTime(5 * 60_000); // one cleanup pass, well past the 30 s window
      const info = limiter.getUserInfo('u1');
      expect(info?.messageHistory).toEqual([]);
      expect(info?.recentMessages).toHaveLength(1); // still inside the hourly window
    });
  });
});
