import { describe, expect, it } from 'vitest';
import type { Guild, GuildMember } from 'discord.js';
import { MentionDetector } from '../lib/mention-detector';

/** Build a minimal GuildMember double: only the fields MentionDetector reads. */
const member = (id: string, username: string, displayName = username): GuildMember =>
  ({ id, user: { username }, displayName, toString: () => `<@${id}>` }) as unknown as GuildMember;

const alice = member('1', 'alice');
const bob = member('2', 'bob', 'Bobby');
const al = member('3', 'al');
const members = [alice, bob, al];
const guild = { members: { cache: new Map(members.map(m => [m.id, m])) } } as unknown as Guild;

/** Run detection as the bot does (an IRC author unrelated to the members). */
const detect = (detector: MentionDetector, text: string, author = 'ircuser') =>
  detector.detectMentions(text, guild, author, [...members]);

describe('MentionDetector', () => {
  describe('IRC addressing', () => {
    it.each([
      ['alice: are you there?', '<@1> are you there?'],
      ['alice, are you there?', '<@1> are you there?'],
      ['ALICE: case-insensitive by default', '<@1> case-insensitive by default'],
      ['  alice: leading whitespace kept', '  <@1> leading whitespace kept'],
      ['alice:', '<@1>'],
      ['Bobby: display names too', '<@2> display names too'],
    ])('mentions %j', (text, expected) => {
      const result = detect(new MentionDetector(), text);
      expect(result.textWithMentions).toBe(expected);
      expect(result.mentionedUsers).toHaveLength(1);
    });

    it('keeps the default suffix exclusions away from the start of the message', () => {
      expect(detect(new MentionDetector(), 'Hi there alice, how goes?').textWithMentions)
        .toBe('Hi there alice, how goes?');
      expect(detect(new MentionDetector(), 'ok alice: later').textWithMentions)
        .toBe('ok alice: later');
    });

    it('requires whitespace or end of message after the delimiter', () => {
      expect(detect(new MentionDetector(), 'alice:smile: hi').textWithMentions).toBe('alice:smile: hi');
      expect(detect(new MentionDetector(), 'al,ice hi').textWithMentions).toBe('al,ice hi');
    });

    it('prefers the longest name and does not partially address', () => {
      const result = detect(new MentionDetector(), 'alice: hi al');
      expect(result.textWithMentions).toBe('<@1> hi <@3>');
    });

    it('does not let the author address themselves', () => {
      expect(detect(new MentionDetector(), 'alice: note to self', 'Alice').textWithMentions)
        .toBe('alice: note to self');
    });

    it('respects case sensitivity and maxLength', () => {
      expect(detect(new MentionDetector({ caseSensitive: true }), 'ALICE: hi').textWithMentions)
        .toBe('ALICE: hi');
      expect(detect(new MentionDetector({ maxLength: 4 }), 'alice: hi').textWithMentions)
        .toBe('alice: hi');
    });

    it('is reported by wouldMention', () => {
      const detector = new MentionDetector();
      expect(detector.wouldMention('alice: hi', 'alice', 'ircuser')).toBe(true);
      expect(detector.wouldMention('hi alice, ok', 'alice', 'ircuser')).toBe(false);
    });
  });

  describe('@name', () => {
    it.each([
      ['@alice hi', '<@1> hi'],
      ['hey @alice, you there?', 'hey <@1>, you there?'],
      ['thanks @ALICE!', 'thanks <@1>!'],
      ['@alice: hi', '<@1>: hi'],
      ['(cc @Bobby)', '(cc <@2>)'],
    ])('mentions %j', (text, expected) => {
      const result = detect(new MentionDetector(), text);
      expect(result.textWithMentions).toBe(expected);
      expect(result.mentionedUsers).toHaveLength(1);
    });

    it('does not treat email addresses or longer names as an @mention', () => {
      const detector = new MentionDetector();
      expect(detect(detector, 'mail jo@alice.example').textWithMentions).toBe('mail jo@alice.example');
      // @alice is alice, not al
      expect(detect(detector, '@alice hi').mentionedUsers.map((m) => m.id)).toEqual(['1']);
      expect(detect(detector, '@alicex hi').mentionedUsers).toHaveLength(0);
    });

    it('does not let the author @mention themselves', () => {
      expect(detect(new MentionDetector(), '@alice hi', 'alice').textWithMentions).toBe('@alice hi');
    });
  });

  describe('mid-message matching (unchanged behaviour)', () => {
    it('mentions a whole word and only its first occurrence', () => {
      expect(detect(new MentionDetector(), 'ping alice and alice').textWithMentions)
        .toBe('ping <@1> and alice');
    });

    it('honours word boundaries and excluded prefixes', () => {
      const detector = new MentionDetector();
      expect(detect(detector, 'malice aforethought').textWithMentions).toBe('malice aforethought');
      expect(detect(detector, 'see /alice and #alice').textWithMentions).toBe('see /alice and #alice');
    });

    it('allows partial matches when configured', () => {
      const detector = new MentionDetector({ requireWordBoundary: false, allowPartialMatches: true });
      expect(detect(detector, 'malice aforethought').textWithMentions).toBe('m<@1> aforethought');
    });

    it('applies config changes to already-compiled names', () => {
      const detector = new MentionDetector();
      expect(detect(detector, 'hi alice').mentionedUsers).toHaveLength(1);
      detector.updateConfig({ caseSensitive: true });
      expect(detect(detector, 'hi ALICE').mentionedUsers).toHaveLength(0);
      detector.updateConfig({ enabled: false });
      expect(detect(detector, 'hi alice').mentionedUsers).toHaveLength(0);
    });

    it('does not reorder the caller-supplied member array', () => {
      const list = [al, alice, bob];
      new MentionDetector().detectMentions('hi alice', guild, 'ircuser', list);
      expect(list).toEqual([al, alice, bob]);
    });
  });
});
