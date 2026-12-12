import { Guild, GuildMember } from 'discord.js';
import { logger } from './logger';

export interface MentionConfig {
  enabled: boolean;
  caseSensitive: boolean;
  requireWordBoundary: boolean;
  allowPartialMatches: boolean;
  /**
   * e.g. ["@", ":", "/"]. `@name` at the start of the message or after whitespace is an
   * explicit mention and always counts; the `@` prefix only excludes names inside other
   * words, such as `user@name.example`.
   */
  excludePrefixes: string[];
  /**
   * e.g. [":", ",", ".", "!"]. Not applied to IRC addressing (`name: hi` / `name, hi` at
   * the start of a message), which always mentions.
   */
  excludeSuffixes: string[];
  maxLength: number;          // Don't detect mentions longer than this
}

export interface MentionResult {
  originalText: string;
  textWithMentions: string;
  mentionedUsers: GuildMember[];
  mentionedUsernames: string[];
}

/**
 * Per-name matchers, compiled once per (name, config) instead of once per member per
 * message. Invalidated whenever the config changes.
 */
interface CompiledName {
  /**
   * The name as it must appear in the normalised message for any match to be possible
   * (see `normalise`). Used as a cheap substring prefilter before running the regexes.
   */
  needle: string;
  /** Global matcher for the configured matching mode (word boundary / partial / spaced). */
  scan: RegExp;
  /**
   * IRC addressing at the start of a message: `name: text` or `name, text`.
   * Group 1 keeps any leading whitespace.
   */
  address: RegExp;
  /**
   * Explicit `@name` at the start or after whitespace, followed by the end, whitespace or
   * punctuation (so `@al` does not match `@alice`). Group 1 keeps the leading whitespace.
   */
  at: RegExp;
}

/** Upper bound on cached compiled names; the cache is reset when it is exceeded. */
const MAX_COMPILED_NAMES = 10_000;

export class MentionDetector {
  private config: MentionConfig;
  private compiled = new Map<string, CompiledName>();

  constructor(config: Partial<MentionConfig> = {}) {
    this.config = {
      enabled: true,
      caseSensitive: false,
      requireWordBoundary: true,
      allowPartialMatches: false,
      excludePrefixes: ['@', ':', '/', '#'],
      excludeSuffixes: [':', ',', '.', '!', '?'],
      maxLength: 32,
      ...config
    };

    logger.debug('Mention detector initialized with config:', this.config);
  }

  /**
   * Detect and convert mentions in IRC message text for Discord
   */
  detectMentions(
    text: string, 
    guild: Guild, 
    ircAuthor: string,
    availableMembers?: GuildMember[]
  ): MentionResult {
    if (!this.config.enabled) {
      return {
        originalText: text,
        textWithMentions: text,
        mentionedUsers: [],
        mentionedUsernames: []
      };
    }

    // Get all guild members or use provided subset
    const members = availableMembers || Array.from(guild.members.cache.values());
    
    let processedText = text;
    const mentionedUsers: GuildMember[] = [];
    const mentionedUsernames: string[] = [];

    // Normalised copy of processedText for the substring prefilter; refreshed on every
    // replacement. Almost every member's name is absent from a given message, and an
    // `includes` check is far cheaper than a regex scan.
    let haystack = this.normalise(processedText);

    // Sort members by username length (longest first) to prefer exact matches.
    // Copy first: the caller's array (possibly the guild cache snapshot) is not ours to reorder.
    const sortedMembers = [...members].sort((a, b) =>
      b.user.username.length - a.user.username.length
    );

    for (const member of sortedMembers) {
      const username = member.user.username;
      const displayName = member.displayName;
      
      // Skip if user is the same as IRC author (anti-self-ping protection)
      if (this.isSameUser(username, ircAuthor) || this.isSameUser(displayName, ircAuthor)) {
        logger.debug(`Skipping mention for ${username}/${displayName} - same as IRC author ${ircAuthor}`);
        continue;
      }

      // Try to find mentions for both username and display name
      const usernameMention = this.findAndReplaceMention(processedText, haystack, username, member);
      if (usernameMention.found) {
        processedText = usernameMention.text;
        haystack = this.normalise(processedText);
        if (!mentionedUsers.includes(member)) {
          mentionedUsers.push(member);
          mentionedUsernames.push(username);
        }
      }

      // Only check display name if it's different from username
      if (displayName !== username) {
        const displayNameMention = this.findAndReplaceMention(processedText, haystack, displayName, member);
        if (displayNameMention.found) {
          processedText = displayNameMention.text;
          haystack = this.normalise(processedText);
          if (!mentionedUsers.includes(member)) {
            mentionedUsers.push(member);
            mentionedUsernames.push(displayName);
          }
        }
      }
    }

    logger.debug('Mention detection results:', {
      original: text,
      processed: processedText,
      mentionedCount: mentionedUsers.length,
      usernames: mentionedUsernames
    });

    return {
      originalText: text,
      textWithMentions: processedText,
      mentionedUsers,
      mentionedUsernames
    };
  }

  /**
   * Find and replace the first mention of `username` in `text`.
   *
   * IRC addressing (`name: hi` / `name, hi` at the start of the message) is checked first
   * and always mentions: it is the IRC way of talking to someone. The delimiter is
   * dropped (`<@id> hi`), as in upstream discord-irc. Elsewhere in the message the
   * configured matching mode and the excluded prefix/suffix lists apply, so
   * `Hi there name, how goes?` is still left alone with the default suffixes.
   *
   * @param haystack `text` passed through `normalise`, used as a prefilter.
   */
  private findAndReplaceMention(
    text: string,
    haystack: string,
    username: string,
    member: GuildMember
  ): { found: boolean; text: string } {
    if (username.length > this.config.maxLength) {
      return { found: false, text };
    }

    const compiled = this.compile(username);
    // Every matcher below needs the name itself in the text; skip the regexes if absent
    if (!haystack.includes(compiled.needle)) {
      return { found: false, text };
    }

    const addressed = compiled.address.exec(text);
    if (addressed) {
      const leading = addressed[1];
      return {
        found: true,
        text: `${leading}${member.toString()}${text.substring(addressed[0].length)}`,
      };
    }

    // `@name`: how IRC users usually mean "ping". The `@` is replaced by the mention.
    const at = compiled.at.exec(text);
    if (at) {
      const start = at.index + at[1].length;
      return {
        found: true,
        text: `${text.substring(0, start)}${member.toString()}${text.substring(at.index + at[0].length)}`,
      };
    }

    // Check if we find the pattern and it's not excluded by prefix/suffix rules
    for (const match of text.matchAll(compiled.scan)) {
      const matchStart = match.index ?? 0;
      const matchEnd = matchStart + match[0].length;

      // Check for excluded prefixes/suffixes
      if (this.hasExcludedContext(text, matchStart, matchEnd, username)) {
        continue;
      }

      // Replace the match with Discord mention
      const beforeMatch = text.substring(0, matchStart);
      const afterMatch = text.substring(matchEnd);
      const matchedText = match[0];

      // Preserve any leading/trailing whitespace or punctuation
      const leadingSpace = matchedText.match(/^(\s*)/)?.[1] || '';
      const trailingSpace = matchedText.match(/(\s*)$/)?.[1] || '';

      // Only replace the first occurrence to avoid double-mentions
      return {
        found: true,
        text: `${beforeMatch}${leadingSpace}${member.toString()}${trailingSpace}${afterMatch}`,
      };
    }

    return { found: false, text };
  }

  /**
   * Normalise text for the substring prefilter so that it can never reject a name the
   * regexes would match. Case-insensitive JS regexes (without the `u` flag) compare
   * characters by their single-character upper-case mapping, and `toUpperCase` maps a
   * string character by character without context, so a case-insensitive regex match of
   * `name` implies `upper(text).includes(upper(name))`. `toLowerCase` would not do:
   * it is context-sensitive for Greek capital sigma.
   */
  private normalise(text: string): string {
    return this.config.caseSensitive ? text : text.toUpperCase();
  }

  /**
   * Compile (or fetch from cache) the matchers for one name under the current config.
   */
  private compile(name: string): CompiledName {
    const cached = this.compiled.get(name);
    if (cached) return cached;

    const escaped = this.escapeRegex(name);
    let pattern: string;
    if (this.config.requireWordBoundary) {
      // Word boundary approach - username must be separate word
      pattern = `\\b${escaped}\\b`;
    } else if (this.config.allowPartialMatches) {
      // Partial match approach - username can be part of another word
      pattern = escaped;
    } else {
      // Exact match with optional surrounding punctuation
      pattern = `(?:^|\\s)${escaped}(?=\\s|$|[.,!?;:])`;
    }

    const flags = this.config.caseSensitive ? '' : 'i';
    const entry: CompiledName = {
      needle: this.normalise(name),
      scan: new RegExp(pattern, `g${flags}`),
      address: new RegExp(`^(\\s*)${escaped}[:,](?=\\s|$)`, flags),
      at: new RegExp(`(^|\\s)@${escaped}(?=$|\\s|[.,!?;:)'"\\]])`, flags),
    };

    if (this.compiled.size >= MAX_COMPILED_NAMES) this.compiled.clear();
    this.compiled.set(name, entry);
    return entry;
  }

  /**
   * Check if a mention has excluded prefix or suffix context
   */
  private hasExcludedContext(
    text: string, 
    matchStart: number, 
    matchEnd: number, 
    username: string
  ): boolean {
    // Check for excluded prefixes
    for (const prefix of this.config.excludePrefixes) {
      if (matchStart >= prefix.length) {
        const beforeText = text.substring(matchStart - prefix.length, matchStart);
        if (beforeText === prefix) {
          logger.debug(`Excluding mention of ${username} due to prefix: ${prefix}`);
          return true;
        }
      }
    }

    // Check for excluded suffixes
    for (const suffix of this.config.excludeSuffixes) {
      if (matchEnd + suffix.length <= text.length) {
        const afterText = text.substring(matchEnd, matchEnd + suffix.length);
        if (afterText === suffix) {
          logger.debug(`Excluding mention of ${username} due to suffix: ${suffix}`);
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Check if two usernames refer to the same user (case-insensitive by default)
   */
  private isSameUser(username1: string, username2: string): boolean {
    if (this.config.caseSensitive) {
      return username1 === username2;
    }
    return username1.toLowerCase() === username2.toLowerCase();
  }

  /**
   * Escape special regex characters in username
   */
  private escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * Update mention detection configuration
   */
  updateConfig(newConfig: Partial<MentionConfig>): void {
    this.config = { ...this.config, ...newConfig };
    // Compiled matchers depend on the config
    this.compiled.clear();
    logger.info('Mention detector configuration updated:', newConfig);
  }

  /**
   * Get current configuration
   */
  getConfig(): MentionConfig {
    return { ...this.config };
  }

  /**
   * Check if mention detection would trigger for a given username in text
   */
  wouldMention(text: string, username: string, ircAuthor: string): boolean {
    if (!this.config.enabled) return false;
    if (this.isSameUser(username, ircAuthor)) return false;

    // IRC addressing (`name: hi`) always mentions; see findAndReplaceMention
    if (this.compile(username).address.test(text)) return true;

    const pattern = this.config.requireWordBoundary 
      ? `\\b${this.escapeRegex(username)}\\b`
      : this.escapeRegex(username);
    
    const flags = this.config.caseSensitive ? 'g' : 'gi';
    const regex = new RegExp(pattern, flags);
    
    const matches = Array.from(text.matchAll(regex));
    
    for (const match of matches) {
      const matchStart = match.index ?? 0;
      const matchEnd = matchStart + match[0].length;
      
      if (!this.hasExcludedContext(text, matchStart, matchEnd, username)) {
        return true;
      }
    }

    return false;
  }
}