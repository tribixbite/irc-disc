import { logger } from './logger';
import { Client as IRCClient } from 'irc-upd';
import { ResponseAwareWhoisQueue } from './irc/response-aware-whois-queue';

export interface IRCUserInfo {
  nick: string;
  username?: string;
  realname?: string;
  hostname?: string;
  ip?: string;
  server?: string;
  channels: string[];
  modes: string[];
  isOperator: boolean;
  isVoiced: boolean;
  isAway: boolean;
  awayMessage?: string;
  idleTime?: number;
  signonTime?: number;
  lastSeen: number;
  account?: string; // Services account name
  isSecure: boolean; // SSL connection
}

export interface IRCChannelInfo {
  name: string;
  topic?: string;
  topicSetBy?: string;
  topicSetAt?: number;
  modes: string[];
  userCount: number;
  users: Map<string, IRCChannelUser>;
  created?: number;
}

export interface IRCChannelUser {
  nick: string;
  modes: string[]; // @, +, etc.
  isOperator: boolean;
  isVoiced: boolean;
  isHalfOperator: boolean;
  joinTime: number;
}

export interface IRCServerInfo {
  name: string;
  version?: string;
  network?: string;
  supportedFeatures: Map<string, string | boolean>;
  motd: string[];
  userModes: string[];
  channelModes: string[];
  prefixes: Map<string, string>; // @ -> o, + -> v, etc.
}

export interface IRCChannelListItem {
  name: string;
  userCount: number;
  topic?: string;
  modes?: string[];
}

/**
 * A protocol message as irc-upd's `parseMessage` builds it and passes to the client's
 * `'raw'` event.
 *
 * irc-upd rewrites `command` to a symbolic name for every numeric it knows
 * (`311` -> `rpl_whoisuser`, see `irc-upd/lib/codes.js`) and keeps the original token in
 * `rawCommand`. Numerics missing from that table (e.g. `330` RPL_WHOISACCOUNT) keep the
 * number in both fields, so numeric dispatch must use `rawCommand`.
 */
export interface IrcRawMessage {
  prefix?: string;
  nick?: string;
  user?: string;
  host?: string;
  /** Set when the prefix is a server name rather than a nick!user@host mask. */
  server?: string;
  /** Symbolic name for known numerics (`rpl_whoisuser`), otherwise the raw token. */
  command: string;
  /** The command token exactly as received (`311`, `PRIVMSG`, ...). */
  rawCommand?: string;
  commandType?: string;
  args?: string[];
}

/** A WHO query waiting for its RPL_ENDOFWHO. */
interface PendingWhoRequest {
  pattern: string;
  resolve: (users: IRCUserInfo[]) => void;
  timeout: NodeJS.Timeout;
  users: IRCUserInfo[];
}

/** A LIST query waiting for its RPL_LISTEND. */
interface PendingListRequest {
  resolve: (channels: IRCChannelListItem[]) => void;
  timeout: NodeJS.Timeout;
  channels: IRCChannelListItem[];
  maxChannels: number;
  /** Set once the cap was hit, so the warning is logged once per query. */
  truncated: boolean;
}

export interface IRCUserManagerConfig {
  enableWhois?: boolean; // Whether to automatically request WHOIS info (default: false)
  whoisTimeout?: number; // Timeout for WHOIS requests in ms (default: 5000)
}

export class IRCUserManager {
  private users: Map<string, IRCUserInfo> = new Map();
  private channels: Map<string, IRCChannelInfo> = new Map();
  private serverInfo: IRCServerInfo;
  private ircClient: IRCClient;
  private userInfoRequests: Map<string, NodeJS.Timeout> = new Map();
  private pendingWhoisRequests: Set<string> = new Set();
  /**
   * Outstanding WHO queries in send order. A server answers one client's commands in
   * order, so RPL_WHOREPLY lines belong to the oldest outstanding query.
   */
  private pendingWhoRequests: PendingWhoRequest[] = [];
  /** Outstanding LIST queries in send order (same ordering argument as WHO). */
  private pendingListRequests: PendingListRequest[] = [];
  private whoisQueue: ResponseAwareWhoisQueue;
  private enableWhois: boolean;

  constructor(ircClient: IRCClient, config: IRCUserManagerConfig = {}) {
    this.ircClient = ircClient;
    this.enableWhois = config.enableWhois ?? false; // Disabled by default to prevent spam
    // TODO: ResponseAwareWhoisQueue waits for an 'rpl_endofwhois' client event, which
    // irc-upd 0.11 never emits (it emits 'whois' on 318, and 'raw' for every line), so each
    // queued WHOIS currently advances only after whoisTimeout. Fix in that class.
    this.whoisQueue = new ResponseAwareWhoisQueue(ircClient, config.whoisTimeout ?? 5000);
    this.serverInfo = {
      name: '',
      supportedFeatures: new Map(),
      motd: [],
      userModes: [],
      channelModes: [],
      prefixes: new Map([
        ['@', 'o'], // operator
        ['+', 'v'], // voice
        ['%', 'h'], // halfop
        ['&', 'a'], // admin
        ['~', 'q'], // owner
      ])
    };

    this.setupEventHandlers();
    logger.info(`IRC User Manager initialized (WHOIS ${this.enableWhois ? 'enabled' : 'disabled'})`);
  }

  private setupEventHandlers(): void {
    // Handle server capabilities and features
    this.ircClient.on('raw', (message: IrcRawMessage) => {
      this.handleRawMessage(message);
    });

    // Handle user joins
    this.ircClient.on('join', (channelName: string, nick: string) => {
      this.handleUserJoin(channelName, nick);
    });

    // Handle user parts
    this.ircClient.on('part', (channelName: string, nick: string) => {
      this.handleUserPart(channelName, nick);
    });

    // Handle user quits
    this.ircClient.on('quit', (nick: string, _reason?: string, _channels?: string[]) => {
      this.handleUserQuit(nick);
    });

    // Handle nick changes
    this.ircClient.on('nick', (oldNick: string, newNick: string) => {
      this.handleNickChange(oldNick, newNick);
    });

    // Handle names response (user list for channel)
    this.ircClient.on('names', (channelName: string, nicks: Record<string, string>) => {
      this.handleNamesResponse(channelName, nicks);
    });

    // Handle channel topic
    this.ircClient.on('topic', (channelName: string, topic: string, nick?: string) => {
      this.handleTopicChange(channelName, topic, nick);
    });

    // Handle mode changes
    this.ircClient.on('mode', (channelName: string, by: string, mode: string, argument?: string, adding?: boolean) => {
      this.handleModeChange(channelName, by, mode, argument, adding);
    });
  }

  /**
   * Dispatch a parsed protocol message by its numeric.
   *
   * Switches on `rawCommand`, not `command`: irc-upd replaces `command` with a symbolic
   * name for known numerics, so a switch on `'311'` etc. never matched and WHO/LIST
   * queries could only end by timeout.
   *
   * RPL_NAMREPLY (353) is deliberately not handled here: a NAMES reply may span several
   * 353 lines, and irc-upd already accumulates them and emits one `'names'` event on
   * RPL_ENDOFNAMES (366), which `handleNamesResponse` consumes. Rebuilding the channel
   * from each 353 chunk would briefly drop every user not in that chunk.
   */
  private handleRawMessage(message: IrcRawMessage): void {
    const numeric = message.rawCommand ?? message.command;
    const params = message.args || [];

    switch (numeric) {
      case '001': // RPL_WELCOME
        this.serverInfo.name = message.server || '';
        break;

      case '005': // RPL_ISUPPORT - Server capabilities
        this.parseServerCapabilities(params);
        break;

      case '311': // RPL_WHOISUSER
        this.parseWhoisUser(params);
        break;

      case '312': // RPL_WHOISSERVER
        this.parseWhoisServer(params);
        break;

      case '313': // RPL_WHOISOPERATOR
        this.parseWhoisOperator(params);
        break;

      case '317': // RPL_WHOISIDLE
        this.parseWhoisIdle(params);
        break;

      case '319': // RPL_WHOISCHANNELS
        this.parseWhoisChannels(params);
        break;

      case '330': // RPL_WHOISACCOUNT (services account)
        this.parseWhoisAccount(params);
        break;

      case '671': // RPL_WHOISSECURE (SSL connection)
        this.parseWhoisSecure(params);
        break;

      case '318': // RPL_ENDOFWHOIS
        this.handleEndOfWhois(params);
        break;

      case '367': // RPL_BANLIST
        this.parseBanList(params);
        break;

      case '352': // RPL_WHOREPLY
        this.parseWhoReply(params);
        break;

      case '315': // RPL_ENDOFWHO
        this.handleEndOfWho(params);
        break;

      case '322': // RPL_LIST
        this.parseListReply(params);
        break;

      case '323': // RPL_LISTEND
        this.handleEndOfList();
        break;
    }
  }

  /**
   * Parse RPL_ISUPPORT: `<me> TOKEN[=value]... :are supported by this server`.
   * The first arg is our nick and the trailing human-readable text contains spaces, which
   * no ISUPPORT token can, so both are skipped.
   */
  private parseServerCapabilities(params: string[]): void {
    for (const param of params.slice(1)) {
      if (param.length === 0 || param.includes(' ')) continue;
      if (param.includes('=')) {
        const [key, value] = param.split('=', 2);
        this.serverInfo.supportedFeatures.set(key, value);
      } else {
        this.serverInfo.supportedFeatures.set(param, true);
      }
    }

    // Parse PREFIX for mode symbols
    const prefixParam = this.serverInfo.supportedFeatures.get('PREFIX') as string;
    if (prefixParam) {
      const match = prefixParam.match(/\(([^)]+)\)(.*)/);
      if (match) {
        const modes = match[1];
        const symbols = match[2];
        this.serverInfo.prefixes.clear();
        for (let i = 0; i < modes.length && i < symbols.length; i++) {
          this.serverInfo.prefixes.set(symbols[i], modes[i]);
        }
      }
    }

    // Parse CHANMODES
    const chanmodesParam = this.serverInfo.supportedFeatures.get('CHANMODES') as string;
    if (chanmodesParam) {
      this.serverInfo.channelModes = chanmodesParam.split(',').flat();
    }
  }

  private parseWhoisUser(params: string[]): void {
    if (params.length < 6) return;
    const [, nick, username, hostname, , realname] = params;
    
    let user = this.users.get(nick.toLowerCase());
    if (!user) {
      user = this.createUserInfo(nick);
      this.users.set(nick.toLowerCase(), user);
    }

    user.username = username;
    user.hostname = hostname;
    user.realname = realname;
    user.lastSeen = Date.now();

    logger.debug(`Updated user info for ${nick}:`, { username, hostname, realname });
  }

  private parseWhoisServer(params: string[]): void {
    if (params.length < 4) return;
    const [, nick, server] = params;
    
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      user.server = server;
    }
  }

  private parseWhoisOperator(params: string[]): void {
    if (params.length < 2) return;
    const [, nick] = params;
    
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      user.isOperator = true;
    }
  }

  private parseWhoisIdle(params: string[]): void {
    if (params.length < 4) return;
    const [, nick, idleTimeStr, signonTimeStr] = params;
    
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      user.idleTime = parseInt(idleTimeStr, 10);
      user.signonTime = parseInt(signonTimeStr, 10) * 1000; // Convert to milliseconds
    }
  }

  private parseWhoisChannels(params: string[]): void {
    if (params.length < 3) return;
    const [, nick, channelsStr] = params;
    
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      // Parse channels with modes like "@#channel +#anotherchannel"
      const channels = channelsStr.split(' ').map(ch => {
        const trimmed = ch.trim();
        return trimmed.replace(/^[@+%&~]/, ''); // Remove mode prefixes
      }).filter(ch => ch.length > 0);
      
      user.channels = channels;
    }
  }

  private parseWhoisAccount(params: string[]): void {
    if (params.length < 4) return;
    const [, nick, account] = params;
    
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      user.account = account;
    }
  }

  private parseWhoisSecure(params: string[]): void {
    if (params.length < 2) return;
    const [, nick] = params;
    
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      user.isSecure = true;
    }
  }

  private handleEndOfWhois(params: string[]): void {
    if (params.length < 2) return;
    const [, nick] = params;
    
    this.pendingWhoisRequests.delete(nick.toLowerCase());
    logger.debug(`Completed WHOIS for ${nick}`);
  }

  private parseBanList(params: string[]): void {
    // Handle ban list if needed for comprehensive channel info
    if (params.length < 4) return;
    // Implementation can be added if ban list tracking is needed
  }

  /**
   * Parse RPL_WHOREPLY:
   * `<me> <channel|*> <user> <host> <server> <nick> <flags> :<hopcount> <realname>`.
   */
  private parseWhoReply(params: string[]): void {
    if (params.length < 8) return;

    const [, , username, hostname, server, nick, flags, hopsAndRealname] = params;
    // The trailing parameter starts with the hop count, which is not part of the realname
    const realname = hopsAndRealname.replace(/^\d+\s*/, '');
    
    let user = this.users.get(nick.toLowerCase());
    if (!user) {
      user = this.createUserInfo(nick);
      this.users.set(nick.toLowerCase(), user);
    }

    // Update user info from WHO reply
    user.username = username;
    user.hostname = hostname;
    user.server = server;
    user.realname = realname;
    user.lastSeen = Date.now();
    
    // Parse flags: H=here, G=away, *=oper, @=chanop, +=voice
    user.isAway = flags.includes('G');
    user.isOperator = flags.includes('*');
    
    // Attribute the reply to the oldest outstanding WHO query (replies arrive in order)
    const request = this.pendingWhoRequests[0];
    if (request && !request.users.some(u => u.nick.toLowerCase() === nick.toLowerCase())) {
      request.users.push({ ...user, channels: [...user.channels], modes: [...user.modes] });
    }

    logger.debug(`Updated user info from WHO: ${nick}`, { username, hostname, server });
  }

  /**
   * Handle RPL_ENDOFWHO: `<me> <mask> :End of /WHO list.`
   *
   * Resolves the query whose pattern matches the echoed mask (servers may change its
   * case), falling back to the oldest outstanding query because replies are ordered.
   */
  private handleEndOfWho(params: string[]): void {
    if (params.length < 2) return;
    const target = params[1];

    let index = this.pendingWhoRequests.findIndex(
      r => r.pattern.toLowerCase() === target.toLowerCase(),
    );
    if (index === -1) index = 0;
    const request = this.pendingWhoRequests[index];
    if (!request) return;

    this.pendingWhoRequests.splice(index, 1);
    clearTimeout(request.timeout);
    request.resolve(request.users);
    logger.debug(`Completed WHO request for ${request.pattern}, found ${request.users.length} users`);
  }

  /**
   * Parse RPL_LIST: `<me> <channel> <visible-count> :<topic>`.
   * irc-upd drops an empty trailing parameter, so a channel without a topic has 3 args.
   */
  private parseListReply(params: string[]): void {
    if (params.length < 3) return;

    const [, channelName, userCountStr, topic = ''] = params;
    const userCount = parseInt(userCountStr, 10) || 0;

    // Attribute the reply to the oldest outstanding LIST query (with a safety limit)
    const request = this.pendingListRequests[0];
    if (!request) return;

    if (request.channels.length < request.maxChannels) {
      request.channels.push({ name: channelName, userCount, topic: topic || undefined });
    } else if (!request.truncated) {
      request.truncated = true;
      logger.warn(`LIST request reached maximum channel limit of ${request.maxChannels}. Further channels will be ignored.`);
    }
  }

  /** Handle RPL_LISTEND: resolve the oldest outstanding LIST query. */
  private handleEndOfList(): void {
    const request = this.pendingListRequests.shift();
    if (!request) return;
    clearTimeout(request.timeout);
    request.resolve(request.channels);
    logger.debug(`Completed LIST request, found ${request.channels.length} channels`);
  }

  private handleUserJoin(channelName: string, nick: string): void {
    // Update user info
    let user = this.users.get(nick.toLowerCase());
    if (!user) {
      user = this.createUserInfo(nick);
      this.users.set(nick.toLowerCase(), user);
    }

    if (!user.channels.includes(channelName)) {
      user.channels.push(channelName);
    }
    user.lastSeen = Date.now();

    // Update channel info
    let channel = this.channels.get(channelName.toLowerCase());
    if (!channel) {
      channel = this.createChannelInfo(channelName);
      this.channels.set(channelName.toLowerCase(), channel);
    }

    channel.users.set(nick.toLowerCase(), {
      nick,
      modes: [],
      isOperator: false,
      isVoiced: false,
      isHalfOperator: false,
      joinTime: Date.now()
    });
    channel.userCount = channel.users.size;

    // Request detailed user info if we don't have it
    this.requestUserInfo(nick);
  }

  private handleUserPart(channelName: string, nick: string): void {
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      user.channels = user.channels.filter(ch => ch !== channelName);
      user.lastSeen = Date.now();
    }

    const channel = this.channels.get(channelName.toLowerCase());
    if (channel) {
      channel.users.delete(nick.toLowerCase());
      channel.userCount = channel.users.size;
    }
  }

  private handleUserQuit(nick: string): void {
    const user = this.users.get(nick.toLowerCase());
    if (user) {
      user.channels = [];
      user.lastSeen = Date.now();
    }

    // Remove from all channels
    for (const channel of this.channels.values()) {
      if (channel.users.delete(nick.toLowerCase())) {
        channel.userCount = channel.users.size;
      }
    }
  }

  private handleNickChange(oldNick: string, newNick: string): void {
    const user = this.users.get(oldNick.toLowerCase());
    if (user) {
      user.nick = newNick;
      user.lastSeen = Date.now();
      
      // Update the map key
      this.users.delete(oldNick.toLowerCase());
      this.users.set(newNick.toLowerCase(), user);

      // Update channel user maps
      for (const channel of this.channels.values()) {
        const channelUser = channel.users.get(oldNick.toLowerCase());
        if (channelUser) {
          channelUser.nick = newNick;
          channel.users.delete(oldNick.toLowerCase());
          channel.users.set(newNick.toLowerCase(), channelUser);
        }
      }
    }
  }

  private handleNamesResponse(channelName: string, nicks: Record<string, string>): void {
    let channel = this.channels.get(channelName.toLowerCase());
    if (!channel) {
      channel = this.createChannelInfo(channelName);
      this.channels.set(channelName.toLowerCase(), channel);
    }

    // Clear existing users and rebuild
    channel.users.clear();
    
    for (const [nick, modes] of Object.entries(nicks)) {
      const channelUser: IRCChannelUser = {
        nick,
        modes: modes.split(''),
        isOperator: modes.includes('@'),
        isVoiced: modes.includes('+'),
        isHalfOperator: modes.includes('%'),
        joinTime: Date.now() // We don't know the actual join time
      };
      
      channel.users.set(nick.toLowerCase(), channelUser);

      // Update or create user info
      let user = this.users.get(nick.toLowerCase());
      if (!user) {
        user = this.createUserInfo(nick);
        this.users.set(nick.toLowerCase(), user);
      }

      if (!user.channels.includes(channelName)) {
        user.channels.push(channelName);
      }
      user.lastSeen = Date.now();

      // Update user modes based on channel modes
      user.isOperator = user.isOperator || channelUser.isOperator;
      user.isVoiced = user.isVoiced || channelUser.isVoiced;

      // Request detailed info for users we don't know much about
      if (!user.hostname) {
        this.requestUserInfo(nick);
      }
    }

    channel.userCount = channel.users.size;
    logger.debug(`Updated channel ${channelName} with ${channel.userCount} users`);
  }

  private handleTopicChange(channelName: string, topic: string, nick?: string): void {
    let channel = this.channels.get(channelName.toLowerCase());
    if (!channel) {
      channel = this.createChannelInfo(channelName);
      this.channels.set(channelName.toLowerCase(), channel);
    }

    channel.topic = topic;
    channel.topicSetBy = nick;
    channel.topicSetAt = Date.now();
  }

  private handleModeChange(channelName: string, by: string, mode: string, argument?: string, adding?: boolean): void {
    const channel = this.channels.get(channelName.toLowerCase());
    if (!channel) return;

    // Handle user mode changes
    if (argument && channel.users.has(argument.toLowerCase())) {
      const channelUser = channel.users.get(argument.toLowerCase())!;
      
      if (adding) {
        if (!channelUser.modes.includes(mode)) {
          channelUser.modes.push(mode);
        }
      } else {
        channelUser.modes = channelUser.modes.filter(m => m !== mode);
      }

      // Update convenience flags
      channelUser.isOperator = channelUser.modes.includes('@') || channelUser.modes.includes('o');
      channelUser.isVoiced = channelUser.modes.includes('+') || channelUser.modes.includes('v');
      channelUser.isHalfOperator = channelUser.modes.includes('%') || channelUser.modes.includes('h');

      // Update user's global info
      const user = this.users.get(argument.toLowerCase());
      if (user) {
        user.isOperator = user.isOperator || channelUser.isOperator;
        user.isVoiced = user.isVoiced || channelUser.isVoiced;
      }
    }

    // Handle channel mode changes
    if (adding) {
      if (!channel.modes.includes(mode)) {
        channel.modes.push(mode);
      }
    } else {
      channel.modes = channel.modes.filter(m => m !== mode);
    }
  }

  private createUserInfo(nick: string): IRCUserInfo {
    return {
      nick,
      channels: [],
      modes: [],
      isOperator: false,
      isVoiced: false,
      isAway: false,
      lastSeen: Date.now(),
      isSecure: false
    };
  }

  private createChannelInfo(name: string): IRCChannelInfo {
    return {
      name,
      modes: [],
      userCount: 0,
      users: new Map()
    };
  }

  private requestUserInfo(nick: string): void {
    // Skip WHOIS requests if disabled in config
    if (!this.enableWhois) {
      return;
    }

    const key = nick.toLowerCase();

    // Avoid spamming WHOIS requests
    if (this.pendingWhoisRequests.has(key)) {
      return;
    }

    // Use the queue instead of direct whois() calls
    // The queue prevents flood kicks by rate-limiting and waiting for responses
    this.pendingWhoisRequests.add(key);
    this.whoisQueue.add(nick);
    logger.debug(`Added ${nick} to WHOIS queue`);
  }

  // Public API methods

  /**
   * Get information about a specific user
   */
  public getUserInfo(nick: string): IRCUserInfo | undefined {
    const user = this.users.get(nick.toLowerCase());
    if (user && (!user.hostname || Date.now() - user.lastSeen > 300000)) { // Refresh if stale (5 minutes)
      this.requestUserInfo(nick);
    }
    return user;
  }

  /**
   * Get all users in a channel
   */
  public getChannelUsers(channelName: string): IRCChannelUser[] {
    const channel = this.channels.get(channelName.toLowerCase());
    return channel ? Array.from(channel.users.values()) : [];
  }

  /**
   * Get channel information
   */
  public getChannelInfo(channelName: string): IRCChannelInfo | undefined {
    return this.channels.get(channelName.toLowerCase());
  }

  /**
   * Get all tracked users
   */
  public getAllUsers(): IRCUserInfo[] {
    return Array.from(this.users.values());
  }

  /**
   * Get all tracked channels
   */
  public getAllChannels(): IRCChannelInfo[] {
    return Array.from(this.channels.values());
  }

  /**
   * Search users by various criteria
   */
  public searchUsers(query: {
    nick?: string;
    hostname?: string;
    realname?: string;
    channel?: string;
    isOperator?: boolean;
    isSecure?: boolean;
  }): IRCUserInfo[] {
    return this.getAllUsers().filter(user => {
      if (query.nick && !user.nick.toLowerCase().includes(query.nick.toLowerCase())) return false;
      if (query.hostname && (!user.hostname || !user.hostname.toLowerCase().includes(query.hostname.toLowerCase()))) return false;
      if (query.realname && (!user.realname || !user.realname.toLowerCase().includes(query.realname.toLowerCase()))) return false;
      if (query.channel && !user.channels.some(ch => ch.toLowerCase() === query.channel!.toLowerCase())) return false;
      if (query.isOperator !== undefined && user.isOperator !== query.isOperator) return false;
      if (query.isSecure !== undefined && user.isSecure !== query.isSecure) return false;
      return true;
    });
  }

  /**
   * Get server information
   */
  public getServerInfo(): IRCServerInfo {
    return { ...this.serverInfo };
  }

  /**
   * Execute WHO command to find users matching a pattern.
   * Resolves on RPL_ENDOFWHO; rejects after 30 seconds without one.
   */
  public async whoQuery(pattern: string): Promise<IRCUserInfo[]> {
    return new Promise((resolve, reject) => {
      const request: PendingWhoRequest = {
        pattern,
        resolve,
        users: [],
        timeout: setTimeout(() => {
          this.removePending(this.pendingWhoRequests, request);
          reject(new Error(`WHO query timeout for pattern: ${pattern}`));
        }, 30000),
      };
      this.pendingWhoRequests.push(request);

      this.ircClient.send('WHO', pattern);
      logger.debug(`Sent WHO command for pattern: ${pattern}`);
    });
  }

  /**
   * Execute LIST command to discover channels.
   * Resolves on RPL_LISTEND; rejects after 60 seconds without one.
   */
  public async listChannels(pattern?: string): Promise<IRCChannelListItem[]> {
    return new Promise((resolve, reject) => {
      const MAX_CHANNELS_TO_STORE = 10000; // Safety limit to prevent memory exhaustion

      const request: PendingListRequest = {
        resolve,
        channels: [],
        maxChannels: MAX_CHANNELS_TO_STORE,
        truncated: false,
        timeout: setTimeout(() => {
          this.removePending(this.pendingListRequests, request);
          reject(new Error(`LIST query timeout${pattern ? ` for pattern: ${pattern}` : ''}`));
        }, 60000), // LIST can be slow on large networks
      };
      this.pendingListRequests.push(request);

      if (pattern) {
        this.ircClient.send('LIST', pattern);
        logger.debug(`Sent LIST command for pattern: ${pattern}`);
      } else {
        logger.warn('Executing LIST command without a pattern. This can be memory-intensive on large networks.');
        this.ircClient.send('LIST');
      }
    });
  }

  /** Remove a timed-out request from its queue so later replies are not attributed to it. */
  private removePending<T>(queue: T[], request: T): void {
    const index = queue.indexOf(request);
    if (index !== -1) queue.splice(index, 1);
  }

  /**
   * Force refresh user information
   */
  public refreshUserInfo(nick: string): void {
    this.requestUserInfo(nick);
  }

  /**
   * Get statistics
   */
  public getStats(): {
    totalUsers: number;
    totalChannels: number;
    usersWithFullInfo: number;
    operatorCount: number;
    secureUsers: number;
  } {
    const users = this.getAllUsers();
    return {
      totalUsers: users.length,
      totalChannels: this.channels.size,
      usersWithFullInfo: users.filter(u => u.hostname && u.username).length,
      operatorCount: users.filter(u => u.isOperator).length,
      secureUsers: users.filter(u => u.isSecure).length
    };
  }

  /**
   * Clean up stale user data
   */
  public cleanup(): void {
    const now = Date.now();
    const staleThreshold = 24 * 60 * 60 * 1000; // 24 hours

    for (const [key, user] of this.users.entries()) {
      if (user.channels.length === 0 && now - user.lastSeen > staleThreshold) {
        this.users.delete(key);
      }
    }

    // Clear pending requests
    for (const timeout of this.userInfoRequests.values()) {
      clearTimeout(timeout);
    }
    this.userInfoRequests.clear();
    this.pendingWhoisRequests.clear();

    logger.debug('Cleaned up stale user data');
  }
}