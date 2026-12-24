const FIXER_CURL_ORIGINS = ['http://localhost:4321', 'http://127.0.0.1:4321', 'https://www.mattpyle.com'];

export const FIXER_ALLOWED_TOOLS = [
  'Skill',
  'TodoWrite',
  ...['Bash', 'PowerShell'].flatMap((shell) => [
    `${shell}(npm run *)`,
    `${shell}(npm test*)`,
    `${shell}(npx playwright *)`,
    `${shell}(npx astro *)`,
    `${shell}(npx tsc *)`,
    `${shell}(node *)`,
    ...FIXER_CURL_ORIGINS.map((origin) => `${shell}(curl *${origin}/*)`),
    `${shell}(git status*)`,
    `${shell}(git diff*)`,
    `${shell}(git log*)`,
    `${shell}(git show*)`,
  ]),
  'Bash(SHOW_DRAFTS=true npm run *)',
  'Bash(cd *)',
  'Bash(tail *)',
  'Bash(head *)',
  'Bash(grep *)',
  'Bash(wc *)',
  'Bash(echo *)',
  'Bash(ls *)',
  'Bash(cat *)',
  'PowerShell(Select-Object *)',
  'PowerShell(Select-String *)',
];

export const FIXER_DISALLOWED_TOOLS = ['Bash', 'PowerShell'].flatMap((shell) => [
  `${shell}(git commit*)`,
  `${shell}(git push*)`,
  `${shell}(gh *)`,
]);

export function claudeArgs(args: { prompt: string; systemPrompt: string; model?: string }): string[] {
  return [
    '-p',
    args.prompt,
    ...(args.model ? ['--model', args.model] : []),
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'acceptEdits',
    '--append-system-prompt',
    args.systemPrompt,
    '--strict-mcp-config',
    '--allowedTools',
    FIXER_ALLOWED_TOOLS.join(','),
    '--disallowedTools',
    FIXER_DISALLOWED_TOOLS.join(','),
  ];
}

export interface ClaudeRunState {
  lastActivity: string;
  model: string | null;
  claudeCodeVersion: string | null;
  sessionId: string | null;
  finalMessage: string | null;
  isError: boolean | null;
  numTurns: number | null;
  costUsd: number | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  permissionDenials: string[];
}

export function initialClaudeRunState(): ClaudeRunState {
  return {
    lastActivity: 'starting',
    model: null,
    claudeCodeVersion: null,
    sessionId: null,
    finalMessage: null,
    isError: null,
    numTurns: null,
    costUsd: null,
    durationMs: null,
    inputTokens: null,
    outputTokens: null,
    permissionDenials: [],
  };
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

type Redact = (text: string) => string;

const unredacted: Redact = (text) => text;

function describeToolUse(block: { name?: string; input?: Record<string, unknown> }, redact: Redact): string {
  const input = block.input ?? {};
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.skill ?? '';
  return clip(redact(`${block.name ?? 'tool'} ${String(detail)}`.trim()), 160);
}

function inputTokensOf(usage: any): number | null {
  if (!usage || typeof usage.input_tokens !== 'number') return null;
  const n = (value: unknown) => (typeof value === 'number' ? value : 0);
  return usage.input_tokens + n(usage.cache_read_input_tokens) + n(usage.cache_creation_input_tokens);
}

export function reduceClaudeEvent(state: ClaudeRunState, line: string, redact: Redact = unredacted): ClaudeRunState {
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    return state;
  }
  if (!event || typeof event !== 'object') return state;

  if (event.type === 'system' && event.subtype === 'init') {
    return { ...state, model: event.model ?? null, claudeCodeVersion: event.claude_code_version ?? null, sessionId: event.session_id ?? null };
  }
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    const answered = event.parent_tool_use_id ? null : event.message.model;
    if (typeof answered === 'string' && answered !== '<synthetic>') state = { ...state, model: answered };
    const tool = event.message.content.findLast((b: any) => b?.type === 'tool_use');
    const text = event.message.content.findLast((b: any) => b?.type === 'text');
    if (tool) return { ...state, lastActivity: describeToolUse(tool, redact) };
    if (text) return { ...state, lastActivity: clip(`said: ${redact(String(text.text)).replace(/\s+/g, ' ')}`, 160) };
    return state;
  }
  if (event.type === 'result') {
    return {
      ...state,
      lastActivity: 'finished',
      finalMessage: typeof event.result === 'string' ? event.result : null,
      isError: event.is_error === true,
      numTurns: event.num_turns ?? null,
      costUsd: event.total_cost_usd ?? null,
      durationMs: event.duration_ms ?? null,
      inputTokens: inputTokensOf(event.usage),
      outputTokens: typeof event.usage?.output_tokens === 'number' ? event.usage.output_tokens : null,
      sessionId: event.session_id ?? state.sessionId,
      permissionDenials: Array.isArray(event.permission_denials)
        ? event.permission_denials.map((d: any) =>
            describeToolUse({ name: d?.tool_name, input: d?.tool_input }, redact),
          )
        : [],
    };
  }
  return state;
}

export const FINAL_MESSAGE_MAX = 8_000;

export const CHECK_OUTPUT_TAIL_LINES = 60;

export const CHECK_OUTPUT_TAIL_CHARS = 8_000;

const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|BYPASS|PRIVATE/i;

const SECRET_MIN_LENGTH = 8;

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

export function redactSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === 'string' && value.length >= SECRET_MIN_LENGTH)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length);
  for (const value of values) text = text.split(value).join('[redacted]');
  return text;
}

export function checkOutputTail(
  output: string,
  env: NodeJS.ProcessEnv,
  redact: (text: string, env: NodeJS.ProcessEnv) => string = redactSecrets,
): string {
  const lines = output.replace(ANSI, '').replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  let tail = redact(lines.slice(-CHECK_OUTPUT_TAIL_LINES).join('\n'), env);
  if (tail.length > CHECK_OUTPUT_TAIL_CHARS) {
    tail = tail.slice(-CHECK_OUTPUT_TAIL_CHARS);
    const newline = tail.indexOf('\n');
    if (newline !== -1) tail = tail.slice(newline + 1);
  }
  return tail;
}
