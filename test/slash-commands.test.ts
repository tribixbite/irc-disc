import { describe, it, expect, vi } from 'vitest';
import {
  slashCommands,
  statusCommand,
  usersCommand,
  s3Command,
  handleSlashCommand,
  handleButtonInteraction,
  activeDeleteConfirmations,
  contextMenuCommands,
} from '../lib/slash-commands';
import { Permissions } from 'discord.js';
import type Bot from '../lib/bot';

// Type helper for testing command data structure
interface TestCommandOption {
  name: string;
  type: string;
  description?: string;
  options?: TestCommandOption[];
}

interface TestCommandData {
  name: string;
  description: string;
  options?: TestCommandOption[];
}

describe('Slash Commands', () => {
  it('should export correct number of commands', () => {
    expect(slashCommands).toHaveLength(17);
    expect(slashCommands.map((c) => c.data.name)).not.toContain('irc-lists');
  });

  it('registers the "Upload to S3" message context menu, admin-only', () => {
    expect(contextMenuCommands.map((c) => c.data)).toEqual([
      expect.objectContaining({ type: 'MESSAGE', name: 'Upload to S3', defaultMemberPermissions: Permissions.FLAGS.ADMINISTRATOR }),
    ]);
  });

  it('marks the s3 upload/share file option optional (Discord refuses a dropped required attachment)', () => {
    const s3 = slashCommands.find((c) => c.data.name === 's3')!.data as { options: Array<{ name: string; options?: Array<{ name: string; required?: boolean; options?: Array<{ name: string; required?: boolean }> }> }> };
    const upload = s3.options.find((o) => o.name === 'files')!.options!.find((o) => o.name === 'upload')!;
    const share = s3.options.find((o) => o.name === 'share')!;
    expect(upload.options!.find((o) => o.name === 'file')!.required).toBe(false);
    expect(share.options!.find((o) => o.name === 'file')!.required).toBe(false);
  });

  it('irc-command no longer offers raw', () => {
    const cmd = slashCommands.find((c) => c.data.name === 'irc-command')!.data as { options: Array<{ name: string }> };
    expect(cmd.options.map((o) => o.name)).not.toContain('raw');
  });

  it('should have proper command data structure', () => {
    const data = statusCommand.data as unknown as TestCommandData;
    expect(statusCommand.data.name).toBe('irc-status');
    expect(data.description).toBe('Show IRC bridge status and statistics');
    expect(typeof statusCommand.execute).toBe('function');
  });

  it('should have users command with proper options', () => {
    const data = usersCommand.data as unknown as TestCommandData;
    expect(usersCommand.data.name).toBe('irc-users');
    expect(data.options).toBeDefined();
    expect(data.options).toHaveLength(1);
    expect(data.options![0].name).toBe('channel');
  });

  it('should have s3 command with subcommand groups', () => {
    const data = s3Command.data as unknown as TestCommandData;
    expect(s3Command.data.name).toBe('s3');
    expect(data.description).toBe('Manage S3 file storage and uploads');
    expect(data.options).toBeDefined();
    expect(data.options).toHaveLength(4); // config group, files group, share, status

    // Check config subcommand group
    const configGroup = data.options!.find((opt) => opt.name === 'config');
    expect(configGroup).toBeDefined();
    expect(configGroup!.type).toBe('SUB_COMMAND_GROUP');
    expect(configGroup!.options).toHaveLength(6); // set, allow_html, allow_md, view, test, remove

    // Check files subcommand group
    const filesGroup = data.options!.find((opt) => opt.name === 'files');
    expect(filesGroup).toBeDefined();
    expect(filesGroup!.type).toBe('SUB_COMMAND_GROUP');
    expect(filesGroup!.options).toHaveLength(6); // upload, list, search, info, rename, delete

    // Verify file operation commands exist
    const subcommandNames = filesGroup!.options!.map((opt) => opt.name);
    expect(subcommandNames).toContain('upload');
    expect(subcommandNames).toContain('list');
    expect(subcommandNames).toContain('info');
    expect(subcommandNames).toContain('rename');
    expect(subcommandNames).toContain('delete');

    // Check share subcommand
    const shareCommand = data.options!.find((opt) => opt.name === 'share');
    expect(shareCommand).toBeDefined();
    expect(shareCommand!.type).toBe('SUB_COMMAND');
    expect(shareCommand!.options).toHaveLength(6); // file, channel, message, folder, name, overwrite

    // Check status subcommand
    const statusSubcommand = data.options!.find((opt) => opt.name === 'status');
    expect(statusSubcommand).toBeDefined();
    expect(statusSubcommand!.type).toBe('SUB_COMMAND');
  });

  it('should have all commands with admin permissions', () => {
    for (const command of slashCommands) {
      expect(command.data.defaultMemberPermissions).toBeDefined();
    }
  });
});
describe('Slash command guild restriction', () => {
  const makeBot = (bridged: string[]) =>
    ({
      getBridgedGuildIds: vi.fn().mockResolvedValue(new Set(bridged)),
      metrics: { recordCommand: vi.fn() },
    }) as unknown as Bot;

  const makeInteraction = (guildId: string | null, extra: Record<string, unknown> = {}) => ({
    guildId,
    commandName: 'irc-status',
    user: { tag: 'someone#0001', id: 'u1' },
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    ...extra,
  });

  it('refuses commands from a guild the bridge does not serve', async () => {
    const bot = makeBot(['bridged-guild']);
    const interaction = makeInteraction('other-guild');
    const execute = vi.spyOn(statusCommand, 'execute');

    await handleSlashCommand(interaction as never, bot);

    expect(execute).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: '❌ This bot does not bridge this server.',
      ephemeral: true,
    });
  });

  it('refuses commands sent outside any guild', async () => {
    const interaction = makeInteraction(null);
    await handleSlashCommand(interaction as never, makeBot(['bridged-guild']));
    expect(interaction.reply).toHaveBeenCalledOnce();
  });

  it('leaves S3 delete confirmation buttons to their live collector', async () => {
    activeDeleteConfirmations.add('m-live');
    const interaction = makeInteraction('bridged-guild', { customId: 's3_delete_confirm', message: { id: 'm-live' } });
    await handleButtonInteraction(interaction as never, makeBot(['bridged-guild']));
    expect(interaction.reply).not.toHaveBeenCalled();
    activeDeleteConfirmations.delete('m-live');
  });

  it('answers an S3 delete button whose collector is gone (timeout or restart)', async () => {
    const interaction = makeInteraction('bridged-guild', { customId: 's3_delete_confirm', message: { id: 'm-old' } });
    await handleButtonInteraction(interaction as never, makeBot(['bridged-guild']));
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringMatching(/expired/), ephemeral: true }));
  });

  it('never throws when the error reply itself fails (expired interaction)', async () => {
    const interaction = makeInteraction('other-guild', {
      reply: vi.fn().mockRejectedValue(new Error('Unknown interaction')),
    });
    await expect(handleSlashCommand(interaction as never, makeBot([]))).resolves.toBeUndefined();
  });
});
