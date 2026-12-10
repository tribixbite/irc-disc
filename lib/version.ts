import fs from 'node:fs';
import { dirname, join } from 'node:path';

const PACKAGE_NAME = 'irc-disc';
let cachedVersion: string | undefined;

/**
 * Version of the installed irc-disc package.
 *
 * Walks up from this file to the package root instead of importing package.json, so the
 * result does not depend on the build layout (src under lib/, output under dist/ or
 * dist/lib/) and tsc never has to copy package.json into the output tree.
 */
export function readPackageVersion(): string {
  if (cachedVersion) return cachedVersion;

  let dir = __dirname;
  for (let depth = 0; depth < 5; depth++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === PACKAGE_NAME && pkg.version) {
        cachedVersion = pkg.version;
        return cachedVersion;
      }
    } catch {
      // No (readable) package.json at this level; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  cachedVersion = 'unknown';
  return cachedVersion;
}
