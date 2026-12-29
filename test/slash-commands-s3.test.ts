import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Record every command sent through the mocked S3 client
const { sent, sendImpl } = vi.hoisted(() => ({
  sent: [] as Array<{ type: string; input: Record<string, unknown> }>,
  sendImpl: { current: async (_command: { type: string; input: Record<string, unknown> }): Promise<unknown> => Promise.resolve({}) },
}));

vi.mock('@aws-sdk/client-s3', () => {
  const command = (type: string) =>
    class {
      type = type;
      constructor(public input: Record<string, unknown>) {}
    };
  return {
    S3Client: class {
      async send(cmd: { type: string; input: Record<string, unknown> }) {
        sent.push(cmd);
        return sendImpl.current(cmd);
      }
    },
    PutObjectCommand: command('put'),
    DeleteObjectCommand: command('delete'),
    ListObjectsV2Command: command('list'),
    HeadObjectCommand: command('head'),
    CopyObjectCommand: command('copy'),
    GetObjectCommand: command('get'),
  };
});

vi.mock('../lib/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { Collection } from 'discord.js';
import {
  activeDeleteConfirmations, handleButtonInteraction, handleContextMenuCommand, joinWithinLimit, pmCommand, s3Command, s3ListSessions,
} from '../lib/slash-commands';
import type Bot from '../lib/bot';
import type { S3Config } from '../lib/persistence';

const GUILD = 'guild-1';

const s3Config: S3Config = {
  guildId: GUILD,
  bucket: 'b',
  region: 'us-east-1',
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'secret',
  keyPrefix: 'g1',
  forcePathStyle: false,
  maxFileSizeMb: 10,
  autoShareToIRC: false,
  allowHtml: false,
  createdAt: 0,
  updatedAt: 0,
};

/** Bot stub with just what the S3 and PM commands touch. */
function makeBot(overrides: Record<string, unknown> = {}) {
  const persistence = {
    getS3Config: vi.fn().mockResolvedValue(s3Config),
    saveS3Config: vi.fn().mockResolvedValue(undefined),
    cleanup: vi.fn().mockResolvedValue(undefined),
    deletePMThread: vi.fn().mockResolvedValue(undefined),
  };
  return {
    persistence,
    getBridgedGuildIds: vi.fn().mockResolvedValue(new Set([GUILD])),
    metrics: { recordCommand: vi.fn() },
    s3KeyStore: { getOrCreate: vi.fn().mockResolvedValue(Buffer.alloc(32)), filePath: undefined },
    pmThreads: new Map<string, string>(),
    discord: { channels: { fetch: vi.fn().mockResolvedValue(null) } },
    ircClient: { say: vi.fn() },
    channelMapping: {},
    ...overrides,
  };
}

interface FakeInteractionOptions {
  group?: string | null;
  subcommand: string;
  strings?: Record<string, string>;
  booleans?: Record<string, boolean>;
  attachment?: { name: string; size: number; url: string; contentType?: string };
  userId?: string;
  admin?: boolean;
}

/**
 * Minimal CommandInteraction: tracks deferred/replied like discord.js does and records
 * the order of acknowledgement calls in `calls`.
 */
function makeInteraction(opts: FakeInteractionOptions) {
  const calls: string[] = [];
  const interaction = {
    guildId: GUILD,
    commandName: 's3',
    user: { id: opts.userId ?? 'user-1', username: 'alice', tag: 'alice#0001' },
    channel: { id: 'chan-1' },
    memberPermissions: { has: () => opts.admin ?? true },
    deferred: false,
    replied: false,
    options: {
      data: [],
      getSubcommandGroup: () => opts.group ?? null,
      getSubcommand: () => opts.subcommand,
      getString: (name: string) => opts.strings?.[name] ?? null,
      getInteger: () => null,
      getBoolean: (name: string) => opts.booleans?.[name] ?? null,
      getChannel: () => null,
      getAttachment: () => opts.attachment,
    },
    deferReply: vi.fn(async () => {
      calls.push('deferReply');
      interaction.deferred = true;
      return Promise.resolve();
    }),
    reply: vi.fn(async () => {
      calls.push('reply');
      interaction.replied = true;
      return Promise.resolve();
    }),
    editReply: vi.fn(async () => {
      calls.push('editReply');
      return Promise.resolve();
    }),
    followUp: vi.fn(async () => Promise.resolve()),
  };
  return { interaction, calls };
}

/** First argument of the most recent call to a mock. */
function lastArg<T>(fn: { mock: { calls: unknown[][] } }): T {
  return fn.mock.calls.at(-1)?.[0] as T;
}

/** Text content of the last editReply call. */
function lastEdit(interaction: { editReply: { mock: { calls: unknown[][] } } }): string {
  return lastArg<{ content?: string } | undefined>(interaction.editReply)?.content ?? '';
}

describe('/s3 command', () => {
  beforeEach(() => {
    sent.length = 0;
    sendImpl.current = async () => Promise.resolve({});
    vi.stubGlobal('fetch', vi.fn(async () => Promise.resolve(new Response('data'))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defers before reading (and decrypting) the guild config', async () => {
    const bot = makeBot();
    const order: string[] = [];
    bot.persistence.getS3Config.mockImplementation(async () => {
      order.push('getS3Config');
      return Promise.resolve(s3Config);
    });
    const { interaction, calls } = makeInteraction({ group: 'files', subcommand: 'list' });
    interaction.deferReply.mockImplementation(async () => {
      order.push('deferReply');
      calls.push('deferReply');
      interaction.deferred = true;
      return Promise.resolve();
    });

    await s3Command.execute(interaction as never, bot as unknown as Bot);

    expect(order).toEqual(['deferReply', 'getS3Config']);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('refuses non-admins without deferring', async () => {
    const bot = makeBot();
    const { interaction } = makeInteraction({ group: 'files', subcommand: 'list', admin: false });
    await s3Command.execute(interaction as never, bot as unknown as Bot);
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(bot.persistence.getS3Config).not.toHaveBeenCalled();
  });

  it('edits the deferred reply when a handler throws', async () => {
    const bot = makeBot();
    bot.persistence.getS3Config.mockRejectedValue(new Error('decrypt failed'));
    const { interaction } = makeInteraction({ group: 'files', subcommand: 'list' });
    await s3Command.execute(interaction as never, bot as unknown as Bot);
    expect(lastEdit(interaction)).toBe('❌ Error: decrypt failed');
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  describe('files upload', () => {
    const attachment = { name: 'cat.png', size: 10, url: 'https://cdn.discordapp.com/cat.png', contentType: 'image/png' };
    // The upload rate limit (5 per 10 min) is per user and module-global: one user per test
    let uploader = 0;
    const upload = (opts: Omit<FakeInteractionOptions, 'subcommand'>) =>
      makeInteraction({ group: 'files', subcommand: 'upload', attachment, userId: `uploader-${++uploader}`, ...opts });

    it('uploads under the prefix and reports the relative key', async () => {
      sendImpl.current = async (cmd) =>
        cmd.type === 'head'
          ? Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
          : Promise.resolve({});
      const { interaction } = upload({ strings: { folder: '/pics/' } });
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);

      expect(sent.map((c) => [c.type, c.input.Key])).toEqual([
        ['head', 'g1/pics/cat.png'],
        ['put', 'g1/pics/cat.png'],
      ]);
      const embed = lastArg<{ embeds: Array<{ fields: Array<{ name: string; value: string }> }> }>(interaction.editReply).embeds[0];
      expect(embed.fields.find((f) => f.name === 'Key')?.value).toBe('pics/cat.png');
    });

    it.each(['part.3mf', 'evil.svg', 'page.html', 'noextension'])('uploads %s as a download', async (name) => {
      sendImpl.current = async (cmd) =>
        cmd.type === 'head'
          ? Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
          : Promise.resolve({});
      const { interaction } = upload({ strings: { name } });
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
      expect(sent.find((c) => c.type === 'put')?.input).toMatchObject({
        Key: `g1/${name}`, ContentType: 'application/octet-stream', ContentDisposition: 'attachment',
      });
    });

    it.each([
      ['folder', '../other-guild'],
      ['folder', 'a\\b'],
      ['name', 'x\u0000.png'],
    ])('rejects unsafe %s %j', async (option, value) => {
      const { interaction } = upload({ strings: { [option]: value } });
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
      expect(lastEdit(interaction)).toMatch(/^❌ Error: The (folder|file name)/);
      expect(sent).toHaveLength(0);
    });

    it('does not overwrite when the existence probe fails with 403', async () => {
      sendImpl.current = async (cmd) =>
        cmd.type === 'head'
          ? Promise.reject(Object.assign(new Error('Forbidden'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } }))
          : Promise.resolve({});
      const { interaction } = upload({});
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
      expect(sent.map((c) => c.type)).toEqual(['head']);
      expect(lastEdit(interaction)).toBe('❌ Error: Forbidden');
    });

    it('overwrite:true replaces an existing object in place without probing', async () => {
      const { interaction } = upload({ booleans: { overwrite: true } });
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
      expect(sent.map((c) => [c.type, c.input.Key])).toEqual([['put', 'g1/cat.png']]);
    });

    it.each(['upload', 'share'])('explains a missing attachment (%s) without touching S3 or the rate limit', async (subcommand) => {
      const userId = `no-file-${subcommand}`;
      const group = subcommand === 'upload' ? 'files' : null;
      // More attempts than the 5-per-10-minutes limit: none of them may count
      for (let i = 0; i < 6; i++) {
        const { interaction } = makeInteraction({ group, subcommand, userId });
        await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
        expect(lastEdit(interaction)).toMatch(/^❌ \*\*No file received\*\*.*Upload to S3/s);
      }
      expect(sent).toHaveLength(0);
      expect(fetch).not.toHaveBeenCalled();

      const { interaction } = makeInteraction({ group, subcommand, userId, attachment, booleans: { overwrite: true } });
      // share posts its embed to the current channel
      Object.assign(interaction.channel, { send: vi.fn(async () => Promise.resolve()) });
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
      expect(sent.map((c) => c.type)).toContain('put');
    });

    it('renames instead of overwriting an existing object', async () => {
      const { interaction } = upload({});
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
      const put = sent.find((c) => c.type === 'put');
      expect(put?.input.Key).toMatch(/^g1\/cat_\d+\.png$/);
    });
  });

  it.each([
    ['cat.png', 'image/png', true],
    // Discord says image/svg+xml, but the bucket stores .svg as a download
    ['logo.svg', 'application/octet-stream', false],
  ])('share previews %s only if the bucket serves it as an image', async (name, type, preview) => {
    const { interaction } = makeInteraction({
      group: null, subcommand: 'share', booleans: { overwrite: true },
      attachment: { name, size: 10, url: `https://cdn.example/${name}`, contentType: name.endsWith('.svg') ? 'image/svg+xml' : 'image/png' },
    });
    const send = vi.fn(async (_msg: unknown) => Promise.resolve());
    Object.assign(interaction.channel, { send });
    await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
    const embed = (send.mock.calls[0][0] as { embeds: Array<{ image: { url: string } | null; fields: Array<{ name: string; value: string }> }> }).embeds[0];
    expect(embed.fields.find((f) => f.name === 'Type')?.value).toBe(type);
    expect(Boolean(embed.image?.url)).toBe(preview);
  });

  it('files info/delete use listed (relative) keys without doubling the prefix', async () => {
    const { interaction } = makeInteraction({ group: 'files', subcommand: 'info', strings: { key: 'pics/cat.png' } });
    await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
    expect(sent.map((c) => c.input.Key)).toEqual(['g1/pics/cat.png']);
  });

  describe('HTML opt-in', () => {
    const notFound = async (cmd: { type: string }) =>
      cmd.type === 'head'
        ? Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
        : Promise.resolve({});
    const htmlBot = () => {
      const bot = makeBot();
      bot.persistence.getS3Config.mockResolvedValue({ ...s3Config, allowHtml: true });
      return bot;
    };

    it.each(['page.html', 'page.HTM'])('uploads %s as text/html when the guild allows HTML', async (name) => {
      sendImpl.current = notFound;
      const { interaction } = makeInteraction({
        group: 'files', subcommand: 'upload', strings: { name },
        attachment: { name: 'x.bin', size: 10, url: 'https://cdn.example/x', contentType: 'application/octet-stream' },
      });
      await s3Command.execute(interaction as never, htmlBot() as unknown as Bot);
      const put = sent.find((c) => c.type === 'put');
      expect(put?.input).toMatchObject({ Key: `g1/${name}`, ContentType: 'text/html; charset=utf-8' });
    });

    it('still stores SVG as a download with HTML allowed', async () => {
      sendImpl.current = notFound;
      const { interaction } = makeInteraction({
        group: 'files', subcommand: 'upload', strings: { name: 'evil.svg' },
        attachment: { name: 'x', size: 10, url: 'https://cdn.example/x' },
      });
      await s3Command.execute(interaction as never, htmlBot() as unknown as Bot);
      expect(sent.find((c) => c.type === 'put')?.input).toMatchObject({ ContentDisposition: 'attachment' });
    });

    it('allow_html saves the flag without touching the rest of the config', async () => {
      const bot = makeBot();
      const { interaction } = makeInteraction({ group: 'config', subcommand: 'allow_html', booleans: { enabled: true } });
      await s3Command.execute(interaction as never, bot as unknown as Bot);
      expect(bot.persistence.saveS3Config).toHaveBeenCalledWith({ ...s3Config, allowHtml: true, updatedAt: expect.any(Number) });
      expect(lastEdit(interaction)).toMatch(/HTML served as web pages/);
    });

    it('config set keeps the stored allow_html choice', async () => {
      const bot = htmlBot();
      const { interaction } = makeInteraction({
        group: 'config', subcommand: 'set', strings: { bucket: 'b', region: 'us-east-1', access_key_id: 'AKIA', secret_access_key: 's' },
      });
      await s3Command.execute(interaction as never, bot as unknown as Bot);
      expect(bot.persistence.saveS3Config).toHaveBeenCalledWith(expect.objectContaining({ allowHtml: true }));
    });

    it('rename sets Content-Type and public-read from the new name', async () => {
      sendImpl.current = async (cmd) =>
        cmd.type === 'head' && cmd.input.Key === 'g1/page.txt'
          ? Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
          : Promise.resolve({});
      const { interaction } = makeInteraction({ group: 'files', subcommand: 'rename', strings: { old_key: 'page.html', new_key: 'page.txt' } });
      await s3Command.execute(interaction as never, htmlBot() as unknown as Bot);
      expect(sent.find((c) => c.type === 'copy')?.input).toMatchObject({
        CopySource: 'b/g1/page.html', Key: 'g1/page.txt', MetadataDirective: 'REPLACE', ContentType: 'text/plain; charset=utf-8', ACL: 'public-read',
      });
    });
  });

  describe('files rename/delete/info/search on missing or taken keys', () => {
    /** head answers 404 for the given relative keys (under prefix g1/), 200 otherwise */
    const missing = (...keys: string[]) => async (cmd: { type: string; input: Record<string, unknown> }) =>
      cmd.type === 'head' && keys.map((k) => `g1/${k}`).includes(cmd.input.Key as string)
        ? Promise.reject(Object.assign(new Error('UnknownError'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
        : Promise.resolve({});
    const run = async (subcommand: string, strings: Record<string, string>) => {
      const { interaction } = makeInteraction({ group: 'files', subcommand, strings });
      await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
      return interaction;
    };

    it('rename refuses to overwrite an existing file', async () => {
      const interaction = await run('rename', { old_key: 'a.png', new_key: 'b.png' });
      expect(lastEdit(interaction)).toMatch(/b\.png already exists/);
      expect(sent.map((c) => c.type)).toEqual(['head', 'head']);
    });

    it('rename onto the same key does nothing (copy-then-delete would delete the file)', async () => {
      const interaction = await run('rename', { old_key: 'a.png', new_key: 'a.png' });
      expect(lastEdit(interaction)).toMatch(/same as the old key/);
      expect(sent).toHaveLength(0);
    });

    it('rename reports a missing source', async () => {
      sendImpl.current = missing('a.png', 'b.png');
      const interaction = await run('rename', { old_key: 'a.png', new_key: 'b.png' });
      expect(lastEdit(interaction)).toMatch(/File not found: a\.png/);
      expect(sent.some((c) => c.type === 'copy' || c.type === 'delete')).toBe(false);
    });

    it('delete reports a missing file instead of asking to confirm', async () => {
      sendImpl.current = missing('gone.png');
      const interaction = await run('delete', { key: 'gone.png' });
      expect(lastEdit(interaction)).toMatch(/File not found/);
      expect(sent.map((c) => c.type)).toEqual(['head']);
    });

    it('info reports a missing file plainly', async () => {
      sendImpl.current = missing('gone.png');
      const interaction = await run('info', { key: 'gone.png' });
      expect(lastEdit(interaction)).toMatch(/File not found/);
    });

    it('search matches case-insensitively across pages and reports a complete scan', async () => {
      sendImpl.current = async (cmd) => {
        if (cmd.type !== 'list') return Promise.resolve({});
        return Promise.resolve(cmd.input.ContinuationToken
          ? { Contents: [{ Key: 'g1/docs/Agents-Termux.html', Size: 2048 }], IsTruncated: false }
          : { Contents: [{ Key: 'g1/cat.png', Size: 1 }, { Key: 'g1/agents.txt', Size: 1 }], IsTruncated: true, NextContinuationToken: 't2' });
      };
      const interaction = await run('search', { query: 'AGENTS', prefix: 'docs/' });
      const lists = sent.filter((c) => c.type === 'list');
      expect(lists.map((c) => [c.input.Prefix, c.input.ContinuationToken])).toEqual([['g1/docs/', undefined], ['g1/docs/', 't2']]);
      const embed = lastArg<{ embeds: Array<{ fields: Array<{ name: string; value: string }>; footer: { text: string } }> }>(interaction.editReply).embeds[0];
      expect(embed.fields[0].name).toBe('Matches (2)');
      expect(embed.fields[0].value).toContain('`docs/Agents-Termux.html`');
      expect(embed.footer.text).toBe('Searched all 3 files');
    });
  });

  it('files rename to an unknown type stores it as a download', async () => {
    sendImpl.current = async (cmd) =>
      cmd.type === 'head' && cmd.input.Key === 'g1/a.3mf'
        ? Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
        : Promise.resolve({});
    const { interaction } = makeInteraction({ group: 'files', subcommand: 'rename', strings: { old_key: 'a.png', new_key: 'a.3mf' } });
    await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
    expect(sent.find((c) => c.type === 'copy')?.input).toMatchObject({ Key: 'g1/a.3mf', ContentDisposition: 'attachment' });
  });

  describe('config set', () => {
    const base = { bucket: 'b', region: 'us-east-1', access_key_id: 'AKIA', secret_access_key: 's' };

    it.each([
      ['http://s3.example.com', /https/],
      ['https://127.0.0.1:9000', /private/],
      ['https://169.254.169.254', /private/],
      ['https://localhost', /local name/],
    ])('rejects endpoint %s without saving', async (endpoint, message) => {
      const bot = makeBot();
      const { interaction } = makeInteraction({ group: 'config', subcommand: 'set', strings: { ...base, endpoint } });
      await s3Command.execute(interaction as never, bot as unknown as Bot);
      expect(lastEdit(interaction)).toMatch(message);
      expect(bot.persistence.saveS3Config).not.toHaveBeenCalled();
      expect(sent).toHaveLength(0);
    });

    it('rejects an unsafe key prefix without saving', async () => {
      const bot = makeBot();
      const { interaction } = makeInteraction({ group: 'config', subcommand: 'set', strings: { ...base, key_prefix: '../x' } });
      await s3Command.execute(interaction as never, bot as unknown as Bot);
      expect(lastEdit(interaction)).toMatch(/key prefix/);
      expect(bot.persistence.saveS3Config).not.toHaveBeenCalled();
    });

    it('accepts a LAN http endpoint when the operator set allowPrivateS3Endpoints', async () => {
      const bot = makeBot({ allowPrivateS3Endpoints: true });
      const { interaction } = makeInteraction({ group: 'config', subcommand: 'set', strings: { ...base, endpoint: 'http://192.168.1.5:9000' } });
      await s3Command.execute(interaction as never, bot as unknown as Bot);
      expect(bot.persistence.saveS3Config).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'http://192.168.1.5:9000' }));
    });

    it('saves the normalised prefix and folder', async () => {
      const bot = makeBot();
      const { interaction } = makeInteraction({
        group: 'config', subcommand: 'set', strings: { ...base, key_prefix: '/uploads/', default_folder: 'misc/' },
      });
      await s3Command.execute(interaction as never, bot as unknown as Bot);
      expect(bot.persistence.saveS3Config).toHaveBeenCalledWith(expect.objectContaining({ keyPrefix: 'uploads', defaultFolder: 'misc' }));
    });
  });
});

describe('"Upload to S3" message context menu', () => {
  const notFound = async (cmd: { type: string }) =>
    cmd.type === 'head'
      ? Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }))
      : Promise.resolve({});
  let user = 0;

  /** MessageContextMenuInteraction stub whose target message carries `attachments`. */
  function makeMenuInteraction(attachments: unknown) {
    const interaction = {
      guildId: GUILD,
      channelId: 'chan-1',
      commandName: 'Upload to S3',
      user: { id: `menu-user-${++user}`, username: 'alice', tag: 'alice#0001' },
      memberPermissions: { has: () => true },
      deferred: false,
      replied: false,
      targetMessage: { attachments },
      deferReply: vi.fn(async () => {
        interaction.deferred = true;
        return Promise.resolve();
      }),
      reply: vi.fn(async () => Promise.resolve()),
      editReply: vi.fn(async () => Promise.resolve()),
      followUp: vi.fn(async () => Promise.resolve()),
    };
    return interaction;
  }

  beforeEach(() => {
    sent.length = 0;
    sendImpl.current = notFound;
    vi.stubGlobal('fetch', vi.fn(async () => Promise.resolve(new Response('data'))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uploads every attachment of a cached message and lists the URLs', async () => {
    const attachments = new Collection([
      ['1', { name: 'cat.png', url: 'https://cdn.discordapp.com/cat.png', size: 10 }],
      ['2', { name: 'notes.txt', url: 'https://cdn.discordapp.com/notes.txt', size: 10 }],
    ]);
    const interaction = makeMenuInteraction(attachments);
    await handleContextMenuCommand(interaction as never, makeBot() as unknown as Bot);

    expect(sent.filter((c) => c.type === 'put').map((c) => c.input.Key)).toEqual(['g1/cat.png', 'g1/notes.txt']);
    const content = lastEdit(interaction);
    expect(content).toMatch(/✅ `cat\.png`\nhttps:\/\/.*cat\.png/);
    expect(content).toMatch(/✅ `notes\.txt`/);
  });

  it('reads the raw API payload of an uncached message', async () => {
    const interaction = makeMenuInteraction([{ filename: 'cat.png', url: 'https://cdn.discordapp.com/cat.png', size: 10 }]);
    await handleContextMenuCommand(interaction as never, makeBot() as unknown as Bot);
    expect(sent.filter((c) => c.type === 'put').map((c) => c.input.Key)).toEqual(['g1/cat.png']);
  });

  it('reports each file separately: a refused file does not stop the others', async () => {
    const interaction = makeMenuInteraction([
      { filename: 'huge.3mf', url: 'https://cdn.discordapp.com/huge.3mf', size: 50 * 1024 * 1024 },
      { filename: 'part.3mf', url: 'https://cdn.discordapp.com/part.3mf', size: 10 },
      { filename: 'notes.md', url: 'https://cdn.discordapp.com/notes.md', size: 10 },
    ]);
    await handleContextMenuCommand(interaction as never, makeBot() as unknown as Bot);
    const content = lastEdit(interaction);
    expect(content).toMatch(/❌ `huge\.3mf`/);
    expect(content).toMatch(/✅ `part\.3mf`/);
    expect(sent.filter((c) => c.type === 'put').map((c) => [c.input.Key, c.input.ContentType])).toEqual([
      ['g1/part.3mf', 'application/octet-stream'],
      ['g1/notes.md', 'text/plain; charset=utf-8'],
    ]);
  });

  it('stops at 5 files (the per-user upload limit) and says how many were left', async () => {
    const interaction = makeMenuInteraction(Array.from({ length: 7 }, (_, i) => (
      { filename: `f${i}.png`, url: `https://cdn.discordapp.com/f${i}.png`, size: 10 })));
    await handleContextMenuCommand(interaction as never, makeBot() as unknown as Bot);
    expect(sent.filter((c) => c.type === 'put')).toHaveLength(5);
    expect(lastEdit(interaction)).toMatch(/Only the first 5 of 7 files were uploaded/);
    expect(lastEdit(interaction)).not.toMatch(/rate limit/);
  });

  it('never cuts a result line in half to fit the 2000-character limit', () => {
    const blocks = Array.from({ length: 5 }, (_, i) => `✅ \`${'k'.repeat(300)}${i}\`\nhttps://bucket.example/${'u'.repeat(300)}${i}`);
    const content = joinWithinLimit(blocks);
    expect(content.length).toBeLessThanOrEqual(2000);
    const parts = content.split('\n\n');
    expect(parts.slice(0, -1).every((p) => blocks.includes(p))).toBe(true);
    expect(parts.at(-1)).toMatch(/^… \d+ more not shown$/);
    expect(joinWithinLimit(['a', 'b'])).toBe('a\n\nb');
  });

  it('says so when the message has no files', async () => {
    const interaction = makeMenuInteraction(new Collection());
    await handleContextMenuCommand(interaction as never, makeBot() as unknown as Bot);
    expect(lastEdit(interaction)).toBe('❌ That message has no attached files.');
    expect(sent).toHaveLength(0);
  });

  it('auto-shares to the mapped IRC channel when the guild enabled it', async () => {
    const bot = makeBot({ channelMapping: { 'chan-1': '#irc' } });
    bot.persistence.getS3Config.mockResolvedValue({ ...s3Config, autoShareToIRC: true });
    const interaction = makeMenuInteraction([{ filename: 'cat.png', url: 'https://cdn.discordapp.com/cat.png', size: 10 }]);
    await handleContextMenuCommand(interaction as never, bot as unknown as Bot);
    expect(bot.ircClient.say).toHaveBeenCalledWith('#irc', expect.stringMatching(/^alice uploaded cat\.png - https:\/\//));
  });

  it('refuses guilds the bridge does not serve', async () => {
    const bot = makeBot({ getBridgedGuildIds: vi.fn().mockResolvedValue(new Set()) });
    const interaction = makeMenuInteraction([{ filename: 'cat.png', url: 'https://cdn.discordapp.com/cat.png', size: 10 }]);
    await handleContextMenuCommand(interaction as never, bot as unknown as Bot);
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: '❌ This bot does not bridge this server.' }));
    expect(sent).toHaveLength(0);
  });
});

describe('/s3 files list pagination', () => {
  const page = (keys: string[], next?: string) => async (cmd: { type: string }) =>
    Promise.resolve(cmd.type === 'list'
      ? { Contents: keys.map((k) => ({ Key: `g1/${k}`, Size: 1 })), IsTruncated: !!next, NextContinuationToken: next }
      : {});

  beforeEach(() => {
    sent.length = 0;
  });

  /** Run /s3 files list and return the customId of its Next button. */
  async function listFirstPage(prefix?: string): Promise<string> {
    // Long token with underscores, which broke the old `_`-split customId format
    sendImpl.current = page(['a_1.png'], 'token_with_underscores_'.repeat(10));
    const { interaction } = makeInteraction({ group: 'files', subcommand: 'list', strings: prefix ? { prefix } : {} });
    await s3Command.execute(interaction as never, makeBot() as unknown as Bot);
    const payload = lastArg<{ components: Array<{ components: Array<{ customId: string }> }> }>(interaction.editReply);
    return payload.components[0].components[0].customId;
  }

  function makeButton(customId: string, userId = 'user-1') {
    const button = {
      customId,
      message: { id: 'msg-1' },
      guildId: GUILD,
      user: { id: userId },
      deferred: false,
      replied: false,
      reply: vi.fn(async () => Promise.resolve()),
      deferUpdate: vi.fn(async () => {
        button.deferred = true;
        return Promise.resolve();
      }),
      editReply: vi.fn(async () => Promise.resolve()),
      followUp: vi.fn(async () => Promise.resolve()),
    };
    return button;
  }

  it('uses a short customId and fetches the next page with the stored token and prefix', async () => {
    const customId = await listFirstPage('my_folder/');
    expect(customId).toMatch(/^s3_list_next:[A-Za-z0-9_-]+$/);
    expect(customId.length).toBeLessThanOrEqual(100);

    sent.length = 0;
    sendImpl.current = page(['my_folder/b.png']);
    const button = makeButton(customId);
    await handleButtonInteraction(button as never, makeBot() as unknown as Bot);

    expect(button.deferUpdate).toHaveBeenCalled();
    expect(sent[0].input).toMatchObject({
      Prefix: 'g1/my_folder/',
      ContinuationToken: 'token_with_underscores_'.repeat(10),
    });
    const embed = lastArg<{ embeds: Array<{ footer: { text: string } }> }>(button.editReply).embeds[0];
    expect(embed.footer.text).toBe('Page 2 - End of list');
  });

  it('only lets the user who ran the command page through it', async () => {
    const customId = await listFirstPage();
    const button = makeButton(customId, 'someone-else');
    await handleButtonInteraction(button as never, makeBot() as unknown as Bot);
    expect(button.deferUpdate).not.toHaveBeenCalled();
    expect(button.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringMatching(/Only the person/) }));
  });

  it.each([
    's3_list_next:unknownid',
    's3_list_next_oldtoken_prefix', // pre-upgrade buttons
  ])('answers %s as expired', async (customId) => {
    const button = makeButton(customId);
    await handleButtonInteraction(button as never, makeBot() as unknown as Bot);
    expect(button.reply).toHaveBeenCalledWith({ content: '⌛ This list has expired, run `/s3 files list` again.', ephemeral: true });
    expect(button.deferUpdate).not.toHaveBeenCalled();
  });

  it('still leaves delete confirmations to their collector', async () => {
    activeDeleteConfirmations.add('msg-1');
    const button = makeButton('s3_delete_confirm');
    await handleButtonInteraction(button as never, makeBot() as unknown as Bot);
    activeDeleteConfirmations.delete('msg-1');
    expect(button.reply).not.toHaveBeenCalled();
    expect(button.deferUpdate).not.toHaveBeenCalled();
  });

  it('keeps the session store bounded', () => {
    expect(s3ListSessions.size).toBeLessThanOrEqual(500);
  });
});

describe('/irc-pm', () => {
  it('defers before the DB work of cleanup', async () => {
    const bot = makeBot();
    const order: string[] = [];
    bot.persistence.cleanup.mockImplementation(async () => {
      order.push('cleanup');
      return Promise.resolve();
    });
    const { interaction, calls } = makeInteraction({ subcommand: 'cleanup' });
    interaction.deferReply.mockImplementation(async () => {
      order.push('deferReply');
      calls.push('deferReply');
      interaction.deferred = true;
      return Promise.resolve();
    });
    await pmCommand.execute(interaction as never, bot as unknown as Bot);
    expect(order).toEqual(['deferReply', 'cleanup']);
    expect(lastEdit(interaction)).toBe('✅ PM thread cleanup completed.');
  });

  it('defers before closing a thread and reports through the deferred reply', async () => {
    const bot = makeBot();
    bot.pmThreads.set('bob', 'thread-1');
    const { interaction, calls } = makeInteraction({ subcommand: 'close', strings: { nickname: 'Bob' } });
    await pmCommand.execute(interaction as never, bot as unknown as Bot);
    expect(calls[0]).toBe('deferReply');
    expect(bot.persistence.deletePMThread).toHaveBeenCalledWith('Bob');
    expect(lastEdit(interaction)).toBe('✅ Closed PM thread for Bob.');
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it('shows the generic error in the deferred reply when the DB fails', async () => {
    const bot = makeBot();
    bot.persistence.cleanup.mockRejectedValue(new Error('SQLITE_BUSY'));
    const { interaction } = makeInteraction({ subcommand: 'cleanup' });
    await pmCommand.execute(interaction as never, bot as unknown as Bot);
    expect(lastEdit(interaction)).toBe('❌ Failed to execute PM command.');
  });
});
