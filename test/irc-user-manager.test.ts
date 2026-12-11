import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// irc-upd's own line parser, so the tests feed exactly the message shape its 'raw' event emits
import parseMessage from 'irc-upd/lib/parse_message';
import { IRCUserManager, IrcRawMessage } from '../lib/irc-user-manager';

/**
 * Minimal irc-upd Client double: an EventEmitter that records outgoing commands.
 * irc-upd ships no types, so IRCUserManager accepts it without a cast.
 */
class FakeIrcClient extends EventEmitter {
  send = vi.fn();
  whois = vi.fn();
}

const SERVER = 'irc.example.net';

describe('IRCUserManager raw numeric handling', () => {
  let client: FakeIrcClient;
  let manager: IRCUserManager;

  /** Parse a server line with irc-upd and deliver it the way the client does. */
  const receive = (line: string): IrcRawMessage => {
    const message = parseMessage(line, false) as IrcRawMessage;
    client.emit('raw', message);
    return message;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    client = new FakeIrcClient();
    manager = new IRCUserManager(client);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('receives symbolic command names from irc-upd (the reason rawCommand is used)', () => {
    const message = receive(`:${SERVER} 311 bridge alice ~alice host.example * :Alice A`);
    expect(message.command).toBe('rpl_whoisuser');
    expect(message.rawCommand).toBe('311');
  });

  it('records the server name from RPL_WELCOME', () => {
    receive(`:${SERVER} 001 bridge :Welcome to the network bridge!b@h`);
    expect(manager.getServerInfo().name).toBe(SERVER);
  });

  it('parses RPL_ISUPPORT tokens and PREFIX, skipping the trailing text', () => {
    receive(`:${SERVER} 005 bridge NETWORK=Example PREFIX=(qov)~@+ CHANMODES=b,k,l,imnt EXCEPTS :are supported by this server`);
    const info = manager.getServerInfo();
    expect(info.supportedFeatures.get('NETWORK')).toBe('Example');
    expect(info.supportedFeatures.get('EXCEPTS')).toBe(true);
    expect(info.supportedFeatures.has('are supported by this server')).toBe(false);
    expect(Object.fromEntries(info.prefixes)).toEqual({ '~': 'q', '@': 'o', '+': 'v' });
    expect(info.channelModes).toEqual(['b', 'k', 'l', 'imnt']);
  });

  it('parses a full WHOIS reply and clears the pending request on RPL_ENDOFWHOIS', () => {
    manager = new IRCUserManager((client = new FakeIrcClient()), { enableWhois: true });
    client.emit('join', '#chan', 'alice');
    const pending = (manager as unknown as { pendingWhoisRequests: Set<string> }).pendingWhoisRequests;
    expect(pending.has('alice')).toBe(true);

    receive(`:${SERVER} 311 bridge alice ~alice host.example * :Alice A`);
    receive(`:${SERVER} 312 bridge alice ${SERVER} :Example server`);
    receive(`:${SERVER} 313 bridge alice :is an IRC operator`);
    receive(`:${SERVER} 317 bridge alice 42 1700000000 :seconds idle, signon time`);
    receive(`:${SERVER} 319 bridge alice :@#chan +#other `);
    receive(`:${SERVER} 330 bridge alice aliceacct :is logged in as`);
    receive(`:${SERVER} 671 bridge alice :is using a secure connection`);
    receive(`:${SERVER} 318 bridge alice :End of /WHOIS list.`);

    expect(manager.getUserInfo('alice')).toMatchObject({
      nick: 'alice',
      username: '~alice',
      hostname: 'host.example',
      realname: 'Alice A',
      server: SERVER,
      isOperator: true,
      idleTime: 42,
      signonTime: 1700000000 * 1000,
      channels: ['#chan', '#other'],
      account: 'aliceacct',
      isSecure: true,
    });
    expect(pending.has('alice')).toBe(false);
  });

  it('resolves a WHO query on RPL_ENDOFWHO with parsed replies', async () => {
    const timersBefore = vi.getTimerCount();
    const query = manager.whoQuery('#chan');
    expect(client.send).toHaveBeenCalledWith('WHO', '#chan');

    receive(`:${SERVER} 352 bridge #chan ~alice host.a ${SERVER} alice H@ :0 Alice A`);
    receive(`:${SERVER} 352 bridge #chan bob host.b ${SERVER} bob G* :3 Bob`);
    // Servers may echo the mask in a different case
    receive(`:${SERVER} 315 bridge #Chan :End of /WHO list.`);

    const users = await query;
    expect(users.map(u => u.nick)).toEqual(['alice', 'bob']);
    expect(users[0]).toMatchObject({ username: '~alice', hostname: 'host.a', server: SERVER, realname: 'Alice A', isAway: false, isOperator: false });
    expect(users[1]).toMatchObject({ realname: 'Bob', isAway: true, isOperator: true });
    // The timeout timer was cleared, so the query ended on the END numeric, not by timeout
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it('keeps concurrent WHO queries apart by reply order', async () => {
    const first = manager.whoQuery('alice');
    const second = manager.whoQuery('bob');

    receive(`:${SERVER} 352 bridge * ~alice host.a ${SERVER} alice H :0 Alice`);
    receive(`:${SERVER} 315 bridge alice :End of /WHO list.`);
    receive(`:${SERVER} 352 bridge * bob host.b ${SERVER} bob H :0 Bob`);
    receive(`:${SERVER} 315 bridge bob :End of /WHO list.`);

    expect((await first).map(u => u.nick)).toEqual(['alice']);
    expect((await second).map(u => u.nick)).toEqual(['bob']);
  });

  it('still rejects a WHO query that never gets RPL_ENDOFWHO', async () => {
    const query = manager.whoQuery('nobody');
    // Attach a handler before the timer fires so the rejection is never unhandled
    const outcome = query.catch((error: unknown) => error);
    vi.advanceTimersByTime(30000);
    expect(await outcome).toEqual(new Error('WHO query timeout for pattern: nobody'));
  });

  it('resolves a LIST query on RPL_LISTEND, including channels without a topic', async () => {
    const timersBefore = vi.getTimerCount();
    const query = manager.listChannels('#c*');
    expect(client.send).toHaveBeenCalledWith('LIST', '#c*');

    receive(`:${SERVER} 321 bridge Channel :Users  Name`);
    receive(`:${SERVER} 322 bridge #chan 12 :[+nt] Chat about things`);
    receive(`:${SERVER} 322 bridge #quiet 1 :`);
    receive(`:${SERVER} 323 bridge :End of /LIST`);

    expect(await query).toEqual([
      { name: '#chan', userCount: 12, topic: '[+nt] Chat about things' },
      { name: '#quiet', userCount: 1, topic: undefined },
    ]);
    // The timeout timer was cleared, so the query ended on the END numeric, not by timeout
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it('does not rebuild a channel from a partial RPL_NAMREPLY chunk', () => {
    // irc-upd emits the complete list as a 'names' event on RPL_ENDOFNAMES
    client.emit('names', '#chan', { alice: '@', bob: '', carol: '+' });
    receive(`:${SERVER} 353 bridge = #chan :@alice`);
    receive(`:${SERVER} 366 bridge #chan :End of /NAMES list.`);

    const nicks = manager.getChannelUsers('#chan').map(u => u.nick).sort();
    expect(nicks).toEqual(['alice', 'bob', 'carol']);
  });
});
