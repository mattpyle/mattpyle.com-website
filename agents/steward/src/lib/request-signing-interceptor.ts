import type { CdpConnection } from './cdp-connection.js';
import { withSignature, type RequestSigner } from './agent-audit/request-signing.js';

export interface SigningInterceptor {
  attach(sessionId: string): Promise<void>;
  watchNewPages(): Promise<void>;
  stop(): void;
}

export function signRequestsTo(connection: CdpConnection, options: { origin: string; signer: RequestSigner }): SigningInterceptor {
  const { origin, signer } = options;
  const sessions = new Set<string>();
  const targets = new Set<string>();
  const off = connection.on((message) => {
    if (message.method !== 'Fetch.requestPaused' || !sessions.has(message.sessionId)) return;
    const { requestId, request } = message.params;
    const url = new URL(request.url);
    let headers = Object.entries(request.headers as Record<string, string>).map(([name, value]) => ({ name, value }));
    if (url.origin === origin) headers = withSignature(headers, signer, url, request.method);
    connection.send('Fetch.continueRequest', { requestId, headers }, message.sessionId).catch(() => {});
  });

  const attach = async (sessionId: string) => {
    sessions.add(sessionId);
    await connection.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/*`, requestStage: 'Request' }] }, sessionId);
  };
  const attachTarget = async (targetId: string) => {
    if (targets.has(targetId)) return;
    targets.add(targetId);
    try {
      const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true });
      await attach(sessionId);
    } catch {
    }
  };
  const offTargets = connection.on((message) => {
    if (message.method === 'Target.targetCreated' && message.params.targetInfo.type === 'page') void attachTarget(message.params.targetInfo.targetId);
  });

  return {
    attach,
    async watchNewPages() {
      await connection.send('Target.setDiscoverTargets', { discover: true });
      const { targetInfos } = await connection.send('Target.getTargets');
      for (const info of targetInfos as Array<{ type: string; targetId: string }>) if (info.type === 'page') await attachTarget(info.targetId);
    },
    stop() {
      off();
      offTargets();
    },
  };
}
