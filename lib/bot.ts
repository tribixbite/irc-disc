import irc from 'irc-upd';
import discord, {
  AnyChannel,
  BaseGuildTextChannel,
  Intents,
  TextChannel,
  ThreadChannel,
  WebhookClient,
} from 'discord.js';
import util from 'util';

// Interface for util with log method (polyfill for Node.js 24+)
interface UtilWithLog {
  log: (...args: unknown[]) => void;
}

// Interface for Discord.js raw gateway packets
interface DiscordRawPacket {
  t: string;
  d?: {
    channel_id?: string;
    author?: {
      username?: string;
    };
    [key: string]: unknown;
  };
}

// Extended Discord Client with diagnostic instance ID
interface DiscordClientWithInstanceId extends discord.Client {
  _instanceId?: string;
}
import { LRUCache } from 'lru-cache';
import { logger } from './logger';
import { validateChannelMapping } from './validators';
import { formatFromDiscordToIRC, formatFromIRCToDiscord, NO_MENTIONS } from './formatting';
// Use runtime-conditional persistence (Bun.Database for Bun, sqlite3 for Node)
import { PersistenceService } from './persistence-wrapper';
import { registerSlashCommands, handleSlashCommand, handleButtonInteraction } from './slash-commands';
import { MessageSynchronizer } from './message-sync';
import { MetricsCollector } from './metrics';
import { MetricsServer } from './metrics-server';
import { RecoveryManager, RecoveryConfig } from './recovery-manager';
import { S3Uploader, S3Config } from './s3-uploader';
import { MentionDetector, MentionConfig } from './mention-detector';
import { StatusNotificationManager } from './status-notifications';
import { IRCUserManager } from './irc-user-manager';
import { RateLimiter, RateLimitConfig, RateLimitRejection } from './rate-limiter';
import { S3KeyStore, keyFilePathFor } from './s3-key-store';

/** Database file used when neither the dbPath option nor IRC_DISC_DB_PATH is set. */
const DEFAULT_DB_PATH = './discord-irc.db';

/** Metrics HTTP server defaults: loopback only unless the operator opts in to exposure. */
const DEFAULT_METRICS_PORT = 3001;
const DEFAULT_METRICS_HOST = '127.0.0.1';

/** Minimum gap between protocol-traffic health reports to the recovery manager. */
const ALIVE_REPORT_INTERVAL_MS = 15_000;

/** Upper bound on archived-thread pages fetched when rebuilding PM mappings (100 each). */
const MAX_ARCHIVED_THREAD_PAGES = 50;

/** Largest bridged attachment re-hosted on S3 (it is buffered in memory first). */
const MAX_BRIDGED_S3_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Delay before rejoining a bridged channel the bot was kicked from. */
const KICK_REJOIN_DELAY_MS = 10_000;

/** Shape of an irc-upd parsed protocol message, as passed to its 'error' event. */
interface IrcProtocolMessage {
  command?: string;
  rawCommand?: string;
  args?: string[];
}

/**
 * Render an irc-upd 'error' payload (a parsed IRC error reply, or an Error thrown from a
 * listener) as a short log string, e.g. "401 err_nosuchnick: bot someone No such nick".
 */
function describeIrcError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const { command, rawCommand, args } = error as IrcProtocolMessage;
    return `${rawCommand ?? '?'} ${command ?? ''}: ${(args ?? []).join(' ')}`.trim();
  }
  return String(error);
}

/**
 * RFC 2812 nickname syntax (letter or special first, then letters, digits, specials, '-'),
 * with a generous length cap since most networks allow far more than the RFC's 9.
 */
const IRC_NICK_PATTERN = /^[A-Za-z[\]\\`_^{|}][A-Za-z0-9[\]\\`_^{|}-]{0,63}$/;

/** True if `nick` is a single syntactically valid IRC nickname (not a channel or list). */
export function isValidIrcNick(nick: string): boolean {
  return IRC_NICK_PATTERN.test(nick);
}

/** Discord API error code for "Unknown Channel" (channel or thread was deleted). */
const DISCORD_UNKNOWN_CHANNEL = 10003;

/**
 * True when a Discord API error definitively means a channel/thread no longer exists, as
 * opposed to a transient failure (5xx, rate limit, network) that should be retried later.
 */
function isUnknownChannelError(error: unknown): boolean {
  return (
    error instanceof discord.DiscordAPIError &&
    (error.code === DISCORD_UNKNOWN_CHANNEL || error.httpStatus === 404)
  );
}

// CRITICAL DIAGNOSTIC: Catch all unhandled promise rejections
// A silent rejection could put the process in a zombie state
process.on('unhandledRejection', (reason, promise) => {
  logger.error('CRITICAL: Unhandled Promise Rejection at:', promise);
  logger.error('Rejection reason:', reason);
});

// Polyfill for deprecated util.log (removed in Node.js 24)
// The irc-upd library still uses it for debug logging
if (!util.log) {
  (util as UtilWithLog).log = function(...args: unknown[]) {
    console.log(new Date().toISOString(), ...args);
  };
}

// Usernames need to be between 2 and 32 characters for webhooks:
const USERNAME_MIN_LENGTH = 2;
const USERNAME_MAX_LENGTH = 32;

const REQUIRED_FIELDS = [
  'server',
  'nickname',
  'channelMapping',
  'discordToken',
];
const DEFAULT_NICK_COLORS = [
  'light_blue',
  'dark_blue',
  'light_red',
  'dark_red',
  'light_green',
  'dark_green',
  'magenta',
  'light_magenta',
  'orange',
  'yellow',
  'cyan',
  'light_cyan',
];
const patternMatch = /{\$(.+?)}/g;

/**
 * An IRC bot, works as a middleman for all communication
 * @param {object} options - server, nickname, channelMapping, outgoingToken, incomingURL
 */
class Bot {
  discord: discord.Client;

  server;
  nickname;
  ircOptions;
  /**
   * Connection settings given at the top level of the config (port, secure, password,
   * sasl). They take precedence over the same keys in ircOptions, so the IRC_PASSWORD /
   * IRC_SASL_* environment overrides applied by the CLI actually reach irc-upd.
   */
  ircConnectionOverrides: Record<string, unknown>;
  discordToken;
  commandCharacters: string[];
  ircNickColor;
  ircNickColors;
  parallelPingFix;
  /** `allowPrivateS3Endpoints`: per-guild S3 endpoints may be http:// or private addresses. */
  allowPrivateS3Endpoints: boolean;
  channels;
  ircStatusNotices;
  announceSelfJoin;
  webhookOptions;
  ignoreUsers;

  format;
  formatIRCText;
  formatURLAttachment;
  formatCommandPrelude;
  formatDiscord;
  formatWebhookAvatarURL;
  channelUsers;
  channelMapping;
  webhooks: Record<string, { id: unknown; client: WebhookClient }>;
  invertedMapping;
  autoSendCommands;
  ircClient;

  // Private Message functionality
  privateMessages;
  pmChannelId;
  /** Source of the key encrypting stored S3 credentials (see s3-key-store.ts). */
  s3KeyStore: S3KeyStore;
  pmThreadPrefix;
  pmAutoArchive;
  pmThreads: LRUCache<string, string>; // ircNick -> threadId mapping with LRU eviction

  // Persistence service
  persistence: PersistenceService;
  
  // Message synchronization
  messageSync: MessageSynchronizer;

  // Metrics collection
  metrics: MetricsCollector;

  // Metrics HTTP server
  metricsServer?: MetricsServer;

  // Rate limiting for message spam protection
  rateLimiter: RateLimiter;
  
  // Error recovery and reconnection
  recoveryManager: RecoveryManager;
  
  // S3 file upload service (optional)
  s3Uploader?: S3Uploader;
  
  // Mention detection service
  mentionDetector: MentionDetector;
  
  // Status notification manager
  statusNotifications: StatusNotificationManager;
  
  // IRC user information manager
  ircUserManager!: IRCUserManager;

  // IRC connection state tracking
  private ircConnected: boolean = false;
  private ircRegistered: boolean = false;
  private ircReconnecting: boolean = false; // Guard against concurrent reconnections
  private lastIRCActivity: number = Date.now();
  /** IRC supervisor: started in connect(), stopped only by disconnect(). */
  private ircHealthCheckInterval?: NodeJS.Timeout;
  /** Periodic IRC user-data cleanup; one per bot, not one per registration. */
  private ircUserCleanupInterval?: NodeJS.Timeout;
  /** Set by disconnect() so a deliberate shutdown is not treated as a failure. */
  private shuttingDown: boolean = false;
  /** In-flight findOrCreatePmThread calls, keyed by lower-cased nick (see that method). */
  private pmThreadLocks = new Map<string, Promise<ThreadChannel | null>>();
  /** Last time protocol traffic was reported to the recovery manager, per service. */
  private lastAliveReport: Record<'discord' | 'irc', number> = { discord: 0, irc: 0 };

  // NickServ GHOST recovery: at most one attempt per IRC connection
  private ghostAttempted: boolean = false;
  /** Opt-out for GHOST recovery (`nickServGhost: false`); requires a password either way. */
  private nickServGhost: boolean;

  constructor(options: Record<string, unknown>) {
    for (const field of REQUIRED_FIELDS) {
      if (!options[field]) {
        throw new Error(`Missing configuration field: ${field}`);
      }
    }

    validateChannelMapping(options.channelMapping);

    this.discord = Bot.createDiscordClient();

    // Add unique instance ID for debugging
    (this.discord as DiscordClientWithInstanceId)._instanceId = Math.random().toString(36).substring(7);
    logger.info(`[DIAGNOSTIC] Discord Client created with instance ID: ${(this.discord as DiscordClientWithInstanceId)._instanceId}`);

    this.server = options.server;
    this.nickname = options.nickname;
    this.ircOptions = options.ircOptions;
    this.ircConnectionOverrides = Bot.connectionOverridesFrom(options);
    this.nickServGhost = options.nickServGhost !== false;

    // Initialize persistence service with configurable cleanup thresholds
    // dbPath precedence: config option > IRC_DISC_DB_PATH env > ./discord-irc.db
    const dbPath = (options.dbPath as string | undefined) ?? process.env.IRC_DISC_DB_PATH ?? DEFAULT_DB_PATH;
    this.s3KeyStore = new S3KeyStore(keyFilePathFor(dbPath));
    this.persistence = new PersistenceService(
      dbPath,
      options.dbCleanupPMThreadDays as number | undefined,
      options.dbCleanupChannelUsersDays as number | undefined
    );
    this.discordToken = options.discordToken;
    this.commandCharacters = (options.commandCharacters as string[]) || [];
    this.ircNickColor = options.ircNickColor !== false; // default to true
    this.ircNickColors = options.ircNickColors || DEFAULT_NICK_COLORS;
    this.parallelPingFix = options.parallelPingFix === true; // default: false
    this.allowPrivateS3Endpoints = options.allowPrivateS3Endpoints === true; // default: false
    this.channels = Object.values(
      options.channelMapping as Record<string, string>,
    );
    this.ircStatusNotices = options.ircStatusNotices;
    this.announceSelfJoin = options.announceSelfJoin;
    this.webhookOptions = options.webhooks;

    // Nicks to ignore
    this.ignoreUsers = options.ignoreUsers || {};
    this.ignoreUsers.irc = this.ignoreUsers.irc || [];
    this.ignoreUsers.discord = this.ignoreUsers.discord || [];
    this.ignoreUsers.discordIds = this.ignoreUsers.discordIds || [];

    // "{$keyName}" => "variableValue"
    // author/nickname: nickname of the user who sent the message
    // discordChannel: Discord channel (e.g. #general)
    // ircChannel: IRC channel (e.g. #irc)
    // text: the (appropriately formatted) message content
    this.format = options.format || {};

    // "{$keyName}" => "variableValue"
    // displayUsername: nickname with wrapped colors
    // attachmentURL: the URL of the attachment (only applicable in formatURLAttachment)
    logger.debug('format.ircText from config:', JSON.stringify(this.format.ircText));
    this.formatIRCText = this.format.ircText || '<{$displayUsername}> {$text}';
    logger.info(`Using IRC text format: ${this.formatIRCText}`);
    this.formatURLAttachment =
      this.format.urlAttachment || '<{$displayUsername}> {$attachmentURL}';

    // "{$keyName}" => "variableValue"
    // side: "Discord" or "IRC"
    if ('commandPrelude' in this.format) {
      this.formatCommandPrelude = this.format.commandPrelude;
    } else {
      this.formatCommandPrelude = 'Command sent from {$side} by {$nickname}:';
    }

    // "{$keyName}" => "variableValue"
    // withMentions: text with appropriate mentions reformatted
    this.formatDiscord =
      this.format.discord || '**<{$author}>** {$withMentions}';

    // "{$keyName} => "variableValue"
    // nickname: nickame of IRC message sender
    this.formatWebhookAvatarURL = this.format.webhookAvatarURL;

    // Keep track of { channel => [list, of, usernames] } for ircStatusNotices
    this.channelUsers = {};

    this.channelMapping = {};
    this.invertedMapping = {};
    this.webhooks = {};

    // Remove channel passwords from the mapping and lowercase IRC channel names
    for (const [discordChan, ircChan] of Object.entries(
      options.channelMapping as Record<string, string>,
    )) {
      const splut = ircChan.split(' ')[0].toLowerCase();
      this.channelMapping[discordChan] = splut;
      this.invertedMapping[splut] = discordChan;
    }

    this.autoSendCommands = options.autoSendCommands || [];

    // Private Message configuration
    this.privateMessages = options.privateMessages || {};
    this.pmChannelId = this.privateMessages.channelId || this.privateMessages.channel;
    this.pmThreadPrefix = this.privateMessages.threadPrefix || 'PM: ';
    this.pmAutoArchive = this.privateMessages.autoArchive || 60; // minutes

    // Use LRU cache to prevent memory leaks from unbounded PM thread tracking
    // Limits to 500 most recent conversations (configurable via options)
    const pmCacheSize = options.pmThreadCacheSize as number || 500;
    this.pmThreads = new LRUCache<string, string>({
      max: pmCacheSize,
      ttl: 1000 * 60 * 60 * 24 * 7, // 7 days TTL
    });
    
    // Initialize message synchronization
    this.messageSync = new MessageSynchronizer(this);

    // Metrics config: `metrics: { enabled, port, host, token, maxTrackedUsers }`
    const metricsOptions = (options.metrics ?? {}) as {
      enabled?: boolean; port?: number; host?: string; token?: string; maxTrackedUsers?: number;
    };

    // Initialize metrics collection
    const metricsBounds = { maxTrackedUsers: metricsOptions.maxTrackedUsers };
    try {
      this.metrics = new MetricsCollector(this.persistence, metricsBounds);
    } catch (error) {
      logger.warn('Failed to initialize metrics with persistence, using in-memory metrics:', error);
      this.metrics = new MetricsCollector(null, metricsBounds);
    }

    // Initialize rate limiter for message spam protection
    // `rateLimiting` is the documented key; `rateLimitConfig` is accepted for older configs
    const rateLimitConfig: Partial<RateLimitConfig> = options.rateLimiting || options.rateLimitConfig || {};
    this.rateLimiter = new RateLimiter(rateLimitConfig);

    // Initialize metrics HTTP server (optional, disabled by default). Documented config is
    // `metrics: { enabled, port, host }`; a bare `metricsPort` is accepted for older configs.
    const legacyMetricsPort = options.metricsPort as number | undefined;
    if (metricsOptions.enabled || legacyMetricsPort) {
      this.metricsServer = new MetricsServer(
        this.metrics,
        metricsOptions.port ?? legacyMetricsPort ?? DEFAULT_METRICS_PORT,
        metricsOptions.host ?? DEFAULT_METRICS_HOST,
        metricsOptions.token ?? process.env.METRICS_TOKEN,
      );
    }
    
    // Initialize error recovery manager
    try {
      const recoveryConfig = options.recovery as Partial<RecoveryConfig> || {};
      this.recoveryManager = new RecoveryManager(recoveryConfig);
      this.setupRecoveryHandlers();
    } catch (error) {
      logger.warn('Failed to initialize recovery manager:', error);
      // Create a minimal recovery manager for tests
      this.recoveryManager = new RecoveryManager();
      this.setupRecoveryHandlers();
    }
    
    // Initialize S3 uploader (optional)
    const s3Config = this.loadS3Config(options.s3 as Partial<S3Config>);
    if (s3Config) {
      try {
        this.s3Uploader = new S3Uploader(s3Config);
        // Test connection on initialization (async, fire and forget)
        void this.s3Uploader.testConnection().then(result => {
          if (!result.success) {
            logger.error('S3 connection test failed, disabling S3 uploads:', result.error);
            this.s3Uploader = undefined;
          }
        });
      } catch (error) {
        logger.error('Failed to initialize S3 uploader:', error);
        this.s3Uploader = undefined;
      }
    }
    
    // Initialize mention detection
    const mentionConfig = this.loadMentionConfig(options.mentions as Partial<MentionConfig>);
    this.mentionDetector = new MentionDetector(mentionConfig);
    
    // Initialize status notifications
    // IMPORTANT: StatusNotificationManager was added in our fork and is NOT in the original
    // It defaults to enabled=true, which causes join message spam
    // Disable it by default to match original behavior, only enable if explicitly configured
    const statusConfig = StatusNotificationManager.loadConfig(options);
    // Pass enabled=false to constructor to prevent spam (respects explicit config if set)
    const finalStatusConfig: Partial<typeof statusConfig> & { enabled: boolean } = {
      ...statusConfig,
      enabled: (options.statusNotifications as Record<string, unknown> | undefined)?.enabled as boolean ?? false
    };
    this.statusNotifications = new StatusNotificationManager(finalStatusConfig);
  }

  /**
   * Resolves a hostname to an IP address using `ping` command.
   * This is a workaround for environments like Termux where Node/Bun's internal
   * DNS resolver may fail with ECONNREFUSED, but shell commands work fine.
   * @param hostname The hostname to resolve.
   * @returns The resolved IP address as a string, or the original hostname on failure.
   */
  async resolveViaGetent(hostname: string): Promise<string> {
    try {
      // Only use Bun.spawn() when running in Bun runtime
      if (typeof Bun === 'undefined') {
        // In Node.js or test environment, just return hostname without DNS resolution
        return hostname;
      }

      // Use ping -c 1 to resolve hostname to IP
      // ping output includes the resolved IP in parentheses: "PING irc.libera.chat (103.196.37.95)"
      const proc = Bun.spawn(['ping', '-c', '1', hostname]);
      const rawOutput = await new Response(proc.stdout).text();
      void await proc.exited; // Wait for process to exit, but don't need exit code

      // Extract IP from ping output using regex
      // Match pattern like: PING hostname (IP) or PING IP (IP)
      const ipMatch = rawOutput.match(/PING [^\s]+ \(([0-9.]+)\)/);

      if (ipMatch && ipMatch[1]) {
        const ipAddress = ipMatch[1];
        logger.info(`✅ Successfully resolved ${hostname} to ${ipAddress} via ping.`);
        return ipAddress;
      } else {
        logger.warn(`ping output did not contain IP for ${hostname}. Output: ${rawOutput.substring(0, 200)}. Falling back to hostname.`);
        return hostname; // Fallback
      }
    } catch (error) {
      logger.error(`Error spawning ping process to resolve ${hostname}:`, error);
      return hostname; // Fallback on spawn error
    }
  }

  async connect(): Promise<void> {
    logger.debug('Connecting to IRC and Discord');

    // Initialize persistence service first
    await this.persistence.initialize();

    // Resolve the S3 credential encryption key (env > key file > migrated legacy DB copy)
    await this.s3KeyStore.load(this.persistence);

    // Restore persisted metric counters now that the database is open
    await this.metrics.load();

    // Load existing data from persistence
    const persistedPMThreads = await this.persistence.getAllPMThreads();

    // Convert Map from persistence to LRU cache
    for (const [nick, threadId] of persistedPMThreads.entries()) {
      this.pmThreads.set(nick, threadId);
    }

    const channelUsersData = await this.persistence.getAllChannelUsers();

    // Copy each Set so later in-memory changes never alias the persistence layer's data
    for (const [channel, users] of Object.entries(channelUsersData)) {
      this.channelUsers[channel] = new Set(users);
    }
    
    // Load message sync history from persistence
    await this.messageSync.loadHistoryFromPersistence();

    // Attach Discord event listeners BEFORE login to capture all connection events
    // This prevents race conditions where errors during login are lost
    this.attachDiscordListeners();

    try {
      logger.info(`[DIAGNOSTIC] Logging in to Discord with client instance: ${(this.discord as DiscordClientWithInstanceId)._instanceId}`);
      await this.discord.login(this.discordToken);
      logger.debug(`Discord login resolved for client instance ${(this.discord as DiscordClientWithInstanceId)._instanceId}`);
    } catch (error) {
      logger.error('Discord login promise rejected:', error);
      throw error; // Re-throw to ensure the application fails fast
    }

    // Extract id and token from Webhook urls and connect.
    for (const [channel, url] of Object.entries(
      (this.webhookOptions ?? {}) as Record<string, string>,
    )) {
      const [id, token] = url.split('/').slice(-2);
      const client = new discord.WebhookClient({ id, token });
      this.webhooks[channel] = {
        id,
        client,
      };
    }

    // CRITICAL FIX: Defer IRC initialization to next event loop tick
    // The IRC client constructor blocks the event loop synchronously,
    // starving Discord.js and preventing message events. setImmediate()
    // allows Discord to process messages before IRC initialization blocks.
    setImmediate(() => {
      void (async () => {
      try {
        logger.info('Initializing IRC client in next event loop tick...');

        // WORKAROUND: Resolve DNS via shell command because Bun/Node DNS fails in Termux
        // Both Bun's resolver and Node.js dns.lookup() fail with ECONNREFUSED
        // Shell commands (nc, ping, getent) work fine, so we leverage them
        const ircServerAddress = await this.resolveViaGetent(this.server);

        this.ircClient = new irc.Client(ircServerAddress, this.nickname, this.buildIrcClientOptions());

        // Initialize IRC user manager
        this.ircUserManager = new IRCUserManager(this.ircClient, {
          enableWhois: false
        });

        // Attach IRC event listeners BEFORE connecting
        this.attachIRCListeners();
        logger.info('IRC client constructed and listeners attached.');

        // Connect to IRC (autoConnect: false means we must connect manually)
        // retryCount is 0 to disable auto-retry - RecoveryManager handles reconnection
        logger.info(`Connecting to IRC server: ${ircServerAddress} (${this.server})`);
        this.ircClient.connect(0, () => {
          // This callback fires upon successful registration to IRC server
          logger.info(`✅ Successfully connected and registered to IRC server: ${this.server}`);
        });
      } catch (error) {
        logger.error('Failed to initialize IRC client:', error);
      }
      })();
    });

    // The IRC supervisor runs for the bot's whole lifetime, starting now rather than on the
    // first successful registration: if IRC is unreachable at startup it must still retry.
    this.startIRCHealthMonitoring();

    // IRC user data cleanup (every 6 hours), against whichever user manager is current
    this.ircUserCleanupInterval = setInterval(() => {
      this.ircUserManager?.cleanup();
    }, 6 * 60 * 60 * 1000);
    this.ircUserCleanupInterval.unref?.();

    // Start metrics HTTP server if configured
    if (this.metricsServer) {
      this.metricsServer.start();
    }
  }

  async disconnect() {
    this.shuttingDown = true;

    // Stop the IRC supervisor and periodic jobs
    this.stopIRCHealthMonitoring();
    if (this.ircUserCleanupInterval) {
      clearInterval(this.ircUserCleanupInterval);
      this.ircUserCleanupInterval = undefined;
    }

    // Update connection state
    this.ircConnected = false;
    this.ircRegistered = false;

    // Either client may be absent (IRC still initialising, or mid-reconnect)
    this.ircClient?.disconnect();
    this.discord?.destroy();
    for (const x of Object.values(this.webhooks)) {
      x.client.destroy();
    }
    // Save message sync history to persistence
    await this.messageSync.saveHistoryToPersistence();
    // Cleanup IRC user manager
    this.ircUserManager?.cleanup();
    // Stop metrics HTTP server
    if (this.metricsServer) {
      this.metricsServer.stop();
    }
    // Cleanup metrics collector
    this.metrics.destroy();
    // Cleanup rate limiter
    this.rateLimiter.destroy();
    // Cleanup recovery manager
    this.recoveryManager.destroy();
    // Close persistence service
    await this.persistence.close();
  }
  
  private setupRecoveryHandlers(): void {
    // Handle recovery attempts
    this.recoveryManager.on('attemptReconnection', (service: 'discord' | 'irc', callback: (success: boolean) => void) => {
      void (async () => {
      try {
        logger.info(`Attempting to reconnect ${service}...`);
        
        if (this.shuttingDown) {
          callback(false);
          return;
        }
        // Another path (the supervisor, or discord.js's own resume) may have restored the
        // connection while the recovery manager was backing off: don't tear it down again.
        if (service === 'discord') {
          const success = this.discord.isReady() || await this.reconnectDiscord();
          callback(success);
        } else if (service === 'irc') {
          const success = this.isIRCConnected() || await this.reconnectIRC();
          callback(success);
        }
      } catch (error) {
        logger.error(`Reconnection attempt failed for ${service}:`, error);
        callback(false);
      }
      })();
    });

    // Log recovery events
    this.recoveryManager.on('recoveryStarted', (service, error, maxRetries) => {
      logger.warn(`🔄 Recovery started for ${service}: ${error.message}`);
      this.metrics.recordConnectionError();

      // Send IRC reconnecting notification
      if (service === 'irc') {
        this.sendIRCConnectionNotification('reconnecting', undefined, 1, maxRetries);
      }
    });

    this.recoveryManager.on('recoverySucceeded', (service, attempt) => {
      logger.info(`✅ Recovery successful for ${service} on attempt ${attempt}`);
      this.metrics.recordSuccess();
      // The 'connected' notification is sent by the IRC 'registered' handler
    });

    this.recoveryManager.on('recoveryFailed', (service, error) => {
      logger.error(`❌ Recovery failed for ${service}: ${error.message}`);
      this.metrics.recordError();
    });

    this.recoveryManager.on('circuitBreakerTripped', (service, health) => {
      logger.error(`🚫 Circuit breaker tripped for ${service} after ${health.consecutiveFailures} failures`);
    });

    this.recoveryManager.on('circuitBreakerReset', (service) => {
      logger.info(`🔓 Circuit breaker reset for ${service}`);
    });

    this.recoveryManager.on('serviceSilent', (service, health) => {
      const silentMs = Date.now() - health.lastSuccessful;
      logger.warn(`⚠️ ${service} has been silent for ${silentMs}ms`);

      // If IRC has been silent for more than 2 minutes and we're not already reconnecting,
      // check if IRC is actually connected and trigger reconnection if not
      if (service === 'irc' && silentMs > 120000 && !this.ircReconnecting) {
        // Use isIRCConnected() which checks both flags AND actual socket state
        if (!this.isIRCConnected()) {
          logger.warn(`🔄 IRC appears disconnected (silent for ${Math.round(silentMs / 1000)}s), triggering reconnection...`);

          // Reset circuit breaker to allow reconnection (previous failure state is stale)
          if (!this.recoveryManager.isServiceAvailable('irc')) {
            logger.info('Resetting IRC circuit breaker to allow reconnection after extended silence');
            this.recoveryManager.resetCircuitBreaker('irc');
          }

          this.recoveryManager.recordFailure('irc', new Error(`IRC silent for ${Math.round(silentMs / 1000)}s - connection lost`));
        }
      }
    });
  }

  /**
   * Attempt to reconnect Discord client
   */
  private async reconnectDiscord(): Promise<boolean> {
    try {
      logger.info('Reconnecting Discord client...');
      
      // Destroy the old client (and its listeners) unconditionally
      this.discord.removeAllListeners();
      this.discord.destroy();

      // Wait a moment for cleanup
      await new Promise(resolve => setTimeout(resolve, 2000));

      this.discord = Bot.createDiscordClient();
      this.attachDiscordListeners();

      // Subscribe to 'ready' before login: it can fire before login() resolves
      const ready = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Discord connection timeout')), 30000);
        this.discord.once('ready', () => {
          clearTimeout(timeout);
          resolve();
        });
      });
      await this.discord.login(this.discordToken);
      await ready;

      // Note: Slash commands persist on Discord's servers, no need to re-register on reconnect
      // They were registered during initial 'ready' event

      logger.info('Discord reconnection successful');
      this.metrics.recordDiscordReconnect();
      this.recoveryManager.recordSuccess('discord');
      
      return true;
      
    } catch (error) {
      logger.error('Discord reconnection failed:', error);
      this.recoveryManager.recordFailure('discord', error as Error);
      return false;
    }
  }

  /**
   * Attempt to reconnect IRC client
   */
  private async reconnectIRC(): Promise<boolean> {
    // Guard against concurrent reconnections
    if (this.ircReconnecting) {
      logger.debug('IRC reconnection already in progress, skipping duplicate attempt');
      return false;
    }

    this.ircReconnecting = true;

    try {
      logger.info('Reconnecting IRC client...');

      // CRITICAL: Properly destroy old IRC client to prevent duplicate connections
      if (this.ircClient) {
        logger.info('Destroying old IRC client before reconnection...');

        // Remove all event listeners to prevent ghost handlers
        this.ircClient.removeAllListeners();

        // Disconnect regardless of state (could be connecting, open, or errored)
        try {
          this.ircClient.disconnect('Reconnecting');
        } catch (e) {
          logger.debug('IRC disconnect error (expected if already disconnected):', e);
        }

        // Clear the reference
        this.ircClient = null as unknown as typeof this.ircClient;
      }

      // Wait for cleanup to complete
      await new Promise(resolve => setTimeout(resolve, 2000));

      // CRITICAL: Resolve DNS via shell workaround (same as initial connection)
      logger.info(`Resolving IRC server hostname: ${this.server}`);
      const ircServerAddress = await this.resolveViaGetent(this.server);

      // Create new IRC client with resolved IP address
      this.ircClient = new irc.Client(ircServerAddress, this.nickname, this.buildIrcClientOptions());

      // Re-initialize IRC user manager with WHOIS disabled by default
      this.ircUserManager = new IRCUserManager(this.ircClient, {
        enableWhois: false // Disabled to prevent WHOIS timeout spam
      });

      // Re-attach IRC listeners
      this.attachIRCListeners();

      // Connect to IRC and wait for registration
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('IRC connection timeout after 30s'));
        }, 30000);

        this.ircClient.once('registered', () => {
          clearTimeout(timeout);
          resolve(void 0);
        });

        // Fail fast on transport loss instead of waiting out the timeout. Protocol error
        // replies ('error') during registration are not fatal (see attachIRCListeners).
        this.ircClient.once('netError', (error: unknown) => {
          clearTimeout(timeout);
          reject(error instanceof Error ? error : new Error(String(error)));
        });
        this.ircClient.once('abort', () => {
          clearTimeout(timeout);
          reject(new Error('IRC connection closed during registration'));
        });

        // Explicitly connect with retryCount: 0 (no auto-retry)
        this.ircClient.connect(0);
      });

      logger.info(`✅ IRC reconnection successful to ${ircServerAddress} (${this.server})`);
      this.metrics.recordIRCReconnect();
      this.recoveryManager.recordSuccess('irc');

      return true;

    } catch (error) {
      logger.error('❌ IRC reconnection failed:', error);
      this.recoveryManager.recordFailure('irc', error as Error);
      return false;
    } finally {
      // Always reset reconnection flag
      this.ircReconnecting = false;
    }
  }

  /**
   * Tell the recovery manager a service is alive because protocol traffic arrived. Throttled:
   * gateway/IRC traffic can be frequent and recordSuccess emits an event each time.
   */
  private reportAlive(service: 'discord' | 'irc'): void {
    const now = Date.now();
    if (now - this.lastAliveReport[service] < ALIVE_REPORT_INTERVAL_MS) return;
    this.lastAliveReport[service] = now;
    this.recoveryManager.recordSuccess(service);
  }

  /** Discord client with the intents/partials the bridge needs; used at start and on reconnect. */
  private static createDiscordClient(): discord.Client {
    return new discord.Client({
      retryLimit: 3,
      intents: [
        Intents.FLAGS.GUILDS,
        Intents.FLAGS.GUILD_MESSAGES,
        Intents.FLAGS.GUILD_MESSAGE_REACTIONS,
        Intents.FLAGS.GUILD_MEMBERS, // Required for member cache (nicknames, avatars)
        Intents.FLAGS.MESSAGE_CONTENT, // Required for message.content access
      ],
      partials: ['MESSAGE'], // Edit/delete events for uncached messages
    });
  }

  /** Map top-level connection config keys onto irc-upd client options. */
  private static connectionOverridesFrom(options: Record<string, unknown>): Record<string, unknown> {
    const overrides: Record<string, unknown> = {};
    if (options.port !== undefined) overrides.port = options.port;
    if (options.secure !== undefined) overrides.secure = options.secure;
    if (options.password !== undefined) overrides.password = options.password;
    const sasl = options.sasl as { username?: string; password?: string } | undefined;
    if (sasl?.username && sasl.password) {
      // irc-upd authenticates SASL PLAIN with opt.userName / opt.password
      overrides.sasl = true;
      overrides.userName = sasl.username;
      overrides.password = sasl.password;
    }
    return overrides;
  }

  /** Effective IRC password (server PASS / SASL / NickServ), if any is configured. */
  get ircPassword(): string | undefined {
    const merged = { ...(this.ircOptions as Record<string, unknown> | undefined), ...this.ircConnectionOverrides };
    return typeof merged.password === 'string' ? merged.password : undefined;
  }

  /**
   * Build options for a new irc-upd Client; used for the initial connection and every
   * reconnect so both behave identically. Precedence (lowest to highest): bridge defaults,
   * user ircOptions, top-level connection settings, then settings the bridge must own.
   */
  buildIrcClientOptions(): Record<string, unknown> {
    const options: Record<string, unknown> = {
      userName: this.nickname,
      realName: this.nickname,
      floodProtection: true,
      floodProtectionDelay: 500,
      ...(this.ircOptions as Record<string, unknown> | undefined),
      ...this.ircConnectionOverrides,
      channels: this.channels,
      // The bridge owns reconnection (RecoveryManager + DNS workaround), so irc-upd must
      // neither connect on construction nor retry on its own.
      retryCount: 0,
      autoConnect: false,
      autoRenick: true,
    };

    // Default to UTF-8 so non-English text relayed to Discord isn't corrupted
    if (!Object.prototype.hasOwnProperty.call(options, 'encoding')) {
      if (irc.canConvertEncoding()) {
        options.encoding = 'utf-8';
      } else {
        logger.warn(
          'Cannot convert message encoding; you may encounter corrupted characters with non-English text.\n' +
            'For information on how to fix this, please see: https://github.com/Throne3d/node-irc#character-set-detection',
        );
      }
    }

    // We connect to a pre-resolved IP, so TLS needs the hostname for SNI and certificate
    // validation. Preserve any TLS options the user supplied as an object.
    const { secure } = options;
    options.secure = secure
      ? { ...(typeof secure === 'object' ? secure : {}), servername: this.server }
      : false;

    return options;
  }

  attachListeners() {
    this.attachDiscordListeners();
    this.attachIRCListeners();
  }

  private attachDiscordListeners() {
    // Gateway diagnostics: debug level only (heartbeats and raw packets are very chatty, and
    // message details must not land in production logs)
    this.discord.on('raw', (packet: DiscordRawPacket) => {
      this.reportAlive('discord');
      if (packet.t === 'MESSAGE_CREATE') {
        logger.debug(`[RAW] MESSAGE_CREATE in channel ${packet.d?.channel_id}`);
      }
    });

    this.discord.on('debug', (info: string) => {
      logger.debug(`[DJS DEBUG] ${info}`);
    });

    this.discord.on('warn', (warning: string) => {
      logger.warn(`[DJS WARN] ${warning}`);
    });

    this.discord.on('ready', () => {
      void this.onDiscordReady().catch((error) => {
        logger.error('Error during Discord ready initialisation:', error);
      });
    });

    // discord.js resumes/reconnects shards by itself; transient 'error' events are logged
    // only. Recovery is triggered when a shard gives up ('shardDisconnect': it will not
    // reconnect) or the session is invalidated.
    this.discord.on('error', (error) => {
      logger.error('Received error event from Discord', error);
      this.metrics.recordConnectionError();
    });

    this.discord.on('shardDisconnect', (event, shardId) => {
      if (this.shuttingDown) return;
      logger.warn(`Discord shard ${shardId} disconnected for good (code ${event.code})`);
      this.recoveryManager.recordFailure('discord', new Error(`Discord shard disconnected (code ${event.code})`));
    });

    this.discord.on('invalidated', () => {
      if (this.shuttingDown) return;
      logger.warn('Discord session invalidated');
      this.recoveryManager.recordFailure('discord', new Error('Discord session invalidated'));
    });

    this.discord.on('shardReconnecting', (shardId) => {
      logger.info(`Discord shard ${shardId} reconnecting`);
    });

    this.discord.on('shardResume', () => {
      this.recoveryManager.recordSuccess('discord');
    });

    this.discord.on('messageCreate', (message) => {
      logger.debug(`messageCreate in ${message.channel.id} from ${message.author.tag}`);
      // Quick check: is this a PM thread message?
      if (message.channel &&
          typeof message.channel.isThread === 'function' &&
          message.channel.isThread() &&
          message.channel.name &&
          message.channel.name.startsWith(this.pmThreadPrefix)) {
        // Handle PM thread message asynchronously
        this.handleDiscordPrivateMessage(message).catch((error) => {
          logger.error('Error handling Discord PM:', error);
        });
        return;
      }

      // Handle regular channel messages with proper error handling
      this.sendToIRC(message).catch((error) => {
        logger.error('Error sending Discord message to IRC:', error);
      });
    });
    logger.info('[DIAGNOSTIC] messageCreate listener attached');

    // Async handlers must not reject into the EventEmitter (unhandled rejections)
    this.discord.on('interactionCreate', (interaction) => {
      const handled = interaction.isCommand()
        ? handleSlashCommand(interaction, this)
        : interaction.isButton()
          ? handleButtonInteraction(interaction, this)
          : Promise.resolve();
      handled.catch((error) => logger.error('Error handling interaction:', error));
    });

    this.discord.on('messageUpdate', (oldMessage, newMessage) => {
      this.messageSync.handleMessageEdit(oldMessage, newMessage)
        .catch((error) => logger.error('Error relaying message edit:', error));
    });

    this.discord.on('messageDelete', (message) => {
      this.messageSync.handleMessageDelete(message)
        .catch((error) => logger.error('Error relaying message deletion:', error));
    });

    this.discord.on('messageDeleteBulk', (messages) => {
      this.messageSync.handleBulkDelete(messages)
        .catch((error) => logger.error('Error relaying bulk deletion:', error));
    });
  }

  /**
   * One-time work after Discord is ready. Each step is isolated so that, e.g., a slash
   * command registration failure does not skip PM thread reconstruction.
   */
  private async onDiscordReady(): Promise<void> {
    logger.info('Connected to Discord');
    this.recoveryManager.recordSuccess('discord');

    const steps: Array<[string, () => Promise<unknown>]> = [
      ['register slash commands', async () => registerSlashCommands(this)],
      ['save uptime metric', async () => this.persistence?.saveMetric('uptime_start', Date.now().toString())],
      ['initialise status notification channels', async () => {
        for (const guild of this.discord.guilds.cache.values()) {
          await this.statusNotifications.initializeChannels(guild);
        }
      }],
      // Rebuild PM thread mappings from Discord (works on a new machine without the DB)
      ['reconstruct PM threads', async () => this.reconstructPMThreadsFromDiscord()],
    ];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (error) {
        logger.error(`Discord ready: failed to ${name}:`, error);
      }
    }
  }

  private attachIRCListeners() {
    // One transport loss produces several events (netError then abort); only the first one
    // per connection is acted on. Re-armed when the server accepts our registration.
    let disconnectHandled = false;

    this.ircClient.on('registered', (message) => {
      logger.info('✅ Connected and registered to IRC');
      logger.debug('Registered event: ', message);
      disconnectHandled = false;

      // Update connection state
      this.ircConnected = true;
      this.ircRegistered = true;
      this.lastIRCActivity = Date.now();

      // Record successful connection
      this.recoveryManager.recordSuccess('irc');
      this.metrics.recordIRCConnected();

      // Send IRC connected notification to Discord
      this.sendIRCConnectionNotification('connected');

      for (const element of this.autoSendCommands) {
        this.ircClient.send(...element);
      }
    });

    // NickServ GHOST recovery. Each listener set belongs to one IRC connection, so the
    // "already tried" flag is reset here and nowhere else: a GHOST that fails (wrong
    // password, nick owned by someone else) must not be retried on every 433, which used to
    // resend the password to NickServ every few seconds.
    this.ghostAttempted = false;

    this.ircClient.on('raw', (message: { rawCommand: string; args: string[]; nick?: string }) => {
      // Guard against client being destroyed during reconnection
      if (!this.ircClient) return;
      // Any server traffic (incl. PINGs) proves the link is alive, even in quiet channels
      this.lastIRCActivity = Date.now();
      if (this.ircRegistered) this.reportAlive('irc');

      // 433 ERR_NICKNAMEINUSE for our configured nick
      const ircPassword = this.ircPassword;
      if (
        message.rawCommand === '433' &&
        this.nickServGhost &&
        ircPassword &&
        !this.ghostAttempted &&
        message.args[1] === this.nickname
      ) {
        this.ghostAttempted = true;
        logger.info(`🔄 Nick "${this.nickname}" is in use, sending NickServ GHOST (once for this connection)`);
        this.ircClient.say('NickServ', `GHOST ${this.nickname} ${ircPassword}`);
        // The nick is reclaimed when NickServ confirms (notice handler below); irc-upd's
        // autoRenick also retries it periodically.
      }
    });

    // After reclaiming our nick following a GHOST, identify if SASL did not already
    this.ircClient.on('nick', (oldNick: string, newNick: string) => {
      if (!this.ircClient || newNick !== this.ircClient.nick) return;
      if (this.ghostAttempted && newNick === this.nickname && !this.ircConnectionOverrides.sasl) {
        const pw = this.ircPassword;
        if (pw) {
          logger.info(`✅ Reclaimed nick "${newNick}" (was "${oldNick}"), identifying with NickServ`);
          this.ircClient.say('NickServ', `IDENTIFY ${pw}`);
        }
      }
    });

    // Handle NickServ notices for GHOST feedback
    this.ircClient.on('notice', (author, to, text) => {
      // Guard against client being destroyed during reconnection
      if (!this.ircClient) return;

      this.lastIRCActivity = Date.now();
      this.metrics.updateIRCActivity();

      if (author?.toLowerCase() === 'nickserv') {
        const lowerText = text.toLowerCase();
        if (this.ghostAttempted && lowerText.includes('ghost') && (lowerText.includes('killed') || lowerText.includes('disconnected') || lowerText.includes('has been ghosted'))) {
          logger.info(`✅ NickServ GHOST successful: ${text}`);
          if (this.ircClient.nick !== this.nickname) {
            this.ircClient.send('NICK', this.nickname);
          }
        } else if (lowerText.includes('you are now identified')) {
          logger.info('✅ NickServ identification successful');
        }
      }

      // Forward notice to Discord (existing behavior)
      this.sendToDiscord(author, to, `*${text}*`).catch((error) => {
        logger.error('Error sending IRC notice to Discord:', error);
      });
    });

    const handleIRCDisconnect = (reason: string, error?: Error) => {
      // Only handle the first disconnect event to prevent duplicate reconnections, and
      // never treat a deliberate shutdown as a failure
      if (disconnectHandled || this.ircReconnecting || this.shuttingDown) {
        logger.debug(`Ignoring duplicate IRC disconnect event: ${reason}`);
        return;
      }
      disconnectHandled = true;

      logger.warn(`❌ IRC disconnected: ${reason}`);

      // Update connection state
      this.ircConnected = false;
      this.ircRegistered = false;

      // Send IRC disconnected notification
      this.sendIRCConnectionNotification('disconnected', reason);

      this.metrics.recordIRCDisconnected();
      this.metrics.recordConnectionError();
      this.recoveryManager.recordFailure('irc', error || new Error(reason));
    };

    // irc-upd emits 'error' for IRC *protocol* error replies on a healthy connection
    // (401 no such nick, 404 cannot send to channel, 482 not channel operator, CAP NAK, ...)
    // and for exceptions thrown by our own 'raw' listeners. Neither means the socket is
    // gone, so they must not trigger a reconnect. Transport loss is reported separately via
    // 'netError' (socket error) and 'abort' (socket closed; retryCount is 0).
    this.ircClient.on('error', (error: unknown) => {
      logger.warn('IRC error reply (connection unaffected):', describeIrcError(error));
    });

    this.ircClient.on('abort', () => {
      handleIRCDisconnect('Connection aborted');
    });

    this.ircClient.on('close', () => {
      handleIRCDisconnect('Connection closed');
    });

    this.ircClient.on('netError', (error) => {
      handleIRCDisconnect(`Network error: ${error?.message || error || 'Unknown'}`, error);
    });

    // Handle IRC messages with proper async error handling
    this.ircClient.on('message', (author, channel, text) => {
      this.lastIRCActivity = Date.now(); // Track activity
      this.metrics.updateIRCActivity();
      this.sendToDiscord(author, channel, text).catch((error) => {
        logger.error('Error sending IRC message to Discord:', error);
      });
    });

    // Handle private messages from IRC users
    this.ircClient.on('pm', async (from, text) => {
      this.lastIRCActivity = Date.now(); // Track activity
      this.metrics.updateIRCActivity();
      await this.handleIrcPrivateMessage(from, text);
    });

    // Handle IRC nick changes with proper async error handling
    this.ircClient.on('nick', (oldNick, newNick, channels) => {
      (async () => {
      // Update PM thread mapping for nick changes (don't await to avoid blocking)
      this.updatePmThreadForNickChange(oldNick, newNick).catch((error) => {
        logger.error('Error updating PM thread for nick change:', error);
      });
      
      if (!this.ircStatusNotices) return;
      for (const channelName of channels) {
        const channel = channelName.toLowerCase();
        if (this.channelUsers[channel]) {
          if (this.channelUsers[channel].has(oldNick)) {
            this.channelUsers[channel].delete(oldNick);
            this.channelUsers[channel].add(newNick);
            await this.sendExactToDiscord(
              channel,
              `*${oldNick}* is now known as ${newNick}`,
            );
            // Save updated channel users to persistence (don't await to avoid blocking)
            this.saveChannelUsersToPersistence(channel).catch((error) => {
              logger.error('Failed to save channel users after nick change:', error);
            });
          }
        } else {
          logger.warn(
            `No channelUsers found for ${channel} when ${oldNick} changed.`,
          );
        }
      }
      })().catch((error) => {
        logger.error('Error handling IRC nick change:', error);
      });
    });

    // Handle IRC joins with proper async error handling
    this.ircClient.on('join', (channelName, nick) => {
      (async () => {
      logger.debug('Received join:', channelName, nick);
      
      const channel = channelName.toLowerCase();
      const isBotEvent = nick === this.ircClient.nick;
      
      // Update channel users tracking
      if (!isBotEvent) {
        // A join can arrive before NAMES has populated the channel
        (this.channelUsers[channel] ??= new Set()).add(nick);
        // Save updated channel users to persistence (don't await to avoid blocking)
        this.saveChannelUsersToPersistence(channel).catch((error) => {
          logger.error('Failed to save channel users after join:', error);
        });
      }
      
      // Send join notification via status notification manager
      const discordChannel = this.findDiscordChannel(channel);
      if (discordChannel && isTextChannel(discordChannel as AnyChannel)) {
        const sent = await this.statusNotifications.sendJoinNotification(
          nick,
          channelName,
          discordChannel as TextChannel,
          isBotEvent
        );
        
        // Fallback to legacy system if status notifications are disabled
        if (!sent && this.ircStatusNotices) {
          if (!isBotEvent || this.announceSelfJoin) {
            await this.sendExactToDiscord(
              channel,
              `*${nick}* has joined the channel`,
            );
          }
        }
      }
      })().catch((error) => {
        logger.error('Error handling IRC join:', error);
      });
    });

    // Handle IRC parts with proper async error handling
    this.ircClient.on('part', (channelName, nick, reason) => {
      (async () => {
      logger.debug('Received part:', channelName, nick, reason);
      
      const channel = channelName.toLowerCase();
      const isBotEvent = nick === this.ircClient.nick;
      
      // Handle bot parting - remove channel user tracking
      if (isBotEvent) {
        logger.debug('Deleting channelUsers as bot parted:', channel);
        delete this.channelUsers[channel];
        return;
      }
      
      // Update channel users tracking
      if (this.channelUsers[channel]) {
        this.channelUsers[channel].delete(nick);
        // Save updated channel users to persistence (don't await to avoid blocking)
        this.saveChannelUsersToPersistence(channel).catch((error) => {
          logger.error('Failed to save channel users after part:', error);
        });
      } else {
        logger.warn(
          `No channelUsers found for ${channel} when ${nick} parted.`,
        );
      }
      
      // Send leave notification via status notification manager
      const discordChannel = this.findDiscordChannel(channel);
      if (discordChannel && isTextChannel(discordChannel as AnyChannel)) {
        const sent = await this.statusNotifications.sendLeaveNotification(
          nick,
          channelName,
          reason || '',
          discordChannel as TextChannel,
          isBotEvent
        );
        
        // Fallback to legacy system if status notifications are disabled
        if (!sent && this.ircStatusNotices) {
          await this.sendExactToDiscord(
            channel,
            `*${nick}* has left the channel (${reason})`,
          );
        }
      }
      })().catch((error) => {
        logger.error('Error handling IRC part:', error);
      });
    });

    // Handle IRC quits with proper async error handling
    this.ircClient.on('quit', (nick, reason, channels) => {
      (async () => {
      logger.debug('Received quit:', nick, channels);
      
      const isBotEvent = nick === this.ircClient.nick;
      if (isBotEvent) return; // Ignore bot's own quit events
      
      const processedChannels = new Set<string>();
      
      for (const channelName of channels) {
        const channel = channelName.toLowerCase();
        
        // Update channel users tracking
        if (!this.channelUsers[channel]) {
          logger.warn(
            `No channelUsers found for ${channel} when ${nick} quit, ignoring.`,
          );
          continue;
        }
        if (!this.channelUsers[channel].delete(nick)) continue;
        
        // Send quit notification via status notification manager (only once per user)
        const discordChannel = this.findDiscordChannel(channel);
        if (discordChannel && isTextChannel(discordChannel as AnyChannel) && !processedChannels.has(channel)) {
          processedChannels.add(channel);
          
          const sent = await this.statusNotifications.sendQuitNotification(
            nick,
            reason || '',
            discordChannel as TextChannel,
            isBotEvent
          );
          
          // Fallback to legacy system if status notifications are disabled
          if (!sent && this.ircStatusNotices) {
            await this.sendExactToDiscord(
              channel,
              `*${nick}* has quit (${reason})`,
            );
          }
        }
      }
      })().catch((error) => {
        logger.error('Error handling IRC quit:', error);
      });
    });

    this.ircClient.on('names', (channelName, nicks) => {
      logger.debug('Received names:', channelName, nicks);
      // Always track membership: quit/nick handling and status notifications rely on it,
      // not only the legacy ircStatusNotices output.
      const channel = channelName.toLowerCase();
      this.channelUsers[channel] = new Set(Object.keys(nicks));
      // Save initial channel users to persistence (don't await to avoid blocking)
      this.saveChannelUsersToPersistence(channel).catch((error) => {
        logger.error('Failed to save initial channel users:', error);
      });
    });

    // Handle IRC actions with proper async error handling
    this.ircClient.on('action', (author, to, text) => {
      this.sendToDiscord(author, to, `_${text}_`).catch((error) => {
        logger.error('Error sending IRC action to Discord:', error);
      });
    });

    this.ircClient.on('invite', (channel, from) => {
      logger.debug('Received invite:', channel, from);
      if (!this.invertedMapping[channel]) {
        logger.debug('Channel not found in config, not joining:', channel);
      } else {
        this.ircClient.join(channel);
        logger.debug('Joining channel:', channel);
      }
    });

    // Rejoin bridged channels we get kicked from (after a pause, to avoid kick/rejoin loops
    // hammering the channel)
    this.ircClient.on('kick', (channelName: string, nick: string, by: string, reason: string) => {
      if (!this.ircClient || nick !== this.ircClient.nick) return;
      const channel = channelName.toLowerCase();
      if (!this.invertedMapping[channel]) return;
      logger.warn(`Kicked from ${channelName} by ${by} (${reason}); rejoining in ${KICK_REJOIN_DELAY_MS / 1000}s`);
      const client = this.ircClient;
      setTimeout(() => {
        // Only rejoin on the same connection; a reconnect joins mapped channels anyway
        if (this.ircClient === client && !this.shuttingDown) {
          client.join(this.channelJoinTarget(channel));
        }
      }, KICK_REJOIN_DELAY_MS).unref?.();
    });
  }

  /**
   * The JOIN argument for a mapped IRC channel: "#chan key" when the mapping value carried a
   * channel key (e.g. "#irc channelKey"), else just "#chan".
   */
  private channelJoinTarget(ircChannel: string): string {
    return this.channels.find((entry: string) => entry.split(' ')[0].toLowerCase() === ircChannel) ?? ircChannel;
  }

  static getDiscordNicknameOnServer(user, guild) {
    if (guild) {
      const userDetails = guild.members.cache.get(user.id);
      if (userDetails) {
        return userDetails.nickname || user.username;
      }
    }
    return user.username;
  }

  parseText(message: discord.Message): string {
    const usedFields = ['title', 'description', 'fields', 'image', 'footer'];
    let embed = '';
    if (message.embeds?.length) {
      for (const key of usedFields) {
        if (!message.embeds[0][key]) {
          continue;
        }
        if (key === 'fields') {
          for (const field of message.embeds[0][key]) {
            let { value } = field;
            const discId = value.match(/<@[0-9]+>/g);
            if (discId) {
              for (const id of discId) {
                const dId = id.substring(2, id.length - 1);
                const user = this.discord.users.cache.get(dId);
                const name = user ? user.username : 'unknown-user';
                value = value.replace(id, name);
              }
            }
            embed += `\u0002${field.name}\u0002\n${value}\n`;
          }
        } else if (key === 'image') {
          embed += `${message.embeds[0][key].url}\n`;
        } else if (key === 'footer') {
          embed += message.embeds[0][key].text;
        } else if (key === 'title') {
          embed += `\u0002${message.embeds[0][key]}\u0002\n`;
        } else {
          embed += `${message.embeds[0][key]}\n`;
        }
      }
    }
    let text = message.mentions.users.reduce((content, mention) => {
      const displayName = Bot.getDiscordNicknameOnServer(
        mention,
        message.guild,
      );
      const userMentionRegex = RegExp(`<@(&|!)?${mention.id}>`, 'g');
      return content.replace(userMentionRegex, `@${displayName}`);
    }, message.content);

    text = `${text}\n${embed}`;
    text = text.trim();

    return text
      .replace(/<#(\d+)>/g, (match, channelId) => {
        const channel = this.discord.channels.cache.get(channelId);
        if (channel && 'name' in channel) return `#${channel.name}`;
        return '#deleted-channel';
      })
      .replace(/<@&(\d+)>/g, (match, roleId) => {
        const role = message.guild?.roles.cache.get(roleId);
        if (role) return `@${role.name}`;
        return '@deleted-role';
      })
      .replace(/<a?(:\w+:)\d+>/g, (match, emoteName) => emoteName);
  }

  isCommandMessage(message: string) {
    return this.commandCharacters.some((prefix) => message.startsWith(prefix));
  }

  ignoredIrcUser(user) {
    return this.ignoreUsers.irc.some(
      (i) => i.toLowerCase() === user.toLowerCase(),
    );
  }

  ignoredDiscordUser(discordUser: discord.User) {
    const ignoredName = this.ignoreUsers.discord.some(
      (i) => i.toLowerCase() === discordUser.username.toLowerCase(),
    );
    const ignoredId = this.ignoreUsers.discordIds.some(
      (i) => i === discordUser.id,
    );
    return ignoredName || ignoredId;
  }

  static substitutePattern(message: string, patternMapping) {
    return message.replace(
      patternMatch,
      (match, varName) => patternMapping[varName] || match,
    );
  }

  /** Log a rejected message and count it in the metrics by what kind of rejection it was. */
  private recordRateLimitRejection(who: string, rejection: RateLimitRejection): void {
    // Penalty starts are warnings; rejections during a penalty are routine (debug)
    if (rejection.notify) {
      logger.warn(`Message from ${who} blocked by rate limiter: ${rejection.message}`);
    } else {
      logger.debug(`Message from ${who} rejected during rate-limit penalty: ${rejection.message}`);
    }
    this.metrics.recordMessageBlocked();
    if (rejection.kind === 'warning') this.metrics.recordUserWarned();
    if (rejection.kind === 'blocked' || rejection.kind === 'spam') this.metrics.recordUserBlocked();
    if (rejection.kind === 'spam') this.metrics.recordSpamDetected();
  }

  async sendToIRC(message: discord.Message) {
    const { author } = message;
    // Ignore messages sent by the bot itself:
    if (
      author.id === this.discord.user?.id ||
      Object.keys(this.webhooks).some(
        (channel) => this.webhooks[channel].id === author.id,
      )
    )
      return;

    // Do not send to IRC if this user is on the ignore list.
    if (this.ignoredDiscordUser(author)) {
      return;
    }

    // Only bridged channels are handled at all. Resolve the mapping before anything else so
    // unmapped channels never get "IRC down" replies or count toward a user's rate limit.
    if (!isTextChannel(message.channel)) return;
    const channelName = `#${message.channel.name}`;
    const ircChannel =
      this.channelMapping[message.channel.id] ||
      this.channelMapping[channelName];
    if (!ircChannel) return;

    // Tell the author when IRC is down instead of silently dropping the message. Rate
    // limiting is skipped in that case: nothing is sent, so nothing should count.
    if (!this.isIRCConnected()) {
      logger.warn(`Message from ${author.username} dropped - IRC not connected`);
      try {
        await message.reply('⚠️ **Message not sent** - IRC connection is down. Your message was not delivered to IRC. Please wait for reconnection.');
      } catch (error) {
        logger.debug(`Could not reply to ${author.username} about dropped message:`, error);
      }
      return;
    }

    const messageContent = this.parseText(message);

    const rejection = this.rateLimiter.check(author.id, author.username, messageContent);
    if (rejection) {
      this.recordRateLimitRejection(`${author.username} (${author.id})`, rejection);

      // Tell the user once, when the penalty starts (not for every message during it)
      if (rejection.notify) {
        try {
          const warningMessage = `⚠️ **Rate Limit Warning**\n\n${rejection.message}\n\nPlease slow down your message sending rate.`;
          await author.send(warningMessage);
        } catch (error) {
          logger.debug(`Could not send rate limit warning DM to ${author.username}:`, error);
        }
      }

      return;
    }

    logger.debug(
      'Channel Mapping',
      channelName,
      this.channelMapping[channelName],
    );
    if (ircChannel) {
      const fromGuild = message.guild;
      const nickname = Bot.getDiscordNicknameOnServer(author, fromGuild);
      let text = messageContent; // Already parsed for rate limiting
      let displayUsername = nickname;

      if (this.parallelPingFix) {
        // Prevent users of both IRC and Discord from
        // being mentioned in IRC when they talk in Discord.
        displayUsername = `${displayUsername.slice(
          0,
          1,
        )}\u200B${displayUsername.slice(1)}`;
      }

      if (this.ircNickColor) {
        const colorIndex =
          (nickname.charCodeAt(0) + nickname.length) %
          this.ircNickColors.length;
        displayUsername = irc.colors.wrap(
          this.ircNickColors[colorIndex],
          displayUsername,
        );
      }

      const patternMap = {
        author: nickname,
        nickname,
        displayUsername,
        text,
        discordChannel: channelName,
        ircChannel,
        side: undefined as unknown,
        attachmentURL: undefined as unknown,
      };

      if (this.isCommandMessage(text)) {
        patternMap.side = 'Discord';
        logger.debug('Sending command message to IRC', ircChannel, text);
        // if (prelude) this.ircClient.say(ircChannel, prelude);
        if (this.formatCommandPrelude) {
          const prelude = Bot.substitutePattern(
            this.formatCommandPrelude,
            patternMap,
          );
          this.ircClient.say(ircChannel, prelude);
        }
        this.ircClient.say(ircChannel, text);
        
        // Record metrics
        this.metrics.recordDiscordToIRC(author.id, ircChannel);
        this.metrics.recordCommand();

        // Mark Discord as active (message sent to IRC)
        this.recoveryManager.recordSuccess('discord');

        // Record for edit/delete relay (raw parsed text, compared against later edits)
        this.messageSync.recordMessage(message.id, ircChannel, text, nickname);
      } else {
        if (text !== '') {
          // Convert formatting

          text = text.replace(/\r\n?/g, '\n');
          const sentences = text.split('\n');

          for (const orig of sentences) {
            let sentence = formatFromDiscordToIRC(orig);
            if (sentence) {
              patternMap.text = sentence;
              sentence = Bot.substitutePattern(this.formatIRCText, patternMap);
              logger.debug('Sending message to IRC', ircChannel, sentence);
              this.ircClient.say(ircChannel, sentence);
            }
          }

          // Record the whole message once, as parsed text: edits are compared against it
          // (recording formatted per-line output made every link-embed update look like an
          // edit, and kept only the last line of multi-line messages).
          this.messageSync.recordMessage(message.id, ircChannel, text, nickname);
          
          // Record metrics for the whole message (not per sentence)
          if (sentences.some(s => formatFromDiscordToIRC(s))) {
            this.metrics.recordDiscordToIRC(author.id, ircChannel);

            // Mark Discord as active (message sent to IRC)
            this.recoveryManager.recordSuccess('discord');
          }
        }

        if (message.attachments && message.attachments.size) {
          // attachments are a discord.Collection, not a JS object
          for (const [, attachment] of message.attachments) {
            // Try to upload to S3 first, fall back to Discord URL
            let attachmentURL = attachment.url;
            
            if (this.s3Uploader) {
              try {
                const s3Url = await this.uploadAttachmentToS3(attachment, author.id);
                if (s3Url) {
                  attachmentURL = s3Url;
                  logger.debug('Using S3 URL for attachment:', attachment.name);
                } else {
                  logger.debug('S3 upload failed, using Discord URL for attachment:', attachment.name);
                }
              } catch (error) {
                logger.warn('S3 upload error, using Discord URL:', error);
              }
            }
            
            patternMap.attachmentURL = attachmentURL;
            const urlMessage = Bot.substitutePattern(
              this.formatURLAttachment,
              patternMap,
            );

            logger.debug(
              'Sending attachment URL to IRC',
              ircChannel,
              urlMessage,
            );
            this.ircClient.say(ircChannel, urlMessage);
            
            // Record attachment metrics
            this.metrics.recordAttachment();

            // Attachment-only messages are tracked so a deletion can still be relayed
            if (text === '') {
              this.messageSync.recordMessage(message.id, ircChannel, `[attachment] ${attachmentURL}`, nickname);
            }
          }
        }
      }
    }
  }

  findDiscordChannel(ircChannel: string) {
    const discordChannelName = this.invertedMapping[ircChannel.toLowerCase()];
    if (discordChannelName) {
      // #channel -> channel before retrieving and select only text channels:
      let discordChannel: BaseGuildTextChannel | undefined;

      if (this.discord.channels.cache.has(discordChannelName)) {
        discordChannel = this.discord.channels.cache.get(discordChannelName) as
          | BaseGuildTextChannel
          | undefined;
      } else if (discordChannelName.startsWith('#')) {
        discordChannel = this.discord.channels.cache
          // unclear if this UNKNOWN is a test bug or happens in the real world
          .filter(
            (c: AnyChannel) =>
              (c as BaseGuildTextChannel).type === ('text' as unknown as BaseGuildTextChannel['type']) ||
              (c as BaseGuildTextChannel).type === ('UNKNOWN' as unknown as BaseGuildTextChannel['type']) ||
              c.type === 'GUILD_TEXT',
          )
          .find(
            (c) =>
              (c as BaseGuildTextChannel).name === discordChannelName.slice(1),
          ) as BaseGuildTextChannel | undefined;
      }

      if (!discordChannel) {
        logger.info(
          "Tried to send a message to a channel the bot isn't in: ",
          discordChannelName,
        );
        return null;
      }
      return discordChannel;
    }
    return null;
  }

  findWebhook(ircChannel: string) {
    const discordChannelName = this.invertedMapping[ircChannel.toLowerCase()];
    return discordChannelName && this.webhooks[discordChannelName];
  }

  getDiscordAvatar(nick: string, channel: string) {
    const discordChannel = this.findDiscordChannel(channel);
    if (!discordChannel) return null;
    const guildMembers = discordChannel.guild.members.cache;
    const findByNicknameOrUsername = (caseSensitive) => (member) => {
      if (caseSensitive) {
        return member.user.username === nick || member.nickname === nick;
      }
      const nickLowerCase = nick.toLowerCase();
      return (
        member.user.username.toLowerCase() === nickLowerCase ||
        (member.nickname && member.nickname.toLowerCase() === nickLowerCase)
      );
    };

    // Try to find exact matching case
    let users = guildMembers.filter(findByNicknameOrUsername(true));

    // Now let's search case insensitive.
    if (users.size === 0) {
      users = guildMembers.filter(findByNicknameOrUsername(false));
    }

    // No matching user or more than one => default avatar
    if (users && users.size === 1) {
      const url = users.first()?.user.avatarURL({ size: 128, format: 'png' });
      if (url) return url;
    }

    // If there isn't a URL format, don't send an avatar at all
    if (this.formatWebhookAvatarURL) {
      return Bot.substitutePattern(this.formatWebhookAvatarURL, {
        nickname: nick,
      });
    }
    return null;
  }

  // compare two strings case-insensitively
  // for discord mention matching
  static caseComp(str1, str2) {
    return str1.toUpperCase() === str2.toUpperCase();
  }

  // check if the first string starts with the second case-insensitively
  // for discord mention matching
  static caseStartsWith(str1, str2) {
    return str1.toUpperCase().startsWith(str2.toUpperCase());
  }

  async sendToDiscord(author, channel, text) {
    const discordChannel = this.findDiscordChannel(channel);
    if (!discordChannel) return;

    // Do not send to Discord if this user is on the ignore list.
    if (this.ignoredIrcUser(author)) {
      return;
    }

    // Check rate limiting for IRC users
    // IRC nicks get a prefix so they cannot collide with Discord user ids
    const rejection = this.rateLimiter.check(`irc:${author}`, author, text);
    if (rejection) {
      this.recordRateLimitRejection(`IRC user ${author}`, rejection);

      // One PM when the penalty starts. Answering every rejected line would make the bot
      // flood a flooding IRC user back (and risk the bot's own flood limits).
      if (rejection.notify) {
        try {
          this.ircClient.say(author, `⚠️ Rate Limit Warning: ${rejection.message}. Please slow down your message sending rate.`);
        } catch (error) {
          logger.debug(`Could not send rate limit warning PM to ${author}:`, error);
        }
      }

      return; // Block the message
    }

    // Convert text formatting (bold, italics, underscore)
    const withFormat = formatFromIRCToDiscord(text);

    const patternMap = {
      author,
      nickname: author,
      displayUsername: author,
      text: withFormat,
      discordChannel: `#${discordChannel.name}`,
      ircChannel: channel,
      side: undefined as unknown,
      withMentions: undefined as unknown,
      withFilteredMentions: undefined as unknown,
    };

    if (this.isCommandMessage(text)) {
      patternMap.side = 'IRC';
      logger.debug(
        'Sending command message to Discord',
        `#${discordChannel.name}`,
        text,
      );
      if (this.formatCommandPrelude) {
        const prelude = Bot.substitutePattern(
          this.formatCommandPrelude,
          patternMap,
        );
        await discordChannel.send(prelude);
      }
      await discordChannel.send(text);
      
      // Record metrics for command
      this.metrics.recordIRCToDiscord(author, channel);
      this.metrics.recordCommand();

      // Mark IRC as active (message received)
      this.recoveryManager.recordSuccess('irc');

      return;
    }

    const { guild } = discordChannel;
    
    // Process @username#discriminator mentions and emoji/channel references first
    const processedText = withFormat
      // @ts-expect-error TS doesn't seem to see the valid overload of replace here?
      .replace(/@([^\s#]+)#(\d+)/g, (match, username, discriminator) => {
        // @username#1234 => mention
        // skips usernames including spaces for ease (they cannot include hashes)
        // checks case insensitively as Discord does
        const user = guild.members.cache.find(
          (x) =>
            Bot.caseComp(x.user.username, username) &&
            x.user.discriminator === discriminator,
        );
        if (user) return user;

        return match;
      })
      // @ts-expect-error TS doesn't seem to see the valid overload of replace here?
      .replace(/:(\w+):/g, (match, ident) => {
        // :emoji: => mention, case sensitively
        const emoji = guild.emojis.cache.find(
          // @ts-expect-error TS doesn't seem to see the valid overload of replace here?
          (x) => x.name === ident && x.requiresColons,
        );
        if (emoji) return emoji;

        return match;
      })
      // @ts-expect-error TS doesn't seem to see the valid overload of replace here?
      .replace(/#([^\s#@'!?,.]+)/g, (match, channelName) => {
        // channel names can't contain spaces, #, @, ', !, ?, , or .
        // (based on brief testing. they also can't contain some other symbols,
        // but these seem likely to be common around channel references)

        // discord matches channel names case insensitively
        const chan = guild.channels.cache.find((x) =>
          Bot.caseComp(x.name, channelName),
        );
        return chan || match;
      });

    // Apply advanced mention detection for regular usernames
    const mentionResult = this.mentionDetector.detectMentions(
      processedText,
      guild,
      author,
      Array.from(guild.members.cache.values())
    );
    
    const withMentions = mentionResult.textWithMentions;

    // Webhooks first
    const webhook = this.findWebhook(channel);
    if (webhook) {
      logger.debug(
        'Sending message to Discord via webhook',
        withMentions,
        channel,
        '->',
        `#${discordChannel.name}`,
      );
      const permissions = discordChannel.permissionsFor(this.discord.user!);
      let canPingEveryone = false;
      if (permissions) {
        canPingEveryone = permissions.has(
          discord.Permissions.FLAGS.MENTION_EVERYONE,
        );
      }
      const avatarURL = this.getDiscordAvatar(author, channel);
      const username = author
        .substring(0, USERNAME_MAX_LENGTH)
        .padEnd(USERNAME_MIN_LENGTH, '_');
      webhook.client
        .send({
          content: withMentions,
          username,
          avatarURL,
          allowedMentions: {
            parse: canPingEveryone ? ['users', 'roles', 'everyone'] : ['users', 'roles'],
          },
        })
        .catch((error) => {
          logger.error(error);
          this.metrics.recordWebhookError();
        });
      
      // Record metrics for webhook message
      this.metrics.recordIRCToDiscord(author, channel);

      // Mark IRC as active (message received)
      this.recoveryManager.recordSuccess('irc');

      return;
    }

    patternMap.withMentions = withMentions;
    patternMap.withFilteredMentions = withMentions.replace(
      /@(here|everyone)/gi,
      (match, part) => `ම${part}`,
    );

    // Add bold formatting:
    // Use custom formatting from config / default formatting with bold author
    const withAuthor = Bot.substitutePattern(this.formatDiscord, patternMap);
    logger.debug(
      'Sending message to Discord',
      withAuthor,
      channel,
      '->',
      `#${discordChannel.name}`,
    );
    await discordChannel.send(withAuthor);

    // Record metrics for regular message
    this.metrics.recordIRCToDiscord(author, channel);

    // Mark IRC as active (message received)
    this.recoveryManager.recordSuccess('irc');
  }

  /* Sends a message to Discord exactly as it appears */
  async sendExactToDiscord(channel: string, text: string): Promise<void> {
    const discordChannel = this.findDiscordChannel(channel);
    if (!discordChannel) return;

    logger.debug(
      'Sending special message to Discord',
      text,
      channel,
      '->',
      `#${discordChannel.name}`,
    );
    // Notices embed IRC-controlled text (quit/part reasons, nicks): never let them ping.
    await discordChannel.send({ content: text, allowedMentions: NO_MENTIONS });
  }

  // IRC Command execution
  
  /**
   * Execute raw IRC command
   */
  executeIRCCommand(command: string, ...args: string[]): void {
    logger.info(`Executing IRC command: ${command} ${args.join(' ')}`);
    this.ircClient.send(command, ...args);
  }

  /**
   * Send raw IRC message (DANGEROUS: for internal use or trusted input only)
   */
  sendRawIRC(rawMessage: string): void {
    // CRITICAL: Add sanitization to prevent command injection
    const sanitizedMessage = rawMessage.replace(/[\r\n]/g, '');
    if (sanitizedMessage !== rawMessage) {
      logger.warn(`Attempted to send raw IRC message with newlines, stripping them: ${rawMessage}`);
    }
    if (!sanitizedMessage) {
      logger.warn('Attempted to send an empty raw IRC message.');
      return;
    }
    logger.info(`Sending raw IRC message: ${sanitizedMessage}`);
    this.ircClient.conn?.write(`${sanitizedMessage}\r\n`);
  }

  /**
   * Join an IRC channel
   */
  joinIRCChannel(channel: string, key?: string): void {
    logger.info(`Joining IRC channel: ${channel}${key ? ' (with key)' : ''}`);
    if (key) {
      this.ircClient.join(channel, key);
    } else {
      this.ircClient.join(channel);
    }
  }

  /**
   * Part from an IRC channel
   */
  partIRCChannel(channel: string, message?: string): void {
    logger.info(`Parting IRC channel: ${channel}${message ? ` with message: ${message}` : ''}`);
    if (message) {
      this.ircClient.part(channel, message);
    } else {
      this.ircClient.part(channel);
    }
  }

  /**
   * Check if IRC client is currently connected and registered
   * This provides a reliable way for slash commands to check IRC availability
   * Checks both flags AND actual socket state for reliability
   */
  isIRCConnected(): boolean {
    // Check flags first (fast path)
    if (!this.ircConnected || !this.ircRegistered) {
      return false;
    }

    // Also check actual socket state - connection may have died silently
    if (!this.ircClient) {
      return false;
    }

    // Check socket readyState if available
    const socketState = this.ircClient.conn?.readyState ?? this.ircClient.readyState;
    if (socketState && socketState !== 'open') {
      // Update our flags to reflect reality
      this.ircConnected = false;
      this.ircRegistered = false;
      logger.warn(`IRC socket state is "${socketState}", marking as disconnected`);
      return false;
    }

    return true;
  }

  /**
   * Get IRC connection health information
   * Returns time since last activity and connection state
   */
  getIRCConnectionHealth(): { connected: boolean; registered: boolean; lastActivity: number; timeSinceActivity: number } {
    return {
      connected: this.ircConnected,
      registered: this.ircRegistered,
      lastActivity: this.lastIRCActivity,
      timeSinceActivity: Date.now() - this.lastIRCActivity
    };
  }

  /**
   * Get IRC stats for monitoring and testing
   * Alias for getIRCConnectionHealth() for test compatibility
   */
  getIRCStats(): { connected: boolean; registered: boolean; lastActivity: number; timeSinceActivity: number } {
    return this.getIRCConnectionHealth();
  }

  /**
   * Start periodic IRC health monitoring
   * Logs warnings if connection is stale (no activity for > 5 minutes)
   */
  private startIRCHealthMonitoring(): void {
    // Idempotent: never stack a second supervisor on top of a running one
    this.stopIRCHealthMonitoring();

    // Check IRC connection health every 60 seconds
    this.ircHealthCheckInterval = setInterval(() => {
      void (async () => {
      const health = this.getIRCConnectionHealth();
      const staleThreshold = 5 * 60 * 1000; // 5 minutes

      if (health.connected && health.timeSinceActivity > staleThreshold) {
        logger.warn(`⚠️  IRC connection may be stale - no activity for ${Math.round(health.timeSinceActivity / 1000)}s`);
      }

      // AUTO-RECONNECT: If IRC is down and circuit breaker is available, attempt reconnection.
      // Skipped while the IRC client is still being set up for the first time.
      if (!health.connected && this.ircClient && !this.shuttingDown) {
        const isServiceAvailable = this.recoveryManager.isServiceAvailable('irc');

        if (isServiceAvailable && !this.ircReconnecting) {
          logger.info('🔄 IRC is down but circuit breaker is reset - attempting auto-reconnect');
          try {
            const success = await this.reconnectIRC();
            if (success) {
              logger.info('✅ Auto-reconnect successful');
            } else {
              logger.warn('⚠️  Auto-reconnect failed, will retry on next health check');
            }
          } catch (error) {
            logger.error('❌ Auto-reconnect error:', error);
          }
        } else if (!isServiceAvailable) {
          // Only log occasionally to avoid spam (circuit breaker timeout is 5 min)
          logger.debug('⚠️  IRC connection is down (circuit breaker active, will reset and retry)');
        }
      }
      })();
    }, 60000); // Every 60 seconds
  }

  /**
   * Stop IRC health monitoring
   */
  private stopIRCHealthMonitoring(): void {
    if (this.ircHealthCheckInterval) {
      clearInterval(this.ircHealthCheckInterval);
      this.ircHealthCheckInterval = undefined;
    }
  }

  /**
   * Send IRC connection status notification to all mapped Discord channels
   */
  private sendIRCConnectionNotification(
    status: 'connected' | 'disconnected' | 'reconnecting',
    reason?: string,
    attempt?: number,
    maxAttempts?: number
  ): void {
    // Get first Discord channel from channelMapping to use as fallback
    const channelMappingEntries = Object.entries(this.channelMapping);
    if (channelMappingEntries.length === 0) {
      logger.debug('No Discord channels mapped, skipping IRC connection notification');
      return;
    }

    // Send notification to the first mapped Discord channel that resolves.
    // findDiscordChannel takes an IRC channel name, so iterate the IRC side of the mapping.
    for (const ircChannel of Object.keys(this.invertedMapping as Record<string, string>)) {
      const discordChannel = this.findDiscordChannel(ircChannel);
      if (discordChannel && isTextChannel(discordChannel as AnyChannel)) {
        const textChannel = discordChannel as TextChannel;

        // Call appropriate notification method based on status
        if (status === 'connected') {
          this.statusNotifications.sendIRCConnectedNotification(textChannel)
            .catch(error => logger.error('Failed to send IRC connected notification:', error));
        } else if (status === 'disconnected') {
          this.statusNotifications.sendIRCDisconnectedNotification(reason || 'Unknown reason', textChannel)
            .catch(error => logger.error('Failed to send IRC disconnected notification:', error));
        } else if (status === 'reconnecting' && attempt && maxAttempts) {
          this.statusNotifications.sendIRCReconnectingNotification(attempt, maxAttempts, textChannel)
            .catch(error => logger.error('Failed to send IRC reconnecting notification:', error));
        }

        // Only send to first channel to avoid spam
        break;
      }
    }
  }

  /**
   * IDs of the guilds this bridge serves: those containing a mapped Discord channel or the
   * PM channel. Management slash commands are registered and honoured only there, so an
   * admin of some other server the bot gets invited to cannot control the IRC connection.
   */
  async getBridgedGuildIds(): Promise<Set<string>> {
    const guildIds = new Set<string>();
    for (const ircChannel of Object.keys(this.invertedMapping as Record<string, string>)) {
      const discordChannel = this.findDiscordChannel(ircChannel);
      if (discordChannel?.guildId) guildIds.add(discordChannel.guildId);
    }
    const pmChannel = await this.findPmChannel();
    if (pmChannel?.guildId) guildIds.add(pmChannel.guildId);
    return guildIds;
  }

  // Private Message functionality

  /**
   * Resolve the IRC nick a Discord thread bridges to, or null if the thread is not a
   * legitimate PM bridge thread. Requirements:
   *  - private messages are configured and the thread's parent is the PM channel;
   *  - the bot created the thread (inbound IRC PM or the admin /pm command);
   *  - the name is `<pmThreadPrefix><nick>` with a syntactically valid IRC nick, so a
   *    channel ("#chan") or multi-target ("a,b") can never be addressed.
   */
  async resolvePmThreadTarget(thread: ThreadChannel): Promise<string | null> {
    const pmChannel = await this.findPmChannel();
    if (!pmChannel || thread.parentId !== pmChannel.id) return null;
    return this.pmThreadNick(thread);
  }

  /**
   * The IRC nick encoded in a bot-owned PM thread's name, or null when the thread was not
   * created by the bot, lacks the PM prefix, or does not name a valid IRC nick. Used both
   * for outgoing routing and when rebuilding nick→thread mappings from Discord, so a
   * user-created "PM: someone" thread can neither send as the bot nor capture inbound PMs.
   * Callers are responsible for checking the thread's parent channel.
   */
  pmThreadNick(thread: Pick<ThreadChannel, 'name' | 'ownerId'>): string | null {
    if (!thread.name.startsWith(this.pmThreadPrefix)) return null;

    const botUserId = this.discord.user?.id;
    if (!botUserId || thread.ownerId !== botUserId) return null;

    const ircNick = thread.name.substring(this.pmThreadPrefix.length);
    return isValidIrcNick(ircNick) ? ircNick : null;
  }

  sanitizeNickname(nickname: string): string {
    // Remove/replace characters that could break Discord thread names
    return nickname.replace(/[<>@#&!]/g, '_').substring(0, 80);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async findPmChannel(): Promise<BaseGuildTextChannel | null> {
    if (!this.pmChannelId) return null;

    // Try to find by ID first
    if (this.discord.channels.cache.has(this.pmChannelId)) {
      const channel = this.discord.channels.cache.get(this.pmChannelId);
      if (channel && isTextChannel(channel)) {
        return channel;
      }
    }

    // Try to find by name (if pmChannelId starts with #)
    if (this.pmChannelId.startsWith('#')) {
      const channelName = this.pmChannelId.slice(1);
      const channel = this.discord.channels.cache
        .filter((c: AnyChannel) =>
          c.type === 'GUILD_TEXT' &&
          (c as BaseGuildTextChannel).name === channelName
        )
        .first() as BaseGuildTextChannel | undefined;

      if (channel) return channel;
    }

    return null;
  }

  /**
   * Reconstructs PM thread mappings from Discord on startup.
   * This allows the bot to recover thread mappings on a new machine without relying on local DB.
   * Fetches all threads from the PM channel and extracts IRC nicks from thread names.
   */
  async reconstructPMThreadsFromDiscord(): Promise<void> {
    const pmChannel = await this.findPmChannel();
    if (!pmChannel) {
      logger.debug('No PM channel configured, skipping thread reconstruction');
      return;
    }

    logger.info('🔄 Reconstructing PM thread mappings from Discord...');
    let reconstructedCount = 0;

    try {
      // Fetch active threads
      const activeThreads = await pmChannel.threads.fetchActive();
      for (const [, thread] of activeThreads.threads) {
        const ircNick = this.pmThreadNick(thread);
        if (ircNick) {
          const nickLower = ircNick.toLowerCase();

          // Only add if not already in cache (don't overwrite more recent data)
          if (!this.pmThreads.has(nickLower)) {
            this.pmThreads.set(nickLower, thread.id);
            // Also save to persistence for future use
            await this.persistence.savePMThread(ircNick, thread.id, pmChannel.id);
            reconstructedCount++;
            logger.debug(`Reconstructed PM thread for ${ircNick}: ${thread.id}`);
          }
        }
      }

      // Fetch archived threads (paginated, newest first). Bounded: a page can be empty while
      // the API still reports more (threads of other parents are filtered out), and then
      // `before` would never advance.
      let hasMore = true;
      let before: string | undefined;
      let pages = 0;

      while (hasMore && pages++ < MAX_ARCHIVED_THREAD_PAGES) {
        const archivedThreads = await pmChannel.threads.fetchArchived({
          limit: 100,
          before
        });

        for (const [, thread] of archivedThreads.threads) {
          const ircNick = this.pmThreadNick(thread);
          if (ircNick) {
            const nickLower = ircNick.toLowerCase();

            if (!this.pmThreads.has(nickLower)) {
              this.pmThreads.set(nickLower, thread.id);
              await this.persistence.savePMThread(ircNick, thread.id, pmChannel.id);
              reconstructedCount++;
              logger.debug(`Reconstructed archived PM thread for ${ircNick}: ${thread.id}`);
            }
          }
        }

        // Continue from the oldest thread on this page
        const oldest = archivedThreads.threads.last();
        hasMore = (archivedThreads.hasMore ?? false) && oldest !== undefined && oldest.id !== before;
        before = oldest?.id;
      }

      logger.info(`✅ PM thread reconstruction complete: ${reconstructedCount} threads recovered from Discord`);
    } catch (error) {
      logger.error('Failed to reconstruct PM threads from Discord:', error);
    }
  }

  /**
   * Returns all active PM threads with their IRC nicks and last activity.
   * Used by /irc dms command to list active conversations.
   */
  async getActivePMThreads(): Promise<Array<{ ircNick: string; threadId: string; lastActivity: Date; archived: boolean }>> {
    const pmChannel = await this.findPmChannel();
    if (!pmChannel) return [];

    const threads: Array<{ ircNick: string; threadId: string; lastActivity: Date; archived: boolean }> = [];

    try {
      // Fetch active threads
      const activeThreads = await pmChannel.threads.fetchActive();
      for (const [, thread] of activeThreads.threads) {
        const ircNick = this.pmThreadNick(thread);
        if (ircNick) {
          // Get last message timestamp or thread creation time
          const lastActivity = thread.lastMessage?.createdAt || thread.createdAt || new Date(0);
          threads.push({
            ircNick,
            threadId: thread.id,
            lastActivity,
            archived: false
          });
        }
      }

      // Fetch archived threads (first page only for performance)
      const archivedThreads = await pmChannel.threads.fetchArchived({ limit: 100 });
      for (const [, thread] of archivedThreads.threads) {
        const ircNick = this.pmThreadNick(thread);
        if (ircNick) {
          const lastActivity = thread.lastMessage?.createdAt || thread.createdAt || new Date(0);
          threads.push({
            ircNick,
            threadId: thread.id,
            lastActivity,
            archived: true
          });
        }
      }

      // Sort by last activity (most recent first)
      threads.sort((a, b) => b.lastActivity.getTime() - a.lastActivity.getTime());

      return threads;
    } catch (error) {
      logger.error('Failed to get active PM threads:', error);
      return [];
    }
  }

  /**
   * Find the PM thread for an IRC nick, creating it if needed. Calls for the same nick are
   * serialised: the first PM from a new contact often arrives as several lines at once, and
   * concurrent lookups would each create their own thread.
   */
  async findOrCreatePmThread(ircNick: string): Promise<ThreadChannel | null> {
    const key = ircNick.toLowerCase();
    const previous = this.pmThreadLocks.get(key) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined) // a failed predecessor must not block this lookup
      .then(async () => this.findOrCreatePmThreadUnlocked(ircNick));
    this.pmThreadLocks.set(key, current);
    try {
      return await current;
    } finally {
      // Drop the entry once nothing newer is queued behind this call
      if (this.pmThreadLocks.get(key) === current) this.pmThreadLocks.delete(key);
    }
  }

  private async findOrCreatePmThreadUnlocked(ircNick: string): Promise<ThreadChannel | null> {
    const sanitizedNick = this.sanitizeNickname(ircNick);
    const threadName = `${this.pmThreadPrefix}${sanitizedNick}`;

    // Check if we have a cached thread ID
    const cachedThreadId = this.pmThreads.get(ircNick.toLowerCase());
    if (cachedThreadId) {
      try {
        const cachedThread = await this.discord.channels.fetch(cachedThreadId);
        if (cachedThread && cachedThread.isThread()) {
          // Unarchive if archived
          if (cachedThread.archived) {
            try {
              await cachedThread.setArchived(false);
            } catch (error) {
              logger.warn('Failed to unarchive PM thread:', error);
            }
          }
          // Update activity timestamp in persistence
          await this.persistence.savePMThread(ircNick, cachedThread.id, cachedThread.parentId!);
          return cachedThread;
        }
      } catch (error) {
        // Only a definitive "Unknown Channel" means the thread is gone; a transient API or
        // network failure must not drop the mapping (that would spawn a duplicate thread).
        if (!isUnknownChannelError(error)) throw error;
        logger.debug(`Cached thread ${cachedThreadId} not found, will search in persistence`);
        this.pmThreads.delete(ircNick.toLowerCase());
      }
    }

    // Try to load from persistence
    const persistedThread = await this.persistence.getPMThread(ircNick);
    if (persistedThread) {
      try {
        const thread = await this.discord.channels.fetch(persistedThread.threadId);
        if (thread && thread.isThread()) {
          // Cache it
          this.pmThreads.set(ircNick.toLowerCase(), thread.id);
          // Unarchive if needed
          if (thread.archived) {
            try {
              await thread.setArchived(false);
            } catch (error) {
              logger.warn('Failed to unarchive persisted PM thread:', error);
            }
          }
          // Update activity timestamp
          await this.persistence.savePMThread(ircNick, thread.id, thread.parentId!);
          return thread;
        }
      } catch (error) {
        if (!isUnknownChannelError(error)) throw error;
        logger.debug(`Persisted thread ${persistedThread.threadId} not found, will try to create new one`);
        // Thread was deleted - clean up persistence
        await this.persistence.deletePMThread(ircNick);
      }
    }

    // No existing thread found - can only create if we have a PM channel configured
    const pmChannel = await this.findPmChannel();
    if (!pmChannel) {
      logger.debug(`No PM thread exists for ${ircNick} and PM channel not configured`);
      return null;
    }

    // Search for existing thread by name
    const existingThread = pmChannel.threads.cache.find(
      thread => thread.name === threadName
    );
    
    if (existingThread) {
      this.pmThreads.set(ircNick.toLowerCase(), existingThread.id);
      // Save to persistence
      await this.persistence.savePMThread(ircNick, existingThread.id, pmChannel.id);
      if (existingThread.archived) {
        try {
          await existingThread.setArchived(false);
        } catch (error) {
          logger.warn('Failed to unarchive existing PM thread:', error);
        }
      }
      return existingThread;
    }

    // Create new thread
    try {
      const newThread = await pmChannel.threads.create({
        name: threadName,
        autoArchiveDuration: this.pmAutoArchive,
        reason: `Private message conversation with IRC user ${ircNick}`
      });
      
      this.pmThreads.set(ircNick.toLowerCase(), newThread.id);
      // Save to persistence
      await this.persistence.savePMThread(ircNick, newThread.id, pmChannel.id);
      logger.debug(`Created new PM thread for ${ircNick}: ${newThread.id}`);
      
      // Record PM thread creation metrics
      this.metrics.recordPMThreadCreated();
      
      // Send initial message explaining the thread
      await newThread.send(
        `🔗 **Private message thread with IRC user \`${ircNick}\`**\n` +
        `Messages sent here will be forwarded to ${ircNick} on IRC.\n` +
        `Messages from ${ircNick} will appear in this thread.`
      );
      
      return newThread;
    } catch (error) {
      logger.error('Failed to create PM thread:', error);
      return null;
    }
  }

  async handleIrcPrivateMessage(from: string, text: string): Promise<void> {
    // Check if user is ignored
    if (this.ignoredIrcUser(from)) {
      logger.debug(`Ignoring PM from ignored IRC user: ${from}`);
      return;
    }

    logger.debug(`Received IRC PM from ${from}: ${text}`);

    try {
      const thread = await this.findOrCreatePmThread(from);
      if (!thread) {
        logger.warn(`Cannot handle PM from ${from}: PM channel not configured (set privateMessages.channelId in config)`);
        return;
      }

      // Format the message similar to regular IRC messages
      const withFormat = formatFromIRCToDiscord(text);
      const patternMap = {
        author: from,
        nickname: from,
        displayUsername: from,
        text: withFormat,
        withMentions: withFormat,
        ircChannel: 'PM',
        discordChannel: thread.name,
      };

      // Apply Discord formatting  
      const formattedMessage = Bot.substitutePattern(this.formatDiscord, patternMap);
      
      await thread.send(formattedMessage);
      logger.debug(`Sent IRC PM to Discord thread: ${from} -> ${thread.name}`);
      
      // Record PM message metrics
      this.metrics.recordPMMessage();
      
    } catch (error) {
      logger.error('Error handling IRC private message:', error);
    }
  }

  async handleDiscordPrivateMessage(message: discord.Message): Promise<boolean> {
    // Check if this is a message in a PM thread
    if (!message.channel.isThread()) return false;
    
    const thread = message.channel;

    // Don't send bot's own messages
    if (message.author.id === this.discord.user?.id) return true;

    // The thread name alone is attacker-controlled: anyone allowed to create threads could
    // name one "PM: NickServ" and talk to services as the bot. Only bridge threads the bot
    // itself created under the configured PM channel, addressed to a single valid nick.
    const ircNick = await this.resolvePmThreadTarget(thread);
    if (!ircNick) {
      logger.debug(`Ignoring message in non-bridge thread "${thread.name}" (${thread.id})`);
      return false;
    }

    if (!this.isIRCConnected()) {
      logger.warn(`IRC not connected; Discord PM to ${ircNick} not sent`);
      await message.reply('⚠️ IRC is not connected; this message was not delivered.').catch((error) => {
        logger.warn('Failed to notify Discord user about undelivered PM:', error);
      });
      return true;
    }
    
    // Check if user is ignored
    if (this.ignoredDiscordUser(message.author)) {
      logger.debug(`Ignoring PM from ignored Discord user: ${message.author.username}`);
      return true;
    }

    try {
      // Parse and format the message
      let text = this.parseText(message);
      
      if (text.trim() === '') {
        // Handle attachments only
        if (message.attachments && message.attachments.size > 0) {
          for (const [, attachment] of message.attachments) {
            // Try to upload to S3 first, fall back to Discord URL
            let attachmentURL = attachment.url;
            
            if (this.s3Uploader) {
              try {
                const s3Url = await this.uploadAttachmentToS3(attachment, message.author.id);
                if (s3Url) {
                  attachmentURL = s3Url;
                  logger.debug('Using S3 URL for PM attachment:', attachment.name);
                } else {
                  logger.debug('S3 upload failed, using Discord URL for PM attachment:', attachment.name);
                }
              } catch (error) {
                logger.warn('S3 upload error for PM attachment, using Discord URL:', error);
              }
            }
            
            const attachmentMessage = `[Attachment: ${attachment.name}] ${attachmentURL}`;
            this.ircClient.say(ircNick, attachmentMessage);
            logger.debug(`Sent Discord attachment to IRC PM: ${message.author.username} -> ${ircNick}`);
          }
        }
        return true;
      }

      // Format message for IRC (remove Discord formatting)
      text = formatFromDiscordToIRC(text);
      
      // Send to IRC user
      const lines = text.split('\n');
      for (const line of lines) {
        if (line.trim()) {
          this.ircClient.say(ircNick, line);
          logger.debug(`Sent Discord PM to IRC: ${message.author.username} -> ${ircNick}: ${line}`);
        }
      }
      
      // Record PM message metrics (once per message, not per line)
      if (lines.some(line => line.trim())) {
        this.metrics.recordPMMessage();
      }
      
      return true;
    } catch (error) {
      logger.error('Error sending Discord PM to IRC:', error);
      return true; // Still handled, just failed
    }
  }

  async updatePmThreadForNickChange(oldNick: string, newNick: string): Promise<void> {
    const threadId = this.pmThreads.get(oldNick.toLowerCase());
    if (!threadId) return;

    // Update the mapping
    this.pmThreads.delete(oldNick.toLowerCase());
    this.pmThreads.set(newNick.toLowerCase(), threadId);
    
    // Update in persistence
    await this.persistence.updatePMThreadNick(oldNick, newNick);

    // Try to update the thread name
    try {
      const pmChannel = await this.findPmChannel();
      if (pmChannel) {
        const thread = pmChannel.threads.cache.get(threadId);
        if (thread) {
          const sanitizedNewNick = this.sanitizeNickname(newNick);
          const newThreadName = `${this.pmThreadPrefix}${sanitizedNewNick}`;
          await thread.setName(newThreadName);
          
          // Send notification message
          await thread.send({
            content: `🔄 IRC user changed nickname: \`${oldNick}\` → \`${newNick}\``,
            allowedMentions: NO_MENTIONS,
          });
          
          logger.debug(`Updated PM thread name for nick change: ${oldNick} -> ${newNick}`);
        }
      }
    } catch (error) {
      logger.warn('Failed to update PM thread name for nick change:', error);
    }
  }

  async saveChannelUsersToPersistence(channel: string): Promise<void> {
    try {
      const users = this.channelUsers[channel];
      if (users) {
        await this.persistence.saveChannelUsers(channel, users);
      }
    } catch (error) {
      logger.error('Failed to save channel users to persistence:', error);
    }
  }

  /**
   * Load S3 configuration from options and environment variables
   */
  private loadS3Config(options: Partial<S3Config> = {}): S3Config | null {
    // Load from environment variables with optional prefix
    const config: Partial<S3Config> = {
      region: options.region || process.env.S3_REGION || process.env.AWS_REGION,
      bucket: options.bucket || process.env.S3_BUCKET,
      accessKeyId: options.accessKeyId || process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: options.secretAccessKey || process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY,
      endpoint: options.endpoint || process.env.S3_ENDPOINT,
      forcePathStyle: options.forcePathStyle ?? (process.env.S3_FORCE_PATH_STYLE === 'true'),
      publicUrlBase: options.publicUrlBase || process.env.S3_PUBLIC_URL_BASE,
      keyPrefix: options.keyPrefix || process.env.S3_KEY_PREFIX,
      signedUrlExpiry: options.signedUrlExpiry || (process.env.S3_SIGNED_URL_EXPIRY ? parseInt(process.env.S3_SIGNED_URL_EXPIRY) : undefined),
      ...options
    };

    // Validate required fields
    const validation = S3Uploader.validateConfig(config);
    if (!validation.valid) {
      if (Object.keys(options).length > 0 || process.env.S3_REGION || process.env.S3_BUCKET) {
        logger.warn('S3 configuration incomplete, S3 uploads disabled:', validation.errors);
      } else {
        logger.debug('No S3 configuration provided, S3 uploads disabled');
      }
      return null;
    }

    logger.info('S3 configuration loaded successfully', {
      region: config.region,
      bucket: config.bucket,
      endpoint: config.endpoint,
      hasCustomUrl: !!config.publicUrlBase,
      keyPrefix: config.keyPrefix
    });

    return config as S3Config;
  }

  /**
   * Upload Discord attachment to S3 and return public URL
   */
  async uploadAttachmentToS3(attachment: discord.MessageAttachment, userId: string, customFilename?: string): Promise<string | null> {
    if (!this.s3Uploader) {
      return null;
    }

    try {
      // Check if file type is supported
      if (!this.s3Uploader.isSupportedFileType(attachment.name || 'unknown')) {
        logger.debug('Unsupported file type for S3 upload:', attachment.name);
        return null;
      }

      // The whole file is buffered in memory before upload; larger files keep their
      // Discord CDN URL instead
      if (attachment.size > MAX_BRIDGED_S3_UPLOAD_BYTES) {
        logger.debug(`Attachment ${attachment.name} (${attachment.size} bytes) exceeds the S3 bridge limit; using Discord URL`);
        return null;
      }

      // Fetch attachment data
      const response = await fetch(attachment.url);
      if (!response.ok) {
        throw new Error(`Failed to fetch attachment: ${response.statusText}`);
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      
      // Upload to S3
      const result = await this.s3Uploader.uploadFile(
        userId,
        buffer,
        attachment.name || 'unknown',
        customFilename
      );

      if (result.success && result.url) {
        logger.info('Attachment uploaded to S3', {
          originalName: attachment.name,
          customName: customFilename,
          s3Url: result.url,
          size: buffer.length
        });

        // Record metrics
        this.metrics.recordAttachment();
        
        return result.url;
      } else {
        logger.error('S3 upload failed:', result.error);
        return null;
      }

    } catch (error) {
      logger.error('Failed to upload attachment to S3:', error);
      return null;
    }
  }

  /**
   * Load mention configuration from options and environment variables
   */
  private loadMentionConfig(options: Partial<MentionConfig> = {}): Partial<MentionConfig> {
    return {
      enabled: options.enabled ?? (process.env.MENTION_DETECTION_ENABLED !== 'false'),
      caseSensitive: options.caseSensitive ?? (process.env.MENTION_DETECTION_CASE_SENSITIVE === 'true'),
      requireWordBoundary: options.requireWordBoundary ?? (process.env.MENTION_DETECTION_WORD_BOUNDARY !== 'false'),
      allowPartialMatches: options.allowPartialMatches ?? (process.env.MENTION_DETECTION_PARTIAL_MATCHES === 'true'),
      maxLength: options.maxLength ?? (process.env.MENTION_DETECTION_MAX_LENGTH ? parseInt(process.env.MENTION_DETECTION_MAX_LENGTH) : 32),
      excludePrefixes: options.excludePrefixes ?? (process.env.MENTION_DETECTION_EXCLUDE_PREFIXES ? process.env.MENTION_DETECTION_EXCLUDE_PREFIXES.split(',') : ['@', ':', '/', '#']),
      excludeSuffixes: options.excludeSuffixes ?? (process.env.MENTION_DETECTION_EXCLUDE_SUFFIXES ? process.env.MENTION_DETECTION_EXCLUDE_SUFFIXES.split(',') : [':', ',', '.', '!', '?']),
      ...options
    };
  }
}

export const TEST_HACK_CHANNEL = Symbol();

const isTextChannel = (channel: AnyChannel): channel is TextChannel =>
  channel.type === 'GUILD_TEXT' || TEST_HACK_CHANNEL in channel;

export default Bot;
