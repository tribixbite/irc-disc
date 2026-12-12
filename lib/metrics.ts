import crypto from 'crypto';
import { logger } from './logger';
import type { IPersistence } from './persistence-types';

/**
 * Stored form of a unique-user id: the first 16 hex chars (64 bits) of its SHA-256, so the
 * persisted sets hold no Discord ids or IRC nicks. Collisions are negligible at the cap.
 */
export function uniqueUserKey(id: string): string {
  return crypto.createHash('sha256').update(id).digest('hex').substring(0, 16);
}

/** bot_metrics keys of the persisted unique-user sets (JSON arrays of uniqueUserKey values). */
const UNIQUE_SET_KEYS = { discord: 'unique_discord_user_keys', irc: 'unique_irc_user_keys' } as const;

/**
 * Default cap on per-user metric entries (distinct users counted per platform, and users with
 * a per-user message count). IRC nicks are chosen by whoever connects, so without a cap a
 * single client cycling nicks grows these structures for as long as the process runs.
 */
export const DEFAULT_MAX_TRACKED_USERS = 10_000;

/**
 * A `Set<string>` that stops accepting new members once it holds `capacity` of them.
 *
 * Used for "unique users seen" counts: up to the cap the count is exact; past it `size`
 * stays at the cap and `saturated` is set, so the count reads as "at least `size`".
 * Members already present still answer `has()` and re-adding them is a no-op, so normal
 * traffic from known users is unaffected once the cap is reached.
 */
export class CappedSet extends Set<string> {
  /** True once an add() was refused because the set was full. */
  saturated = false;

  /**
   * @param capacity Maximum number of members kept (must be >= 1).
   */
  constructor(readonly capacity: number) {
    // No iterable is passed to super(): Set's constructor would call this.add() before
    // the subclass fields above are initialised.
    super();
  }

  /** Add a member unless the set is full; a refused add marks the set as saturated. */
  override add(value: string): this {
    if (this.size >= this.capacity && !this.has(value)) {
      this.saturated = true;
      return this;
    }
    return super.add(value);
  }

  /** Remove every member and clear the saturation flag. */
  override clear(): void {
    super.clear();
    this.saturated = false;
  }
}

/**
 * Increment `key` in a bounded count map. The map is kept in least- to most-recently
 * incremented order (an incremented key is moved to the end); when it grows past
 * `capacity`, the lowest counts are dropped first, oldest first among equal counts, down
 * to 90% of `capacity`. Pruning in a batch keeps the amortised cost low, and dropping low
 * counts first means a flood of one-message nicks evicts other one-message nicks rather
 * than the genuinely active users that `topUsers` reports.
 *
 * @returns The number of entries evicted (0 when no pruning was needed).
 */
export function incrementBoundedCount(map: Map<string, number>, key: string, capacity: number): number {
  const current = map.get(key) ?? 0;
  // delete + set moves the key to the end of the Map's iteration order (most recent).
  map.delete(key);
  map.set(key, current + 1);

  if (map.size <= capacity) return 0;

  const target = Math.max(1, Math.floor(capacity * 0.9));
  const excess = map.size - target;
  // Array.prototype.sort is stable, so equal counts keep recency order (oldest first).
  const victims = Array.from(map.entries())
    .sort((a, b) => a[1] - b[1])
    .slice(0, excess);
  for (const [victim] of victims) {
    map.delete(victim);
  }
  return victims.length;
}

/** Construction options for {@link MetricsCollector}. */
export interface MetricsOptions {
  /**
   * Cap on distinct users tracked per platform and on per-user message counts
   * (default {@link DEFAULT_MAX_TRACKED_USERS}). Also applied to per-channel counts.
   */
  maxTrackedUsers?: number;
}

export interface MetricsData {
  // Message statistics
  messagesDiscordToIRC: number;
  messagesIRCToDiscord: number;
  commandsProcessed: number;
  attachmentsSent: number;
  editsProcessed: number;
  deletesProcessed: number;
  
  // Rate limiting statistics
  messagesBlocked: number;
  usersWarned: number;
  usersBlocked: number;
  spamDetected: number;
  
  // Connection statistics
  discordReconnects: number;
  ircReconnects: number;
  connectionErrors: number;
  webhookErrors: number;
  
  // Private message statistics
  pmThreadsCreated: number;
  pmMessagesExchanged: number;
  pmThreadsArchived: number;
  
  // User activity. Both sets are capped (see CappedSet): past the cap `size` is a lower
  // bound and the set's `saturated` flag is true.
  uniqueDiscordUsers: CappedSet;
  uniqueIRCUsers: CappedSet;
  peakConcurrentUsers: number;
  
  // Performance metrics
  messageLatencyMs: number[];
  errorCount: number;
  uptimeStart: number;

  // IRC connection health
  ircConnected: boolean;
  ircLastConnected: number;
  ircLastDisconnected: number;
  ircConnectionUptime: number; // Total time connected in ms
  ircLastActivity: number;

  // Channel activity
  // Both maps are bounded (see incrementBoundedCount): past the cap the lowest counts are
  // evicted, so they describe the most active channels/users rather than every one seen.
  channelActivity: Map<string, number>; // channel -> message count
  userActivity: Map<string, number>; // user -> message count
}

export interface MetricsSummary {
  totalMessages: number;
  messagesPerHour: number;
  uniqueUsers: number;
  errorRate: number;
  averageLatency: number;
  uptime: number;
  topChannels: Array<{ channel: string; messages: number }>;
  topUsers: Array<{ user: string; messages: number }>;
}

export class MetricsCollector {
  private metrics: MetricsData;
  private persistence: IPersistence | null;
  private saveInterval: NodeJS.Timeout;
  private hourlyResetInterval: NodeJS.Timeout;
  
  // Sliding window for recent metrics (last hour)
  private recentMessages: number[] = [];
  private recentErrors: number[] = [];
  private latencyWindow: number[] = [];

  /** Cap applied to the per-user sets and per-user/per-channel count maps. */
  private readonly maxTrackedUsers: number;
  
  /**
   * @param persistence Where counters are saved/restored; null keeps metrics in memory only.
   * @param options Optional bounds; see {@link MetricsOptions}.
   */
  constructor(persistence: IPersistence | null = null, options: MetricsOptions = {}) {
    this.persistence = persistence;
    const cap = options.maxTrackedUsers ?? DEFAULT_MAX_TRACKED_USERS;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new RangeError(`maxTrackedUsers must be a positive integer (got ${cap})`);
    }
    this.maxTrackedUsers = cap;
    this.metrics = this.initializeMetrics();
    
    // Save metrics every 5 minutes
    this.saveInterval = setInterval(() => {
      void this.saveMetrics();
    }, 5 * 60 * 1000);

    // Clean up sliding windows every hour
    this.hourlyResetInterval = setInterval(() => {
      this.cleanupSlidingWindows();
    }, 60 * 60 * 1000);

    // Persisted counters are restored by load(), which the bot calls once the database is
    // open (the constructor runs before persistence.initialize()).

    logger.info('Metrics collector initialized');
  }
  
  private initializeMetrics(): MetricsData {
    return {
      messagesDiscordToIRC: 0,
      messagesIRCToDiscord: 0,
      commandsProcessed: 0,
      attachmentsSent: 0,
      editsProcessed: 0,
      deletesProcessed: 0,
      messagesBlocked: 0,
      usersWarned: 0,
      usersBlocked: 0,
      spamDetected: 0,
      discordReconnects: 0,
      ircReconnects: 0,
      connectionErrors: 0,
      webhookErrors: 0,
      pmThreadsCreated: 0,
      pmMessagesExchanged: 0,
      pmThreadsArchived: 0,
      uniqueDiscordUsers: new CappedSet(this.maxTrackedUsers),
      uniqueIRCUsers: new CappedSet(this.maxTrackedUsers),
      peakConcurrentUsers: 0,
      messageLatencyMs: [],
      errorCount: 0,
      uptimeStart: Date.now(),
      ircConnected: false,
      ircLastConnected: 0,
      ircLastDisconnected: 0,
      ircConnectionUptime: 0,
      ircLastActivity: 0,
      channelActivity: new Map(),
      userActivity: new Map()
    };
  }
  
  /**
   * Record a message being sent from Discord to IRC
   */
  recordDiscordToIRC(userId: string, channel: string, latencyMs?: number): void {
    this.metrics.messagesDiscordToIRC++;
    this.metrics.uniqueDiscordUsers.add(uniqueUserKey(userId));
    this.incrementChannelActivity(channel);
    this.incrementUserActivity(userId);
    this.addToRecentMessages();
    
    if (latencyMs !== undefined) {
      this.recordLatency(latencyMs);
    }
  }
  
  /**
   * Record a message being sent from IRC to Discord
   */
  recordIRCToDiscord(username: string, channel: string, latencyMs?: number): void {
    this.metrics.messagesIRCToDiscord++;
    this.metrics.uniqueIRCUsers.add(uniqueUserKey(username));
    this.incrementChannelActivity(channel);
    this.incrementUserActivity(`irc:${username}`);
    this.addToRecentMessages();
    
    if (latencyMs !== undefined) {
      this.recordLatency(latencyMs);
    }
  }
  
  /**
   * Record a command being processed
   */
  recordCommand(isSlashCommand: boolean = false): void {
    this.metrics.commandsProcessed++;
    
    if (isSlashCommand) {
      // Could track slash commands separately if needed
    }
  }
  
  /**
   * Record an attachment being sent
   */
  recordAttachment(): void {
    this.metrics.attachmentsSent++;
  }
  
  /**
   * Record message edit/delete events
   */
  recordEdit(): void {
    this.metrics.editsProcessed++;
  }
  
  recordDelete(): void {
    this.metrics.deletesProcessed++;
  }
  
  /**
   * Record rate limiting events
   */
  recordMessageBlocked(): void {
    this.metrics.messagesBlocked++;
  }
  
  recordUserWarned(): void {
    this.metrics.usersWarned++;
  }
  
  recordUserBlocked(): void {
    this.metrics.usersBlocked++;
  }
  
  recordSpamDetected(): void {
    this.metrics.spamDetected++;
  }
  
  /**
   * Record connection events
   */
  recordDiscordReconnect(): void {
    this.metrics.discordReconnects++;
  }
  
  recordIRCReconnect(): void {
    this.metrics.ircReconnects++;
  }
  
  recordConnectionError(): void {
    this.metrics.connectionErrors++;
    this.recordError();
  }
  
  recordWebhookError(): void {
    this.metrics.webhookErrors++;
    this.recordError();
  }
  
  /**
   * Record PM events
   */
  recordPMThreadCreated(): void {
    this.metrics.pmThreadsCreated++;
  }
  
  recordPMMessage(): void {
    this.metrics.pmMessagesExchanged++;
  }
  
  recordPMThreadArchived(): void {
    this.metrics.pmThreadsArchived++;
  }
  
  /**
   * Record general errors
   */
  recordError(): void {
    this.metrics.errorCount++;
    this.recentErrors.push(Date.now());
  }
  
  /**
   * Record successful recovery
   */
  recordSuccess(): void {
    // Could track successful operations if needed for metrics
    logger.debug('Successful operation recorded');
  }
  
  /**
   * Record message processing latency
   */
  recordLatency(latencyMs: number): void {
    this.latencyWindow.push(latencyMs);

    // Keep only last 1000 latency measurements
    if (this.latencyWindow.length > 1000) {
      this.latencyWindow = this.latencyWindow.slice(-1000);
    }
  }

  /**
   * Record IRC connection state change
   */
  recordIRCConnected(): void {
    const now = Date.now();

    // If we were disconnected, add the disconnected time to total uptime
    if (!this.metrics.ircConnected && this.metrics.ircLastConnected > 0) {
      const connectedDuration = this.metrics.ircLastDisconnected - this.metrics.ircLastConnected;
      if (connectedDuration > 0) {
        this.metrics.ircConnectionUptime += connectedDuration;
      }
    }

    this.metrics.ircConnected = true;
    this.metrics.ircLastConnected = now;
    this.metrics.ircLastActivity = now;
  }

  recordIRCDisconnected(): void {
    const now = Date.now();

    // If we were connected, add the connected time to total uptime
    if (this.metrics.ircConnected && this.metrics.ircLastConnected > 0) {
      const connectedDuration = now - this.metrics.ircLastConnected;
      if (connectedDuration > 0) {
        this.metrics.ircConnectionUptime += connectedDuration;
      }
    }

    this.metrics.ircConnected = false;
    this.metrics.ircLastDisconnected = now;
  }

  /**
   * Update IRC activity timestamp
   */
  updateIRCActivity(): void {
    this.metrics.ircLastActivity = Date.now();
  }

  /**
   * Get current IRC connection uptime (including current session if connected)
   */
  getIRCUptime(): number {
    let uptime = this.metrics.ircConnectionUptime;

    // Add current session time if connected
    if (this.metrics.ircConnected && this.metrics.ircLastConnected > 0) {
      uptime += (Date.now() - this.metrics.ircLastConnected);
    }

    return uptime;
  }

  /**
   * Get time since last IRC activity
   */
  getTimeSinceIRCActivity(): number {
    if (this.metrics.ircLastActivity === 0) {
      return 0;
    }
    return Date.now() - this.metrics.ircLastActivity;
  }
  
  /**
   * Update peak concurrent users
   */
  updatePeakUsers(currentUsers: number): void {
    if (currentUsers > this.metrics.peakConcurrentUsers) {
      this.metrics.peakConcurrentUsers = currentUsers;
    }
  }
  
  /**
   * Get comprehensive metrics summary
   */
  getSummary(): MetricsSummary {
    const now = Date.now();
    const uptimeMs = now - this.metrics.uptimeStart;
    const uptimeHours = uptimeMs / (1000 * 60 * 60);
    
    const totalMessages = this.metrics.messagesDiscordToIRC + this.metrics.messagesIRCToDiscord;
    const messagesPerHour = uptimeHours > 0 ? totalMessages / uptimeHours : 0;
    
    const uniqueUsers = this.metrics.uniqueDiscordUsers.size + this.metrics.uniqueIRCUsers.size;
    
    // Calculate error rate (errors per 100 messages)
    const errorRate = totalMessages > 0 ? (this.metrics.errorCount / totalMessages) * 100 : 0;
    
    // Calculate average latency
    const averageLatency = this.latencyWindow.length > 0 
      ? this.latencyWindow.reduce((sum, lat) => sum + lat, 0) / this.latencyWindow.length 
      : 0;
    
    // Get top channels by activity
    const topChannels = Array.from(this.metrics.channelActivity.entries())
      .map(([channel, messages]) => ({ channel, messages }))
      .sort((a, b) => b.messages - a.messages)
      .slice(0, 10);
    
    // Get top users by activity
    const topUsers = Array.from(this.metrics.userActivity.entries())
      .map(([user, messages]) => ({ user, messages }))
      .sort((a, b) => b.messages - a.messages)
      .slice(0, 10);
    
    return {
      totalMessages,
      messagesPerHour,
      uniqueUsers,
      errorRate,
      averageLatency,
      uptime: uptimeMs,
      topChannels,
      topUsers
    };
  }
  
  /**
   * Get detailed metrics for admin viewing
   */
  getDetailedMetrics(): MetricsData & { summary: MetricsSummary } {
    return {
      ...this.metrics,
      summary: this.getSummary()
    };
  }
  
  /**
   * Get recent activity (last hour)
   */
  getRecentActivity(): {
    messagesLastHour: number;
    errorsLastHour: number;
    averageLatencyLastHour: number;
  } {
    const oneHourAgo = Date.now() - (60 * 60 * 1000);
    
    const messagesLastHour = this.recentMessages.filter(timestamp => timestamp > oneHourAgo).length;
    const errorsLastHour = this.recentErrors.filter(timestamp => timestamp > oneHourAgo).length;
    
    // Get latency for recent messages (last 100)
    const recentLatencies = this.latencyWindow.slice(-100);
    const averageLatencyLastHour = recentLatencies.length > 0
      ? recentLatencies.reduce((sum, lat) => sum + lat, 0) / recentLatencies.length
      : 0;
    
    return {
      messagesLastHour,
      errorsLastHour,
      averageLatencyLastHour
    };
  }
  
  /**
   * Reset all metrics (admin function)
   */
  resetMetrics(): void {
    logger.warn('Metrics reset by admin command');
    this.metrics = this.initializeMetrics();
    this.recentMessages = [];
    this.recentErrors = [];
    this.latencyWindow = [];
    void this.saveMetrics();
  }
  
  /**
   * Export metrics for external monitoring systems
   */
  exportPrometheusMetrics(): string {
    const summary = this.getSummary();
    
    return `
# HELP discord_irc_messages_total Total number of messages processed
# TYPE discord_irc_messages_total counter
discord_irc_messages_total{direction="discord_to_irc"} ${this.metrics.messagesDiscordToIRC}
discord_irc_messages_total{direction="irc_to_discord"} ${this.metrics.messagesIRCToDiscord}

# HELP discord_irc_users_unique Total unique users seen
# TYPE discord_irc_users_unique gauge
discord_irc_users_unique{platform="discord"} ${this.metrics.uniqueDiscordUsers.size}
discord_irc_users_unique{platform="irc"} ${this.metrics.uniqueIRCUsers.size}

# HELP discord_irc_users_unique_saturated 1 if the unique-user count hit its cap and is a lower bound
# TYPE discord_irc_users_unique_saturated gauge
discord_irc_users_unique_saturated{platform="discord"} ${this.metrics.uniqueDiscordUsers.saturated ? 1 : 0}
discord_irc_users_unique_saturated{platform="irc"} ${this.metrics.uniqueIRCUsers.saturated ? 1 : 0}

# HELP discord_irc_commands_total Total commands processed
# TYPE discord_irc_commands_total counter
discord_irc_commands_total ${this.metrics.commandsProcessed}

# HELP discord_irc_errors_total Total errors encountered
# TYPE discord_irc_errors_total counter
discord_irc_errors_total ${this.metrics.errorCount}

# HELP discord_irc_latency_seconds Message processing latency
# TYPE discord_irc_latency_seconds gauge
discord_irc_latency_seconds ${summary.averageLatency / 1000}

# HELP discord_irc_uptime_seconds Bot uptime in seconds
# TYPE discord_irc_uptime_seconds gauge
discord_irc_uptime_seconds ${summary.uptime / 1000}

# HELP discord_irc_rate_limit_blocks_total Messages blocked by rate limiting
# TYPE discord_irc_rate_limit_blocks_total counter
discord_irc_rate_limit_blocks_total ${this.metrics.messagesBlocked}

# HELP discord_irc_pm_threads_total Private message threads created
# TYPE discord_irc_pm_threads_total counter
discord_irc_pm_threads_total ${this.metrics.pmThreadsCreated}

# HELP discord_irc_connection_status IRC connection status (1=connected, 0=disconnected)
# TYPE discord_irc_connection_status gauge
discord_irc_connection_status ${this.metrics.ircConnected ? 1 : 0}

# HELP discord_irc_uptime_seconds Total IRC connection uptime in seconds
# TYPE discord_irc_uptime_seconds counter
discord_irc_uptime_seconds ${this.getIRCUptime() / 1000}

# HELP discord_irc_last_activity_seconds Time since last IRC activity in seconds
# TYPE discord_irc_last_activity_seconds gauge
discord_irc_last_activity_seconds ${this.getTimeSinceIRCActivity() / 1000}
`.trim();
  }
  
  private incrementChannelActivity(channel: string): void {
    // Channels normally come from the channel mapping, but PM relays pass a nickname here,
    // so this map gets the same bound as the per-user one.
    incrementBoundedCount(this.metrics.channelActivity, channel, this.maxTrackedUsers);
  }
  
  private incrementUserActivity(user: string): void {
    const evicted = incrementBoundedCount(this.metrics.userActivity, user, this.maxTrackedUsers);
    if (evicted > 0) {
      logger.debug(`Metrics: per-user activity map over ${this.maxTrackedUsers} entries; evicted ${evicted} least-active users`);
    }
  }
  
  private addToRecentMessages(): void {
    this.recentMessages.push(Date.now());
    
    // Keep only last 24 hours of message timestamps
    const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
    this.recentMessages = this.recentMessages.filter(timestamp => timestamp > oneDayAgo);
  }
  
  private cleanupSlidingWindows(): void {
    const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);

    // Clean up hourly windows
    this.recentErrors = this.recentErrors.filter(timestamp => timestamp > oneDayAgo);

    // Clean up daily windows
    this.recentMessages = this.recentMessages.filter(timestamp => timestamp > oneDayAgo);

    logger.debug('Cleaned up metrics sliding windows');
  }
  
  private async saveMetrics(): Promise<void> {
    if (!this.persistence) return;
    
    try {
      // Scalar counters are one bot_metrics row each. The unique-user sets are saved as
      // hashed keys (no ids or nicks), bounded by maxTrackedUsers, so the stored form cannot
      // grow with the number of nicks; per-user/per-channel count maps stay in memory.
      await this.persistence.saveMetric('total_messages', (this.metrics.messagesDiscordToIRC + this.metrics.messagesIRCToDiscord).toString());
      await this.persistence.saveMetric('messages_discord_to_irc', this.metrics.messagesDiscordToIRC.toString());
      await this.persistence.saveMetric('messages_irc_to_discord', this.metrics.messagesIRCToDiscord.toString());
      await this.persistence.saveMetric('unique_discord_users', this.metrics.uniqueDiscordUsers.size.toString());
      await this.persistence.saveMetric('unique_irc_users', this.metrics.uniqueIRCUsers.size.toString());
      await this.persistence.saveMetric(UNIQUE_SET_KEYS.discord, JSON.stringify([...this.metrics.uniqueDiscordUsers]));
      await this.persistence.saveMetric(UNIQUE_SET_KEYS.irc, JSON.stringify([...this.metrics.uniqueIRCUsers]));
      await this.persistence.saveMetric('commands_processed', this.metrics.commandsProcessed.toString());
      await this.persistence.saveMetric('errors_total', this.metrics.errorCount.toString());
      await this.persistence.saveMetric('uptime_start', this.metrics.uptimeStart.toString());
      await this.persistence.saveMetric('pm_threads_created', this.metrics.pmThreadsCreated.toString());
      await this.persistence.saveMetric('messages_blocked', this.metrics.messagesBlocked.toString());
      
      logger.debug('Metrics saved to persistence');
    } catch (error) {
      logger.debug('Failed to save metrics (this is normal in test environment):', error);
    }
  }
  
  /** Restore persisted counters. Call after the persistence layer has been initialised. */
  async load(): Promise<void> {
    if (!this.persistence) return;

    try {
      // Load key metrics from persistence
      const totalMessages = await this.persistence.getMetric('total_messages');
      const commands = await this.persistence.getMetric('commands_processed');
      const errors = await this.persistence.getMetric('errors_total');
      const uptime = await this.persistence.getMetric('uptime_start');
      const pmThreads = await this.persistence.getMetric('pm_threads_created');
      const blocked = await this.persistence.getMetric('messages_blocked');
      
      const toIRC = await this.persistence.getMetric('messages_discord_to_irc');
      const toDiscord = await this.persistence.getMetric('messages_irc_to_discord');
      if (toIRC && toDiscord) {
        this.metrics.messagesDiscordToIRC = parseInt(toIRC);
        this.metrics.messagesIRCToDiscord = parseInt(toDiscord);
      } else if (totalMessages) {
        // Saved by an older version (total only): split it evenly
        const total = parseInt(totalMessages);
        this.metrics.messagesDiscordToIRC = Math.floor(total / 2);
        this.metrics.messagesIRCToDiscord = total - this.metrics.messagesDiscordToIRC;
      }

      // Unique users seen before the restart; counted again only if new
      await this.restoreUniqueSet(UNIQUE_SET_KEYS.discord, this.metrics.uniqueDiscordUsers);
      await this.restoreUniqueSet(UNIQUE_SET_KEYS.irc, this.metrics.uniqueIRCUsers);
      
      if (commands) this.metrics.commandsProcessed = parseInt(commands);
      if (errors) this.metrics.errorCount = parseInt(errors);
      if (uptime) this.metrics.uptimeStart = parseInt(uptime);
      if (pmThreads) this.metrics.pmThreadsCreated = parseInt(pmThreads);
      if (blocked) this.metrics.messagesBlocked = parseInt(blocked);
      
      logger.info('Metrics loaded from persistence');
    } catch (error) {
      logger.warn('Failed to load metrics from persistence:', error);
    }
  }
  
  /**
   * Merge a persisted unique-user set into `target`. Older versions stored only the count,
   * which cannot be merged without double-counting, so those start from the live set.
   */
  private async restoreUniqueSet(key: string, target: CappedSet): Promise<void> {
    const stored = await this.persistence?.getMetric(key);
    if (!stored) return;
    try {
      const parsed: unknown = JSON.parse(stored);
      if (!Array.isArray(parsed)) throw new Error('not an array');
      for (const member of parsed) {
        if (typeof member === 'string') target.add(member);
      }
    } catch (error) {
      logger.warn(`Ignoring malformed ${key} metric:`, error);
    }
  }

  /**
   * Cleanup when shutting down
   */
  destroy(): void {
    if (this.saveInterval) {
      clearInterval(this.saveInterval);
    }
    if (this.hourlyResetInterval) {
      clearInterval(this.hourlyResetInterval);
    }
    
    // Final save before shutdown
    void this.saveMetrics();

    logger.info('Metrics collector destroyed');
  }
}