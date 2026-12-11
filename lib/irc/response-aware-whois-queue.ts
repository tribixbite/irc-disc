import { EventEmitter } from 'events';
import { logger } from '../logger';

// IRC client interface with whois method
interface IRCClientWithWhois extends EventEmitter {
  whois(nick: string): void;
}

/**
 * Response-aware WHOIS queue that prevents IRC server flood kicks
 *
 * Instead of sending WHOIS requests as fast as possible, this queue:
 * 1. Sends one WHOIS request at a time
 * 2. Waits for the RPL_ENDOFWHOIS (318) response before sending the next
 * 3. Includes a timeout fallback to prevent queue stalling
 *
 * This prevents "Excess Flood" kicks when joining channels with many users.
 */
export class ResponseAwareWhoisQueue {
  private queue: string[] = [];
  private isProcessing = false;
  private ircClient: IRCClientWithWhois;
  private timeoutMs: number;

  constructor(ircClient: IRCClientWithWhois, timeoutMs: number = 5000) {
    this.ircClient = ircClient;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Add a nickname to the WHOIS queue
   * Prevents duplicate requests for the same nick
   */
  public add(nick: string): void {
    if (!nick || typeof nick !== 'string') {
      logger.warn('Invalid nick provided to WHOIS queue:', nick);
      return;
    }

    // Avoid duplicates in queue
    if (!this.queue.includes(nick)) {
      this.queue.push(nick);
      logger.debug(`Added ${nick} to WHOIS queue (length: ${this.queue.length})`);

      // Start processing if not already running
      if (!this.isProcessing) {
        void this.process();
      }
    }
  }

  /**
   * Get current queue length
   */
  public getQueueLength(): number {
    return this.queue.length;
  }

  /**
   * Check if queue is currently processing
   */
  public isActive(): boolean {
    return this.isProcessing;
  }

  /**
   * Process the queue one item at a time
   */
  private async process(): Promise<void> {
    if (this.isProcessing || this.queue.length === 0) {
      return;
    }

    this.isProcessing = true;

    const nick = this.queue.shift();
    if (!nick) {
      this.isProcessing = false;
      return;
    }

    try {
      // Wait for the WHOIS response with timeout
      await this.waitForWhoisResponse(nick);
      logger.debug(`Successfully received WHOIS for ${nick}`);
    } catch (error) {
      // Timeout or error - skip and continue
      logger.warn(`WHOIS for ${nick} failed or timed out:`, error);
      // Don't re-queue failed requests - just move on
    } finally {
      this.isProcessing = false;

      // Process next item immediately if queue is not empty
      if (this.queue.length > 0) {
        void this.process();
      }
    }
  }

  /**
   * Wait for RPL_ENDOFWHOIS (318) for a specific nick.
   *
   * irc-upd emits no per-numeric event for 318 (it folds WHOIS lines into a `whois` event
   * that WHO replies also trigger), so the numeric is matched on the `raw` event's
   * `rawCommand`. Servers also send 318 after ERR_NOSUCHNICK, so unknown nicks end promptly.
   */
  private async waitForWhoisResponse(nick: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Timeout - cleanup listener and reject
        this.ircClient.removeListener('raw', listener);
        reject(new Error(`Timeout: Did not receive WHOIS response for ${nick} within ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      const listener = (message: { rawCommand?: string; args?: string[] }) => {
        // RPL_ENDOFWHOIS format: :server 318 <our_nick> <target_nick> :End of /WHOIS list.
        // args[1] is the target nick; servers may echo it with different case.
        if (message.rawCommand !== '318') return;
        const responseNick = message.args?.[1];

        if (responseNick !== undefined && responseNick.toLowerCase() === nick.toLowerCase()) {
          clearTimeout(timer);
          this.ircClient.removeListener('raw', listener);
          resolve();
        }
      };

      // Attach listener before sending request
      this.ircClient.on('raw', listener);

      // Send the WHOIS request
      try {
        // Send WHOIS request
        this.ircClient.whois(nick);
      } catch (error) {
        // Failed to send WHOIS - cleanup and reject
        clearTimeout(timer);
        this.ircClient.removeListener('raw', listener);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Clear the queue (useful for shutdown/cleanup)
   */
  public clear(): void {
    const cleared = this.queue.length;
    this.queue = [];
    if (cleared > 0) {
      logger.info(`Cleared ${cleared} pending WHOIS requests from queue`);
    }
  }

  /**
   * Get queue statistics for monitoring
   */
  public getStats(): { queueLength: number; isProcessing: boolean } {
    return {
      queueLength: this.queue.length,
      isProcessing: this.isProcessing
    };
  }
}
