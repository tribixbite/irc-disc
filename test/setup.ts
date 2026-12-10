/**
 * Global test setup: make every test file hermetic with respect to the host environment.
 *
 * - The CLI merges DISCORD_*, IRC_*, S3_* and AWS_* variables into the loaded config, so a
 *   developer shell with real credentials exported would change test results (and vitest's
 *   assertion diffs would print the secret). Strip them before any test module loads.
 * - Bots default to ./discord-irc.db in the working directory; point them at an in-memory
 *   database instead so a test run never opens or mutates a real bridge database.
 */
const CREDENTIAL_ENV_PREFIXES = ['DISCORD_', 'IRC_', 'S3_', 'AWS_', 'MENTION_DETECTION_'];

for (const name of Object.keys(process.env)) {
  if (CREDENTIAL_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    delete process.env[name];
  }
}

process.env.IRC_DISC_DB_PATH = ':memory:';
