import { afterEach, vi, describe, it, expect } from 'vitest';
import { run as cli } from '../lib/cli';
import * as helpers from '../lib/helpers';
import testConfig from './fixtures/test-config.json';
import singleTestConfig from './fixtures/single-test-config.json';

vi.mock('../lib/helpers', async () => {
  const actual = await vi.importActual('../lib/helpers');
  return {
    ...actual,
    createBot: vi.fn(),
  };
});


/**
 * Make process.exit throw (so run() stops where the real process would) and capture
 * console.error output. Mocks are restored by vi.restoreAllMocks in afterEach.
 */
function trapExit() {
  const exit = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new Error(`process.exit(${code})`);
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const errors = () => error.mock.calls.map((call) => call.join(' ')).join('\n');
  return { exit, errors };
}

describe('CLI', function () {
  afterEach(function () {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('should strip comments from JSON config', async () => {
    process.argv = [
      'node',
      'index.js',
      '-c',
      `${process.cwd()}/test/fixtures/test-config-comments.json`,
    ];
    await cli();
    expect(helpers.createBot).toHaveBeenCalledWith(testConfig);
  });

  it('should support JS configs', async () => {
    process.argv = [
      'node',
      'index.js',
      '-c',
      `${process.cwd()}/test/fixtures/test-javascript-config.js`,
    ];
    await cli();
    expect(helpers.createBot).toHaveBeenCalledWith(testConfig);
  });

  it('should exit 2 with the file name for invalid JSON', async () => {
    process.argv = [
      'node',
      'index.js',
      '-c',
      `${process.cwd()}/test/fixtures/invalid-json-config.json`,
    ];
    const { exit, errors } = trapExit();
    await expect(cli()).rejects.toThrow('process.exit(2)');
    expect(exit).toHaveBeenCalledWith(2);
    expect(errors()).toMatch(/invalid-json-config\.json is not valid JSON/);
    expect(helpers.createBot).not.toHaveBeenCalled();
  });

  describe('IRC_DISC_CONFIG', () => {
    afterEach(() => {
      delete process.env.IRC_DISC_CONFIG;
    });

    it('uses the config from the environment when no --config is given', async () => {
      process.env.IRC_DISC_CONFIG = `// comments are allowed\n${JSON.stringify(singleTestConfig)}`;
      process.argv = ['node', 'index.js'];
      await cli();
      expect(helpers.createBot).toHaveBeenCalledWith(singleTestConfig);
    });

    it('prefers an explicit --config file over the environment', async () => {
      process.env.IRC_DISC_CONFIG = '{"not": "used"}';
      process.argv = [
        'node',
        'index.js',
        '-c',
        `${process.cwd()}/test/fixtures/single-test-config.json`,
      ];
      await cli();
      expect(helpers.createBot).toHaveBeenCalledWith(singleTestConfig);
    });

    it('exits 2 naming the variable when it is not valid JSON', async () => {
      process.env.IRC_DISC_CONFIG = '{ nope';
      process.argv = ['node', 'index.js'];
      const { exit, errors } = trapExit();
      await expect(cli()).rejects.toThrow('process.exit(2)');
      expect(exit).toHaveBeenCalledWith(2);
      expect(errors()).toMatch(/IRC_DISC_CONFIG is not valid JSON/);
    });
  });

  it('should be possible to give the config as an option', async () => {
    delete process.env.CONFIG_FILE;
    process.argv = [
      'node',
      'index.js',
      '-c',
      `${process.cwd()}/test/fixtures/single-test-config.json`,
    ];

    await cli();
    expect(helpers.createBot).toHaveBeenCalledWith(singleTestConfig);
  });
});
