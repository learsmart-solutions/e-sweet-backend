const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const HEXTET = /^[0-9a-f]{1,4}$/;

/** The eight hextets of an IPv6 address, or null if it isn't one. */
const ipv6Hextets = (address: string): string[] | null => {
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  return all.every((part) => HEXTET.test(part)) ? all : null;
};

/**
 * The network a sign-in counter is kept for. IPv4: the address. IPv6: its /64, because one
 * customer or attacker usually controls a whole /64 and could otherwise rotate through it.
 * Anything unparseable is kept as one key (lower case), so it still gets counted.
 */
export const rateLimitNetwork = (ip: string): string => {
  const address = ip.trim().toLowerCase().split('%')[0]!;
  if (!address.includes(':')) return address;
  const mapped = address.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped && IPV4.test(mapped[1]!)) return mapped[1]!;
  const hextets = ipv6Hextets(address);
  if (!hextets) return address;
  return `${hextets
    .slice(0, 4)
    .map((part) => Number.parseInt(part, 16).toString(16))
    .join(':')}::/64`;
};
