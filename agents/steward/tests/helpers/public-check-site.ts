import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AUDIT_PLAN_SCHEMA, PUBLIC_CHECK_CONSULTANT_SKILL } from '../../src/lib/public-check.js';

export interface SentRequest {
  path: string;
  userAgent: string;
  version: string | undefined;
  body: { method: string; params: Record<string, unknown> };
}

export interface StubReply {
  status?: number;
  body: unknown;
  sse?: boolean;
  then?: unknown[];
}

export interface SiteScript {
  send?: (call: number) => StubReply;
  task?: (read: number, origin: string) => StubReply;
  audit?: (call: number) => StubReply;
}

export interface StubSite {
  origin: string;
  requests: SentRequest[];
  calls(method: string): SentRequest[];
  close(): Promise<void>;
}

const planPart = (site: string) => ({
  data: { schema: AUDIT_PLAN_SCHEMA, plans: [{ site, audit: 'fast', fixes: [] }] },
  mediaType: 'application/json',
});

export function taskReply(state: string, extra: { answer?: string; plan?: string; ended?: string; said?: string } = {}): StubReply {
  return {
    body: {
      jsonrpc: '2.0',
      id: 1,
      result: {
        id: 'task-1',
        status: { state, ...(extra.said ? { message: { parts: [{ text: extra.said }] } } : {}) },
        ...(extra.answer === undefined ? {} : { artifacts: [{ parts: [{ text: extra.answer }, ...(extra.plan ? [planPart(extra.plan)] : [])] }] }),
        metadata: { skill: PUBLIC_CHECK_CONSULTANT_SKILL, ...(extra.ended ? { ended: extra.ended } : {}) },
      },
    },
  };
}

export const answered = (origin: string) => taskReply('TASK_STATE_COMPLETED', { answer: 'Every check passed.', plan: origin });
export const working = () => taskReply('TASK_STATE_WORKING');

export function sentReply(skill: string = PUBLIC_CHECK_CONSULTANT_SKILL): StubReply {
  return {
    sse: true,
    then: [{ jsonrpc: '2.0', id: 1, result: { statusUpdate: { taskId: 'task-1', status: { state: 'TASK_STATE_WORKING' } } } }],
    body: {
      jsonrpc: '2.0',
      id: 1,
      result: { task: { id: 'task-1', status: { state: 'TASK_STATE_WORKING' }, metadata: { skill } } },
    },
  };
}

export function auditedOn(path: string): StubReply {
  return { sse: true, body: { jsonrpc: '2.0', id: 1, result: { structuredContent: { tool: { path } } } } };
}

export function rateLimited(scope: string): StubReply {
  return {
    body: {
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32000,
        message: 'Rate limited: this caller has used 3 consultant sessions today. Try again in 60 seconds.',
        data: [{ reason: 'RATE_LIMITED', metadata: { tier: 'session', scope } }],
      },
    },
  };
}

async function bodyOf(request: IncomingMessage): Promise<SentRequest['body']> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function respond(response: ServerResponse, reply: StubReply): void {
  const text = JSON.stringify(reply.body);
  const events = [reply.body, ...(reply.then ?? [])].map((event) => `event: message\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(reply.status ?? 200, { 'content-type': reply.sse ? 'text/event-stream' : 'application/json' });
  response.end(reply.sse ? `: open\n\n${events.join(': keep-alive\n\n')}` : text);
}

export async function startStubSite(script: SiteScript = {}): Promise<StubSite> {
  const requests: SentRequest[] = [];
  const calls = (method: string) => requests.filter((each) => each.body.method === method);
  const origin = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const server = createServer((request, response) => {
    void bodyOf(request).then((body) => {
      requests.push({ path: request.url ?? '', userAgent: request.headers['user-agent'] ?? '', version: request.headers['a2a-version']?.toString(), body });
      if (body.method === 'SendStreamingMessage') {
        return respond(response, script.send ? script.send(calls('SendStreamingMessage').length) : sentReply());
      }
      if (body.method === 'GetTask') return respond(response, script.task ? script.task(calls('GetTask').length, origin()) : answered(origin()));
      return respond(response, (script.audit ?? (() => auditedOn('standalone')))(calls('tools/call').length));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: origin(),
    requests,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
