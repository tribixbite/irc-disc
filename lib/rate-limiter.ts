import { LRUCache } from 'lru-cache';
import { logger } from './logger';

export interface RateLimitConfig {
  /** Set false to disable rate limiting and spam detection entirely (default: true). */
  enabled: boolean;

  // Message rate limiting
  maxMessagesPerMinute: number;
  maxMessagesPerHour: number;
  
  // Spam detection
  duplicateMessageThreshold: number; // How many identical messages (this one included) within duplicateTimeWindow count as spam
  duplicateTimeWindow: number; // Time window in ms to check for duplicates
  
  // Flood protection
  burstLimit: number; // Max messages in burst window
  burstWindow: number; // Burst window in ms
  
  // Cooldown periods
  spamCooldownMinutes: number; // How long to ignore user after spam detection (or a third rate-limit warning)
  rateLimitCooldownSeconds: number; // Cooldown after hitting rate limit; messages are rejected until it ends
  /**
   * Rate-limit warnings older than this are forgotten, so occasional bursts hours apart do
   * not add up to a hard block (default 60).
   */
  warningDecayMinutes: number;
}

/**
 * Why a message was rejected.
 * - `warning`: a rate limit was hit; a cooldown of `rateLimitCooldownSeconds` starts
 * - `blocked`: the third warning; a hard block of `spamCooldownMinutes` starts
 * - `spam`: duplicate-message spam; a hard block of `spamCooldownMinutes` starts
 * - `penalised`: sent during an active cooldown or block (no new penalty)
 */
export type RateLimitRejectionKind = 'warning' | 'blocked' | 'spam' | 'penalised';

/** A rejected message: what happened, and the text to show the sender. */
export interface RateLimitRejection {
  kind: RateLimitRejectionKind;
  message: string;
  /**
   * True only for the message that starts a penalty. Telling the sender about every message
   * rejected during the penalty would make the bot flood a flooding user back.
   */
  notify: boolean;
}

/** One accepted message, kept for duplicate detection while it is inside the duplicate window. */
export interface RecentMessage {
  content: string;
  timestamp: number;
}

export interface UserActivity {
  userId: string;
  username: string;
  messageCount: number;
  lastMessage: number;
  recentMessages: number[]; // Timestamps of accepted messages in the last hour
  messageHistory: RecentMessage[]; // Accepted messages inside duplicateTimeWindow, oldest first
  warningCount: number;
  /** True for a hard block (spam, or the third rate-limit warning); false during a plain cooldown. */
  isBlocked: boolean;
  /** Messages are rejected until this time (ms epoch) for both a cooldown and a hard block; 0 = none. */
  blockedUntil: number;
  lastWarning: number;
}

/** Warnings that turn a rate-limit cooldown into a hard block. */
const WARNINGS_BEFORE_BLOCK = 3;

/**
 * Hard cap on remembered messages per user. The duplicate window and the rate limits already
 * bound the history; this only guards against a misconfigured, very long duplicate window.
 */
const MAX_MESSAGE_HISTORY = 100;

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;

export class RateLimiter {
  private config: RateLimitConfig;
  // Use LRU cache to prevent memory leaks from unbounded user tracking
  // Automatically evicts least recently used entries when limit is reached
  private userActivity: LRUCache<string, UserActivity>;
  private cleanupInterval: NodeJS.Timeout;

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.config = {
      enabled: true,
      maxMessagesPerMinute: 20,
      maxMessagesPerHour: 300,
      duplicateMessageThreshold: 3,
      duplicateTimeWindow: 30 * 1000, // 30 seconds
      burstLimit: 5,
      burstWindow: 10 * 1000, // 10 seconds
      spamCooldownMinutes: 5,
      rateLimitCooldownSeconds: 30,
      warningDecayMinutes: 60,
      ...config
    };

    // Initialize LRU cache with 10,000 user limit
    // Entries automatically expire after 7 days of inactivity
    this.userActivity = new LRUCache<string, UserActivity>({
      max: 10000,
      ttl: 1000 * 60 * 60 * 24 * 7, // 7 days TTL
      updateAgeOnGet: true, // Refresh TTL on access
    });

    // Clean up old user activity every 5 minutes
    this.cleanupInterval = setInterval(() => {
      this.cleanupOldActivity();
    }, 5 * 60 * 1000);

    logger.info('Rate limiter initialized with LRU cache (max: 10000 users, TTL: 7 days)');
  }

  /**
   * Check if a user is allowed to send a message, and record it if so.
   *
   * Order of checks:
   * 1. an active cooldown or hard block rejects the message outright (no new warning);
   * 2. burst / per-minute / per-hour limits give a warning and a cooldown of
   *    `rateLimitCooldownSeconds`; the third warning becomes a hard block of
   *    `spamCooldownMinutes`;
   * 3. the `duplicateMessageThreshold`-th identical message inside `duplicateTimeWindow` is
   *    spam and hard-blocks the user. Only identical messages inside the window count, so
   *    distinct messages, or a repeat after the window, are unaffected.
   *
   * Rejected messages are not recorded, so they do not count toward later limits.
   *
   * Rate-limit warnings older than `warningDecayMinutes` are forgotten.
   *
   * @returns null if the message is allowed, otherwise why it was rejected.
   */
  check(userId: string, username: string, messageContent: string): RateLimitRejection | null {
    if (!this.config.enabled) return null;
    const now = Date.now();
    let user = this.userActivity.get(userId);

    if (!user) {
      user = {
        userId,
        username,
        messageCount: 0,
        lastMessage: 0,
        recentMessages: [],
        messageHistory: [],
        warningCount: 0,
        isBlocked: false,
        blockedUntil: 0,
        lastWarning: 0
      };
      this.userActivity.set(userId, user);
    }

    // Update username if it changed
    user.username = username;

    // Lift an expired cooldown or block. A hard block clears the warnings it was built on.
    if (user.blockedUntil > 0 && now >= user.blockedUntil) {
      if (user.isBlocked) {
        user.isBlocked = false;
        user.warningCount = 0;
        logger.info(`User ${username} (${userId}) has been unblocked`);
      }
      user.blockedUntil = 0;
    }

    // Enforce an active cooldown or block
    if (this.isPenalised(user, now)) {
      const remainingSeconds = Math.ceil((user.blockedUntil - now) / 1000);
      return {
        kind: 'penalised',
        notify: false,
        message: user.isBlocked
          ? `Messages are paused for ${remainingSeconds} more seconds (rate-limit penalty).`
          : `Rate-limit cooldown: please wait ${remainingSeconds} more seconds before sending another message.`,
      };
    }

    // Forget old warnings, so bursts far apart do not escalate to a hard block
    if (user.warningCount > 0 && now - user.lastWarning >= this.config.warningDecayMinutes * 60_000) {
      user.warningCount = 0;
    }

    this.pruneHistory(user, now);

    // Check burst rate (short-term flooding)
    const recentBurstMessages = user.recentMessages.filter(timestamp => timestamp > now - this.config.burstWindow);
    if (recentBurstMessages.length >= this.config.burstLimit) {
      return this.handleRateLimit(user, `burst limit exceeded (${recentBurstMessages.length}/${this.config.burstLimit} in ${this.config.burstWindow/1000}s)`);
    }

    // Check per-minute rate
    const minuteAgo = now - 60 * 1000;
    const recentMinuteMessages = user.recentMessages.filter(timestamp => timestamp > minuteAgo);
    if (recentMinuteMessages.length >= this.config.maxMessagesPerMinute) {
      return this.handleRateLimit(user, `per-minute limit exceeded (${recentMinuteMessages.length}/${this.config.maxMessagesPerMinute})`);
    }

    // Check per-hour rate (recentMessages holds only the last hour after pruning)
    if (user.recentMessages.length >= this.config.maxMessagesPerHour) {
      return this.handleRateLimit(user, `per-hour limit exceeded (${user.recentMessages.length}/${this.config.maxMessagesPerHour})`);
    }

    // Duplicate detection: identical messages still inside the duplicate window (pruned above)
    const previousDuplicates = user.messageHistory.filter(entry => entry.content === messageContent).length;
    if (previousDuplicates + 1 >= this.config.duplicateMessageThreshold) {
      return this.handleSpam(user, `duplicate message spam detected (${previousDuplicates + 1} identical messages within ${this.config.duplicateTimeWindow / 1000}s)`);
    }

    // Message is allowed - record it
    user.recentMessages.push(now);
    user.messageHistory.push({ content: messageContent, timestamp: now });
    if (user.messageHistory.length > MAX_MESSAGE_HISTORY) {
      user.messageHistory = user.messageHistory.slice(-MAX_MESSAGE_HISTORY);
    }
    user.lastMessage = now;
    user.messageCount++;

    return null; // Message allowed
  }

  /**
   * {@link check}, returning only the text for the sender.
   * @returns null if the message is allowed, otherwise a reason to show the sender.
   */
  checkMessage(userId: string, username: string, messageContent: string): string | null {
    return this.check(userId, username, messageContent)?.message ?? null;
  }

  /** Drop message timestamps older than an hour and history entries outside the duplicate window. */
  private pruneHistory(user: UserActivity, now: number): void {
    const hourAgo = now - HOUR_MS;
    const duplicateCutoff = now - this.config.duplicateTimeWindow;
    user.recentMessages = user.recentMessages.filter(timestamp => timestamp > hourAgo);
    user.messageHistory = user.messageHistory.filter(entry => entry.timestamp > duplicateCutoff);
  }

  /** True while the user's messages are rejected (cooldown or hard block). */
  private isPenalised(user: UserActivity, now: number): boolean {
    return now < user.blockedUntil;
  }

  /**
   * Handle rate limit violation
   */
  private handleRateLimit(user: UserActivity, reason: string): RateLimitRejection {
    user.warningCount++;
    const now = Date.now();
    user.lastWarning = now;

    logger.warn(`Rate limit violation for ${user.username} (${user.userId}): ${reason} (warning ${user.warningCount})`);

    // Progressive penalties
    if (user.warningCount >= WARNINGS_BEFORE_BLOCK) {
      user.isBlocked = true;
      user.blockedUntil = now + (this.config.spamCooldownMinutes * 60 * 1000);
      logger.warn(`User ${user.username} (${user.userId}) blocked for ${this.config.spamCooldownMinutes} minutes due to repeated rate limit violations`);
      return {
        kind: 'blocked',
        notify: true,
        message: `User blocked for ${this.config.spamCooldownMinutes} minutes due to repeated rate limit violations`,
      };
    }

    // Temporary cooldown: enforced at the top of check() until blockedUntil
    user.blockedUntil = now + (this.config.rateLimitCooldownSeconds * 1000);
    return {
      kind: 'warning',
      notify: true,
      message: `Rate limit exceeded (warning ${user.warningCount}/${WARNINGS_BEFORE_BLOCK}): ${reason}. Please wait ${this.config.rateLimitCooldownSeconds} seconds before sending another message.`,
    };
  }

  /**
   * Handle spam detection
   */
  private handleSpam(user: UserActivity, reason: string): RateLimitRejection {
    const now = Date.now();

    logger.warn(`Spam detected for ${user.username} (${user.userId}): ${reason}`);

    // Immediate block for spam
    user.isBlocked = true;
    user.blockedUntil = now + (this.config.spamCooldownMinutes * 60 * 1000);
    user.warningCount += 2; // Spam is more serious than rate limiting
    user.lastWarning = now;

    return {
      kind: 'spam',
      notify: true,
      message: `Spam detected: ${reason}. User blocked for ${this.config.spamCooldownMinutes} minutes.`,
    };
  }

  /**
   * Get statistics about rate limiting
   */
  getStats(): {
    totalUsers: number;
    blockedUsers: number; // Users whose messages are currently rejected (cooldown or block)
    totalMessages: number;
    recentWarnings: number;
    activeUsers: number; // Users active in last hour
  } {
    const now = Date.now();
    const hourAgo = now - HOUR_MS;
    const dayAgo = now - 24 * HOUR_MS;

    let blockedUsers = 0;
    let totalMessages = 0;
    let recentWarnings = 0;
    let activeUsers = 0;

    for (const user of this.userActivity.values()) {
      if (this.isPenalised(user, now)) {
        blockedUsers++;
      }
      totalMessages += user.messageCount;
      if (user.lastWarning > dayAgo) {
        recentWarnings++;
      }
      if (user.lastMessage > hourAgo) {
        activeUsers++;
      }
    }

    return {
      totalUsers: this.userActivity.size,
      blockedUsers,
      totalMessages,
      recentWarnings,
      activeUsers
    };
  }

  /**
   * Get user-specific information
   */
  getUserInfo(userId: string): UserActivity | null {
    return this.userActivity.get(userId) || null;
  }

  /**
   * Manually lift a user's block or cooldown (admin function)
   * @returns false if the user is unknown or not currently blocked/cooling down
   */
  unblockUser(userId: string): boolean {
    const user = this.userActivity.get(userId);
    if (user && (user.isBlocked || this.isPenalised(user, Date.now()))) {
      user.isBlocked = false;
      user.blockedUntil = 0;
      user.warningCount = Math.max(0, user.warningCount - 1); // Reduce warning count
      logger.info(`User ${user.username} (${userId}) manually unblocked`);
      return true;
    }
    return false;
  }

  /**
   * Clear all warnings for a user (admin function)
   */
  clearWarnings(userId: string): boolean {
    const user = this.userActivity.get(userId);
    if (user) {
      user.warningCount = 0;
      user.lastWarning = 0;
      logger.info(`Warnings cleared for user ${user.username} (${userId})`);
      return true;
    }
    return false;
  }

  /**
   * Get list of users whose messages are currently rejected (hard block or cooldown)
   */
  getBlockedUsers(): UserActivity[] {
    const now = Date.now();
    return Array.from(this.userActivity.values())
      .filter(user => this.isPenalised(user, now));
  }

  /**
   * Clean up old user activity to prevent memory leaks.
   * The LRU cache bounds the number of users and expires idle ones via TTL; this pass also
   * drops users idle for a week with no active penalty, and trims the remaining users'
   * timestamp and message history so idle users don't keep message contents in memory.
   */
  private cleanupOldActivity(): void {
    const now = Date.now();
    const oneWeekAgo = now - WEEK_MS;
    let cleanedCount = 0;

    // Collect first, then delete, rather than mutating the cache while iterating it
    const stale: string[] = [];
    this.userActivity.forEach((user, userId) => {
      if (user.lastMessage < oneWeekAgo && !this.isPenalised(user, now)) {
        stale.push(userId);
      } else {
        this.pruneHistory(user, now);
      }
    });
    for (const userId of stale) {
      this.userActivity.delete(userId);
      cleanedCount++;
    }

    if (cleanedCount > 0) {
      logger.debug(`Cleaned up ${cleanedCount} inactive user records`);
    }
  }

  /**
   * Update rate limit configuration
   */
  updateConfig(newConfig: Partial<RateLimitConfig>): void {
    this.config = { ...this.config, ...newConfig };
    logger.info('Rate limiter configuration updated:', newConfig);
  }

  /**
   * Reset all user activity (admin function - use with caution)
   */
  resetAllUsers(): void {
    const userCount = this.userActivity.size;
    this.userActivity.clear();
    logger.warn(`All user activity reset (${userCount} users cleared)`);
  }

  /**
   * Cleanup when shutting down
   */
  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    logger.info('Rate limiter destroyed');
  }
}