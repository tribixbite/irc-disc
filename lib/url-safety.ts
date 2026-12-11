import { lookup } from 'dns/promises';
import { isIP } from 'net';

/**
 * Guards for URLs that a Discord user can make the bot connect to (currently the S3
 * endpoint set with `/s3 config set`). Without them an admin of a bridged guild could
 * point the bot at the host's loopback services or a cloud metadata endpoint
 * (169.254.169.254) and read the responses back through error messages.
 */

/** Raised when an endpoint URL is refused; the message is safe to show to the user. */
export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/** Resolves a hostname to every address it maps to (injectable for tests). */
export type HostResolver = (hostname: string) => Promise<string[]>;

/** Default resolver: all A/AAAA records via the system resolver (as the AWS SDK uses). */
export const defaultResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** Host names that always mean "this machine" or a private network. */
const BLOCKED_HOST_SUFFIXES = ['localhost', 'local', 'internal', 'localdomain', 'home.arpa'];

/** IPv4 CIDR blocks that are not publicly routable, as [base, prefixLength]. */
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT (RFC 6598)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
];

function ipv4ToInt(address: string): number {
  return address.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function isBlockedIPv4(address: string): boolean {
  const value = ipv4ToInt(address);
  return BLOCKED_IPV4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0);
  });
}

/**
 * Expand an IPv6 address (already validated by `net.isIP`) into its 8 16-bit groups.
 * Handles `::` compression, a zone id (`%eth0`) and a trailing embedded IPv4.
 */
function parseIPv6(address: string): number[] {
  let text = address.split('%')[0].toLowerCase();
  // Rewrite a trailing dotted IPv4 (::ffff:1.2.3.4) as two hex groups (::ffff:102:304)
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    text = `${text.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const toGroups = (part: string): number[] => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  if (!text.includes('::')) return toGroups(text);
  const [head, rest] = text.split('::');
  const headGroups = toGroups(head);
  const restGroups = toGroups(rest);
  const zeros = new Array<number>(8 - headGroups.length - restGroups.length).fill(0);
  return [...headGroups, ...zeros, ...restGroups];
}

function isBlockedIPv6(address: string): boolean {
  const g = parseIPv6(address);
  const embeddedV4 = (): string => `${g[6] >>> 8}.${g[6] & 0xff}.${g[7] >>> 8}.${g[7] & 0xff}`;

  if (g.every((x) => x === 0)) return true; // :: unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and the deprecated IPv4-compatible ::a.b.c.d
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isBlockedIPv4(embeddedV4());
  }
  // NAT64 well-known prefix 64:ff9b::/96 reaches the embedded IPv4 address
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return isBlockedIPv4(embeddedV4());
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

/**
 * True if `address` (an IPv4 or IPv6 literal) is loopback, private, link-local, CGNAT,
 * unique-local, multicast or otherwise not a public unicast address. Non-IP input is
 * treated as blocked.
 */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare.split('%')[0]);
  if (family === 4) return isBlockedIPv4(bare);
  if (family === 6) return isBlockedIPv6(bare);
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * Validate an S3-compatible endpoint URL supplied by a Discord user.
 *
 * Requires an `https:` URL without embedded credentials whose host is a public name or
 * address. Names are resolved now and every resolved address must be public.
 *
 * NOTE: this is a check at configuration time only. It does not prevent DNS rebinding:
 * the name can later be re-pointed at a private address and the AWS SDK will resolve it
 * again per connection. Pinning the resolved address would require a custom HTTP agent.
 *
 * @returns the parsed URL
 * @throws {UnsafeUrlError} with a user-presentable reason
 */
export async function assertSafeEndpoint(endpoint: string, resolve: HostResolver = defaultResolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    throw new UnsafeUrlError('The endpoint is not a valid URL (expected e.g. https://s3.example.com).');
  }

  if (url.protocol !== 'https:') {
    throw new UnsafeUrlError('The endpoint must use https://.');
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('The endpoint must not contain credentials.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new UnsafeUrlError('The endpoint has no host.');

  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      throw new UnsafeUrlError('The endpoint points at a private, loopback or link-local address.');
    }
    return url;
  }

  if (isBlockedHostname(hostname)) {
    throw new UnsafeUrlError('The endpoint host is a local name.');
  }

  let addresses: string[];
  try {
    addresses = await resolve(hostname);
  } catch (error) {
    throw new UnsafeUrlError(`The endpoint host could not be resolved (${(error as NodeJS.ErrnoException).code ?? 'lookup failed'}).`);
  }
  if (addresses.length === 0) {
    throw new UnsafeUrlError('The endpoint host did not resolve to any address.');
  }
  if (addresses.some(isPrivateAddress)) {
    throw new UnsafeUrlError('The endpoint host resolves to a private, loopback or link-local address.');
  }
  return url;
}
