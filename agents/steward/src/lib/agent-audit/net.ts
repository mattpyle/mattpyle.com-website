export type BlockReason = string;

interface Range4 {
  cidr: string;
  reason: string;
}

const BLOCKED_V4: Range4[] = [
  { cidr: '0.0.0.0/8', reason: '"this network" (RFC 1122)' },
  { cidr: '10.0.0.0/8', reason: 'private network (RFC 1918)' },
  { cidr: '100.64.0.0/10', reason: 'carrier-grade NAT (RFC 6598) — also Alibaba/Oracle metadata' },
  { cidr: '127.0.0.0/8', reason: 'loopback' },
  { cidr: '169.254.0.0/16', reason: 'link-local — includes the 169.254.169.254 cloud metadata service' },
  { cidr: '172.16.0.0/12', reason: 'private network (RFC 1918)' },
  { cidr: '192.0.0.0/24', reason: 'IETF protocol assignments (RFC 6890)' },
  { cidr: '192.0.2.0/24', reason: 'documentation range TEST-NET-1' },
  { cidr: '192.88.99.0/24', reason: 'deprecated 6to4 relay anycast' },
  { cidr: '192.168.0.0/16', reason: 'private network (RFC 1918)' },
  { cidr: '198.18.0.0/15', reason: 'benchmarking range (RFC 2544)' },
  { cidr: '198.51.100.0/24', reason: 'documentation range TEST-NET-2' },
  { cidr: '203.0.113.0/24', reason: 'documentation range TEST-NET-3' },
  { cidr: '224.0.0.0/4', reason: 'multicast' },
  { cidr: '240.0.0.0/4', reason: 'reserved — includes 255.255.255.255 broadcast' },
];

export function parseIPv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

function inCidr4(addr: number, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const baseAddr = parseIPv4(base);
  if (baseAddr === null) return false;
  const bits = Number(bitsRaw);
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (addr & mask) >>> 0 === (baseAddr & mask) >>> 0;
}

export function expandIPv6(ip: string): number[] | null {
  let text = ip.split('%')[0];
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    const tail = text.slice(lastColon + 1);
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    const hi = (v4 >>> 16).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;

  const toGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };

  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (head === null || tail === null) return null;

  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function inCidr6(groups: number[], prefix: string, bits: number): boolean {
  const base = expandIPv6(prefix);
  if (!base) return false;
  for (let i = 0; i < 8; i++) {
    const groupBits = Math.min(16, Math.max(0, bits - i * 16));
    if (groupBits === 0) return true;
    const mask = (0xffff << (16 - groupBits)) & 0xffff;
    if ((groups[i] & mask) !== (base[i] & mask)) return false;
  }
  return true;
}

export function classifyAddress(ip: string): BlockReason | null {
  const v4 = parseIPv4(ip);
  if (v4 !== null) {
    for (const range of BLOCKED_V4) {
      if (inCidr4(v4, range.cidr)) return `${ip} is in ${range.cidr} — ${range.reason}`;
    }
    return null;
  }

  const groups = expandIPv6(ip);
  if (!groups) return `${ip} is not a recognised IP address`;

  const embedded =
    inCidr6(groups, '::ffff:0:0', 96) || inCidr6(groups, '64:ff9b::', 96)
      ? `${(groups[6] >> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >> 8) & 0xff}.${groups[7] & 0xff}`
      : null;
  if (embedded) {
    const inner = classifyAddress(embedded);
    if (inner) return `${ip} embeds ${embedded}: ${inner}`;
    return null;
  }

  if (!inCidr6(groups, '2000::', 3)) {
    return `${ip} is outside 2000::/3 — not a global unicast address`;
  }

  const specialInsideGlobal: Array<[string, number, string]> = [
    ['2001::', 32, 'Teredo tunnelling (RFC 4380) — reaches whatever is behind the tunnel'],
    ['2001:2::', 48, 'benchmarking range (RFC 5180)'],
    ['2001:db8::', 32, 'documentation range'],
    ['2002::', 16, 'deprecated 6to4 (RFC 7526) — encapsulates an arbitrary IPv4 address'],
  ];
  for (const [prefix, bits, reason] of specialInsideGlobal) {
    if (inCidr6(groups, prefix, bits)) return `${ip} is in ${prefix}/${bits} — ${reason}`;
  }
  return null;
}
