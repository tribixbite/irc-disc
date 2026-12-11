import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// irc-upd's own line parser, so the queue sees exactly the shape of its 'raw' event
import parseMessage from 'irc-upd/lib/parse_message';
import { ResponseAwareWhoisQueue } from '../lib/irc/response-aware-whois-queue';

/** IRC client stub: records WHOIS requests; tests feed server lines as irc-upd 'raw' events. */
class StubClient extends EventEmitter {
  sent: string[] = [];
  whois(nick: string): void {
    this.sent.push(nick);
  }
  /** Emit a server line in the exact shape irc-upd gives 'raw' listeners. */
  serverLine(line: string): void {
    this.emit('raw', parseMessage(line));
  }
}

describe('ResponseAwareWhoisQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the next WHOIS as soon as RPL_ENDOFWHOIS (318) arrives, not after the timeout', async () => {
    const client = new StubClient();
    const queue = new ResponseAwareWhoisQueue(client, 5000);

    queue.add('alice');
    queue.add('bob');
    expect(client.sent).toEqual(['alice']);

    // Other numerics and other nicks' 318 must not advance the queue
    client.serverLine(':irc.example 311 bridge alice ~a host * :Alice');
    client.serverLine(':irc.example 318 bridge carol :End of /WHOIS list.');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.sent).toEqual(['alice']);

    // Server echoes the nick with different case
    client.serverLine(':irc.example 318 bridge Alice :End of /WHOIS list.');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.sent).toEqual(['alice', 'bob']);
    expect(client.listenerCount('raw')).toBe(1);
  });

  it('falls back to the timeout when no 318 arrives and removes its listener', async () => {
    const client = new StubClient();
    const queue = new ResponseAwareWhoisQueue(client, 5000);

    queue.add('ghost');
    queue.add('next');
    await vi.advanceTimersByTimeAsync(4999);
    expect(client.sent).toEqual(['ghost']);

    await vi.advanceTimersByTimeAsync(1);
    expect(client.sent).toEqual(['ghost', 'next']);
    expect(client.listenerCount('raw')).toBe(1);
  });
});
