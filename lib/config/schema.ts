import { z } from 'zod';

/**
 * Comprehensive configuration schema for irc-disc
 *
 * This schema validates the entire configuration at startup to prevent
 * runtime crashes from undefined or invalid config properties.
 *
 * Breaking change in v1.1.0: Invalid configs will cause the bot to fail-fast
 * at startup instead of crashing unpredictably during runtime.
 */

/**
 * Check if a URL uses HTTPS (prevent MITM attacks)
 */
function isHttpsUrl(url: string): boolean {
  return url.startsWith('https://');
}

/**
 * Basic check to reject obviously private/internal URLs
 * This prevents SSRF attacks via user-controlled URLs
 */
function isLikelySafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();

    // Reject localhost/loopback
    if (hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname.startsWith('127.') ||
        hostname === '::1' ||
        hostname === '0.0.0.0') {
      return false;
    }

    // Reject common private IP ranges (basic check)
    // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
    if (hostname.startsWith('10.') ||
        hostname.startsWith('192.168.') ||
        /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname)) {
      return false;
    }

    // Reject link-local addresses
    if (hostname.startsWith('169.254.')) {
      return false;
    }

    // Reject internal TLDs
    if (hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        hostname.endsWith('.localhost')) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

// Status notification configuration
const statusNotificationSchema = z.object({
  enabled: z.boolean().default(true),
  useDedicatedChannels: z.boolean().default(true),
  joinLeaveChannelId: z.string().optional(),
  timeoutChannelId: z.string().optional(),
  fallbackToMainChannel: z.boolean().default(true),
  includeJoins: z.boolean().default(true),
  includeLeaves: z.boolean().default(true),
  includeQuits: z.boolean().default(true),
  includeKicks: z.boolean().default(true),
  includeTimeouts: z.boolean().default(true),
  includeBotEvents: z.boolean().default(false),
  includeIRCConnectionEvents: z.boolean().default(true),
  joinMessage: z.string().default('*{nick}* has joined {channel}'),
  leaveMessage: z.string().default('*{nick}* has left {channel}'),
  quitMessage: z.string().default('*{nick}* has quit ({reason})'),
  kickMessage: z.string().default('*{nick}* was kicked from {channel} ({reason})'),
  timeoutMessage: z.string().default('*{nick}* was timed out in {channel} ({reason})'),
  ircConnectedMessage: z.string().default('✅ **IRC Connected** - Connection to IRC server established'),
  ircDisconnectedMessage: z.string().default('❌ **IRC Disconnected** - Connection to IRC server lost ({reason})'),
  ircReconnectingMessage: z.string().default('🔄 **IRC Reconnecting** - Attempting reconnection (attempt {attempt}/{maxAttempts})')
}).optional();

// S3 configuration for bridged attachments (per-guild /s3 configs live in the database).
// `endpoint` is only needed for S3-compatible services; AWS S3 itself needs none.
const s3Schema = z.object({
  enabled: z.boolean().default(false),
  // The operator's own endpoint may be a LAN/self-hosted server (e.g. http://minio:9000);
  // only endpoints set from Discord (/s3 config set) are limited to public addresses.
  endpoint: z.string().url().optional(),
  bucket: z.string().min(1),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  region: z.string().default('us-east-1'),
  forcePathStyle: z.boolean().optional(),
  publicUrlBase: z.string().url().optional(),
  keyPrefix: z.string().optional(),
  signedUrlExpiry: z.number().int().positive().optional()
}).optional();

// Rate limiting configuration
const rateLimitingFields = {
  enabled: z.boolean().default(true),
  maxMessagesPerMinute: z.number().int().positive().default(20),
  maxMessagesPerHour: z.number().int().positive().default(300),
  duplicateMessageThreshold: z.number().int().positive().default(3),
  duplicateTimeWindow: z.number().int().positive().default(30000),
  burstLimit: z.number().int().positive().default(5),
  burstWindow: z.number().int().positive().default(10000),
  spamCooldownMinutes: z.number().int().positive().default(5),
  rateLimitCooldownSeconds: z.number().int().positive().default(30),
  warningDecayMinutes: z.number().int().positive().default(60)
};
const rateLimitingSchema = z.object(rateLimitingFields).optional();

// Private messages configuration
const privateMessagesSchema = z.object({
  enabled: z.boolean().default(false),
  channelId: z.string().optional(),
  /** Older name for channelId */
  channel: z.string().optional(),
  threadPrefix: z.string().default('PM: '),
  autoArchive: z.number().int().positive().default(60)
}).optional();

// Recovery manager configuration
const recoverySchema = z.object({
  maxRetries: z.number().int().positive().default(5),
  baseDelay: z.number().int().positive().default(1000),
  maxDelay: z.number().int().positive().default(60000),
  jitterRange: z.number().min(0).max(1).default(0.2),
  healthCheckInterval: z.number().int().positive().default(30000),
  circuitBreakerThreshold: z.number().int().positive().default(3),
  circuitBreakerTimeout: z.number().int().positive().default(300000),
  attemptTimeout: z.number().int().positive().default(45000)
}).optional();

// Metrics HTTP server. Loopback-only unless `host` says otherwise; `token` (or the
// METRICS_TOKEN env var) requires `Authorization: Bearer <token>` on all but /health.
const metricsSchema = z.object({
  enabled: z.boolean().default(false),
  port: z.number().int().positive().default(3001),
  host: z.string().min(1).default('127.0.0.1'),
  token: z.string().min(16).optional(),
  /** Cap on distinct users / per-user and per-channel counters kept in memory (default 10000) */
  maxTrackedUsers: z.number().int().positive().optional()
}).optional();

// IRC -> Discord mention detection (MentionDetector)
const mentionsSchema = z.object({
  enabled: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  requireWordBoundary: z.boolean().optional(),
  allowPartialMatches: z.boolean().optional(),
  maxLength: z.number().int().positive().optional(),
  excludePrefixes: z.array(z.string()).optional(),
  excludeSuffixes: z.array(z.string()).optional()
}).optional();

// Main configuration schema
export const configSchema = z.object({
  // Required IRC settings
  nickname: z.string().min(1),
  server: z.string().min(1),
  port: z.number().int().positive().optional(),
  secure: z.boolean().optional(),
  password: z.string().optional(),

  // SASL authentication
  sasl: z.object({
    username: z.string().min(1),
    password: z.string().min(1)
  }).optional(),

  // IRC client options (passed to node-irc)
  ircOptions: z.record(z.string(), z.unknown()).optional(),

  // Auto-send commands on IRC connect (legacy support)
  autoSendCommands: z.array(z.array(z.string())).optional(),

  // User ignore lists
  ignoreUsers: z.object({
    irc: z.array(z.string()).optional(),
    discord: z.array(z.string()).optional(),
    discordIds: z.array(z.string()).optional()
  }).optional(),

  // Required Discord settings
  discordToken: z.string().min(1),

  // Channel mapping (Discord channel ID/name -> IRC channel)
  channelMapping: z.record(z.string(), z.string()),

  // Optional features
  statusNotifications: statusNotificationSchema,
  s3: s3Schema,
  rateLimiting: rateLimitingSchema,
  privateMessages: privateMessagesSchema,
  recovery: recoverySchema,
  metrics: metricsSchema,
  mentions: mentionsSchema,
  pmThreadCacheSize: z.number().int().positive().optional(),
  /** Set false to never send NickServ GHOST when the configured nick is taken */
  nickServGhost: z.boolean().optional(),
  /**
   * Let `/s3 config set` accept http:// and private-network endpoints (self-hosted MinIO).
   * This lets every bridged guild's Discord admins make the bot connect to hosts on its
   * own network; enable only when they are trusted with that.
   */
  allowPrivateS3Endpoints: z.boolean().optional(),

  // Older key names, still honoured by the bot
  rateLimitConfig: z.object(rateLimitingFields).partial().optional(),
  metricsPort: z.number().int().positive().optional(),

  webhooks: z.record(
    z.string(),
    z.string().url()
      .refine(isHttpsUrl, { message: 'Webhook URLs must use HTTPS' })
      .refine(isLikelySafeUrl, { message: 'Webhook URLs must be public (not localhost or private IP)' })
  ).optional(),

  // Message formatting templates
  format: z.object({
    ircText: z.string().optional(),
    urlAttachment: z.string().optional(),
    discord: z.string().optional(),
    commandPrelude: z.union([z.string(), z.boolean()]).optional(),
    webhookAvatarURL: z.string().optional()
  }).optional(),

  // Formatting and behavior
  ircNickColor: z.boolean().optional(),
  ircNickColors: z.array(z.string()).optional(),
  ircStatusNotices: z.boolean().optional(),
  announceSelfJoin: z.boolean().optional(),
  // Post "[EDIT] ..." / "[DELETED] ..." lines to IRC when a relayed Discord message is
  // edited or deleted. Off by default: every such line is channel noise on IRC.
  relayEdits: z.boolean().optional(),
  parallelPingFix: z.boolean().optional(),
  commandCharacters: z.array(z.string()).optional(),

  // Persistence
  dbPath: z.string().optional(),
  dbCleanupPMThreadDays: z.number().min(1).max(365).optional(), // Days to keep inactive PM threads (default: 7)
  dbCleanupChannelUsersDays: z.number().min(0.001).max(365).optional(), // Days to keep channel user data (default: 1)

  // Logging
  logLevel: z.enum(['error', 'warn', 'info', 'debug']).optional()
// Unknown keys are kept (and reported by unknownConfigKeys) rather than silently stripped:
// stripping is how options the bot reads used to vanish between the config file and Bot.
}).loose();

// Export the inferred TypeScript type
export type BotConfig = z.infer<typeof configSchema>;

/**
 * Validate and parse a raw configuration object
 * @param rawConfig - Unvalidated configuration object
 * @returns Validated and typed configuration with all defaults applied
 * @throws ZodError if validation fails
 */
export function validateConfig(rawConfig: unknown): BotConfig {
  return configSchema.parse(rawConfig);
}

/** Top-level keys of a raw config that the schema does not know (likely typos). */
export function unknownConfigKeys(rawConfig: unknown): string[] {
  if (!rawConfig || typeof rawConfig !== 'object') return [];
  const known = new Set(Object.keys(configSchema.shape));
  return Object.keys(rawConfig).filter((key) => !known.has(key));
}
