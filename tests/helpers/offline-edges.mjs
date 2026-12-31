import assert from 'node:assert/strict';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { after, afterEach } from 'node:test';
import { withoutBudget } from './without-budget.mjs';

const VERCEL_REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

export const STORE_URL = 'https://store.test';

export const STORE_ENV = Object.freeze({
  UPSTASH_REDIS_REST_URL: STORE_URL,
  UPSTASH_REDIS_REST_TOKEN: 'offline-store-token',
});

/** @param {string[][]} commands */
export function answerEveryCommand(commands) {
  return Response.json(commands.map(([name]) => ({ result: ['HKEYS', 'SMEMBERS', 'SUNION'].includes(name) ? [] : 1 })));
}

/** @param {unknown} value */
function describe(value) {
  try {
    return JSON.stringify(value)?.slice(0, 120) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * @param {{ env?: Record<string, string | undefined> }} [options]
 */
export function installOfflineEdges({ env = {} } = {}) {
  const escaped = [];
  const routes = new Map();
  const kept = [];

  const edges = {
    escaped,
    kept,
    storeCalls: /** @type {string[][][]} */ ([]),
    answerStore: answerEveryCommand,
    keepAlive: (/** @type {Promise<unknown>} */ promise) => {
      kept.push(promise);
    },
    /**
     * @param {string} url
     * @param {(url: string, init?: RequestInit) => Response | Promise<Response>} answer
     */
    route(url, answer) {
      routes.set(url, answer);
    },
    async settle() {
      await Promise.all(kept);
    },
  };

  const wanted = { ...STORE_ENV, ...env };
  const savedEnv = Object.fromEntries(Object.keys(wanted).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(wanted)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  const realFetch = globalThis.fetch;
  const offlineFetch = async (/** @type {RequestInfo | URL} */ input, /** @type {RequestInit | undefined} */ init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${STORE_URL}/pipeline`) {
      const commands = JSON.parse(String(init?.body));
      edges.storeCalls.push(withoutBudget(commands));
      return edges.answerStore(commands);
    }
    const answer = routes.get(url);
    if (answer) return answer(url, init);
    escaped.push(`fetch ${url}`);
    throw new Error(`offline-edges: no route for ${url}`);
  };
  const startWithEmptyMemory = () => {
    globalThis.fetch = (input, init) => offlineFetch(input, init);
  };
  startWithEmptyMemory();

  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    escaped.push(`socket ${describe(args[0])}`);
    throw new Error('offline-edges: a socket tried to connect');
  };

  const realLookup = dns.lookup;
  const realPromisesLookup = dns.promises.lookup;
  dns.lookup = (hostname) => {
    escaped.push(`dns ${hostname}`);
    throw new Error(`offline-edges: a DNS lookup for ${hostname}`);
  };
  dns.promises.lookup = async (hostname) => {
    escaped.push(`dns ${hostname}`);
    throw new Error(`offline-edges: a DNS lookup for ${hostname}`);
  };
  syncBuiltinESMExports();

  const hadContext = Object.hasOwn(globalThis, VERCEL_REQUEST_CONTEXT);
  const realContext = globalThis[VERCEL_REQUEST_CONTEXT];
  globalThis[VERCEL_REQUEST_CONTEXT] = {
    get: () => ({ waitUntil: (/** @type {Promise<unknown>} */ promise) => edges.keepAlive(promise) }),
  };

  afterEach(() => {
    const leaked = escaped.splice(0);
    routes.clear();
    kept.length = 0;
    edges.storeCalls = [];
    edges.answerStore = answerEveryCommand;
    startWithEmptyMemory();
    edges.keepAlive = (promise) => {
      kept.push(promise);
    };
    assert.deepEqual(leaked, [], 'a request tried to leave the machine');
  });

  after(() => {
    globalThis.fetch = realFetch;
    net.Socket.prototype.connect = realConnect;
    dns.lookup = realLookup;
    dns.promises.lookup = realPromisesLookup;
    syncBuiltinESMExports();
    if (hadContext) globalThis[VERCEL_REQUEST_CONTEXT] = realContext;
    else delete globalThis[VERCEL_REQUEST_CONTEXT];
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  return edges;
}
