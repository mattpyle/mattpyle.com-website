export interface ReadResource {
  status: number | null;
  content: string | null;
  headers: Record<string, string> | null;
}

const MAX_HOPS = 5;

function lowerCased(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of headers.entries()) out[name.toLowerCase()] = String(value);
  return out;
}

export async function readSignedResource(
  signedFetch: typeof fetch,
  url: string,
  options: { origin: string; signal?: AbortSignal },
): Promise<ReadResource> {
  try {
    let target = new URL(url);
    for (let hop = 0; ; hop++) {
      const res = await signedFetch(target, { redirect: 'manual', cache: 'no-store', signal: options.signal });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel().catch(() => {});
        const next = new URL(location, target);
        if (next.origin !== options.origin || hop >= MAX_HOPS) return { status: res.status, content: null, headers: lowerCased(res.headers) };
        target = next;
        continue;
      }
      const ok = res.status >= 200 && res.status <= 299;
      return { status: res.status, content: ok ? await res.text() : null, headers: lowerCased(res.headers) };
    }
  } catch {
    return { status: null, content: null, headers: null };
  }
}
