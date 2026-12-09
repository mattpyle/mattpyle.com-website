export interface PinnedAddress {
  address: string;
  family: number;
}

export type LookupHook = (
  hostname: string,
  options: { family?: number | 'IPv4' | 'IPv6'; all?: boolean; hints?: number } | number,
  callback: (
    err: NodeJS.ErrnoException | null,
    addressOrAddresses: string | PinnedAddress[],
    family?: number,
  ) => void,
) => void;

function noAddress(hostname: string): NodeJS.ErrnoException {
  const err = new Error(`no vetted address for ${hostname}`) as NodeJS.ErrnoException;
  err.code = 'ENOTFOUND';
  return err;
}

export function pinnedLookup(addresses: PinnedAddress[]): LookupHook {
  return (hostname, options, callback) => {
    const raw = typeof options === 'number' ? options : options?.family;
    const wanted = raw === 4 || raw === 'IPv4' ? 4 : raw === 6 || raw === 'IPv6' ? 6 : 0;
    const matching = wanted ? addresses.filter((a) => a.family === wanted) : addresses;
    if (matching.length === 0) {
      callback(noAddress(hostname), '');
      return;
    }
    if (typeof options === 'object' && options?.all) {
      callback(
        null,
        matching.map((a) => ({ address: a.address, family: a.family })),
      );
      return;
    }
    callback(null, matching[0].address, matching[0].family);
  };
}
