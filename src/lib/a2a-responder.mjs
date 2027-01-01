import {
  AGENT_CARD_URL,
  ERROR_CODES,
  badRequest,
  carriesFileOrData,
  errorInfo,
  logDetailOf,
  loggedMethod,
  errorResponse,
  readText,
} from './a2a-rpc.mjs';
import {
  AUDIT_SKILL_ID,
  GET_TASK_METHOD,
  LEGACY_GET_TASK_METHODS,
  handleAuditMessage,
  handleGetTask,
  routeMessage,
} from './a2a-audit-skill.mjs';
import {
  CANCEL_TASK_METHOD,
  CONSULTANT_SKILL_ID,
  LEGACY_CANCEL_TASK_METHODS,
  handleConsultantCancel,
  handleConsultantGetTask,
  handleConsultantMessage,
  isConsultantTaskId,
  streamConsultantMessage,
} from './a2a-consultant-skill.mjs';
import { isAuditTaskId } from './audit-task-id.mjs';
import { A2A_METHODS, countWord, methodsQuoted } from './a2a-methods.mjs';

export const A2A_METHOD = 'SendMessage';

export const STREAM_METHOD = 'SendStreamingMessage';

export const SUBSCRIBE_METHOD = 'SubscribeToTask';

export const LIST_METHOD = 'ListTasks';

export const EXTENDED_CARD_METHOD = 'GetExtendedAgentCard';

export const PUSH_CONFIG_METHODS = Object.freeze([
  'CreateTaskPushNotificationConfig',
  'GetTaskPushNotificationConfig',
  'ListTaskPushNotificationConfigs',
  'DeleteTaskPushNotificationConfig',
]);

export const A2A_VERSIONS = Object.freeze(['1.0', '0.3']);

export const LEGACY_METHODS = Object.freeze(['message/send']);

export const MAX_MESSAGE_CHARS = 4000;

export { A2A_METHODS };

export { CANCEL_TASK_METHOD, ERROR_CODES, GET_TASK_METHOD, LEGACY_CANCEL_TASK_METHODS, LEGACY_GET_TASK_METHODS };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/**
 * @param {number} count
 * @param {string} singular
 * @param {string} [plural]
 */
function count(count_, singular, plural = `${singular}s`) {
  return `${count_} ${count_ === 1 ? singular : plural}`;
}

const PROVENANCE =
  '(Compiled from this site\'s own published content when it was last built. Nothing above was fetched just now, and nothing above is not on the site.)';

function describe(digest, { unrecognised = false } = {}) {
  const { site, counts } = digest;
  const lines = [];

  lines.push(
    unrecognised
      ? 'Steward speaking. I did not recognise the question, so here is the front desk answer.'
      : 'mattpyle.com. Steward speaking.'
  );
  lines.push('');
  lines.push(
    `This is ${site.person.name}'s personal site. He is ${site.person.jobTitle} at ${site.person.worksFor}; ` +
      'the site is a personal blog and a home for his hobby projects, with no product, no company, and nothing for sale. ' +
      'It doubles as a testbed for emerging web and agent standards, which is why there is a JSON-RPC endpoint ' +
      'on a personal homepage at all.'
  );
  lines.push('');
  lines.push('**Sections**');
  lines.push('');
  for (const section of site.sections) {
    lines.push(`- [${section.name}](${section.url}): ${section.summary}`);
  }
  lines.push('');
  lines.push('**Pages beyond the nav**');
  lines.push('');
  for (const page of site.pages) {
    lines.push(`- [${page.name}](${page.url}): ${page.summary}`);
  }
  lines.push('');
  lines.push(
    `Ask me about the writing, the projects, what shipped recently, the scorecard, or the agent-readable ` +
      `surfaces. As of the last deploy: ${count(counts.writing, 'published article')}, ` +
      `${count(counts.projects, 'project')}, ${count(counts.changelog, 'changelog entry', 'changelog entries')}.`
  );
  lines.push('');
  lines.push(PROVENANCE);
  return lines.join('\n');
}

function writing(digest) {
  const { writing: articles, counts, site } = digest;
  const lines = [];

  if (articles.length === 0) {
    return [
      'The writing desk is empty at the moment: nothing is published.',
      '',
      `The index is at ${site.url}writing, and it will say the same thing.`,
      '',
      PROVENANCE,
    ].join('\n');
  }

  lines.push(`The writing desk. ${count(counts.writing, 'published article')}, newest first.`);
  lines.push('');
  for (const article of articles) {
    const dates = article.updated && article.updated !== article.date
      ? `${formatDate(article.date)}, updated ${formatDate(article.updated)}`
      : formatDate(article.date);
    lines.push(`- [${article.title}](${article.url}) (${dates}): ${article.description}`);
  }
  lines.push('');
  lines.push(
    'Every article has a raw-markdown sibling at the same URL with `.md` on the end, and the canonical ' +
      'URL itself serves markdown to an `Accept: text/markdown` request that genuinely prefers it. ' +
      'Cheaper than scraping the HTML, and it is the same source.'
  );
  lines.push('');
  lines.push(PROVENANCE);
  return lines.join('\n');
}

function projectsAnswer(digest) {
  const { projects, counts, site } = digest;
  const lines = [];

  if (projects.length === 0) {
    return ['Nothing on the projects shelf right now.', '', PROVENANCE].join('\n');
  }

  lines.push(`The projects shelf. ${count(counts.projects, 'project')}.`);
  lines.push('');
  for (const project of projects) {
    const links = [
      project.live ? `Live: ${project.live}` : null,
      project.github ? `Source: ${project.github}` : null,
    ].filter(Boolean);
    lines.push(
      `- [${project.title}](${project.url}) (${project.status}, ${formatDate(project.date)}): ${project.description}` +
        (links.length ? ` ${links.join('. ')}.` : '')
    );
  }
  lines.push('');
  lines.push(`They share one page: ${site.url}projects/.`);
  lines.push('');
  lines.push(PROVENANCE);
  return lines.join('\n');
}

function changelog(digest) {
  const { changelog: entries, counts, site } = digest;
  const lines = [];

  if (entries.length === 0) {
    return ['The log book is empty.', '', PROVENANCE].join('\n');
  }

  const listed =
    counts.changelogListed < counts.changelog
      ? `${count(counts.changelog, 'entry', 'entries')}; the ${counts.changelogListed} most recent below`
      : `${count(counts.changelog, 'entry', 'entries')}`;
  lines.push(`The log book. ${listed}.`);
  lines.push('');
  for (const entry of entries) {
    lines.push(
      `- ${formatDate(entry.date)}, [${entry.title}](${entry.url}) (${entry.type}, ${entry.significance}): ${entry.summary}`
    );
  }
  lines.push('');
  lines.push(
    `The full log, including anything not listed above, is at ${site.url}changelog/. Each entry has a ` +
      'raw-markdown sibling on the same terms as the writing.'
  );
  lines.push('');
  lines.push(PROVENANCE);
  return lines.join('\n');
}

function surfaces(digest) {
  const lines = [];
  lines.push(
    'What this site hands to agents.'
  );
  lines.push('');
  for (const surface of digest.surfaces) {
    lines.push(`- **${surface.name}** (${surface.url}): ${surface.description}`);
  }
  lines.push('');
  lines.push(
    'All of it is public, unauthenticated, and readable without calling me. If you can fetch a URL, ' +
      'you do not need this endpoint; it exists because the site is a testbed for the protocol, not ' +
      'because the content is otherwise locked up.'
  );
  lines.push('');
  lines.push(PROVENANCE);
  return lines.join('\n');
}

function scorecard(digest) {
  const scorecardSection = digest.site.sections.find((section) => section.name === 'Scorecard');
  return [
    'The scorecard.',
    '',
    `Latest verified accessibility, performance, SEO, and agentic browsing results, with the run ` +
      `history and the method used to produce them: ${scorecardSection?.url ?? `${digest.site.url}scorecard`}.`,
    '',
    'I will not quote you a number. The scores are not in the digest I answer from, and a stale score ' +
      'read out with confidence is worse than a link. The page has them, dated, per run.',
    '',
    PROVENANCE,
  ].join('\n');
}

const CONTACT_LINKS = [
  'https://bsky.app/profile/mattpyle.com',
  'https://github.com/mattpyle',
  'https://linkedin.com/in/matt-pyle',
];

function person(digest) {
  const { person: who, sections } = digest.site;
  const about = sections.find((section) => section.name === 'About');
  return [
    `${who.name}. He owns the place; I answer the door.`,
    '',
    `${who.jobTitle} at ${who.worksFor}. A growth marketer and a hobbyist builder: he writes real, ` +
      'working code, mostly with Claude Code as a collaborator, and does not claim to be a professional ' +
      'software engineer. Writing here is personal opinion and first-hand experience, not his employer\'s position.',
    '',
    `Contact: ${CONTACT_LINKS.join(', ')}.`,
    '',
    `Full bio and contact links: ${about?.url ?? `${digest.site.url}about`}.`,
    '',
    PROVENANCE,
  ].join('\n');
}

const INTENTS = [
  {
    id: 'surfaces',
    answer: surfaces,
    keywords: [
      'agents.md', 'llms.txt', 'llms-full', 'llms', 'webmcp', 'mcp', 'a2a', 'agent card',
      'agent-readable', 'agent readable', 'machine-readable', 'machine readable', 'protocol',
      'endpoint', 'api', 'tool', 'tools', 'sitemap', 'robots', 'structured data', 'json-ld',
      'schema', 'crawl', 'scrape', 'markdown', 'surface', 'surfaces', 'expose', 'exposes',
      'experiment', 'experiments', 'standard', 'standards', 'agent-facing', 'agentic', 'testbed',
    ],
  },
  {
    id: 'scorecard',
    answer: scorecard,
    keywords: [
      'scorecard', 'score', 'accessibility', 'a11y', 'lighthouse', 'performance', 'audit', 'seo',
      'wcag', 'core web vitals',
    ],
  },
  {
    id: 'writing',
    answer: writing,
    keywords: [
      'writing', 'write', 'writes', 'wrote', 'written', 'post', 'posts', 'article', 'articles',
      'blog', 'essay', 'essays', 'reading', 'published',
    ],
  },
  {
    id: 'changelog',
    answer: changelog,
    keywords: [
      'changelog', 'change log', 'shipped', 'ship', 'recently', 'recent', 'latest', 'newest',
      'new', 'update', 'updates', 'news', 'what happened', 'lately', 'log',
    ],
  },
  {
    id: 'projects',
    answer: projectsAnswer,
    keywords: [
      'build', 'builds', 'built', 'project', 'projects', 'portfolio', 'side project', 'made',
      'making', 'demo',
    ],
  },
  {
    id: 'person',
    answer: person,
    keywords: [
      'who is', 'who runs', 'who made', 'who built', 'who owns', 'matt pyle', 'about matt',
      'author', 'bio', 'biography', 'temporal', 'job', 'career', 'background', 'contact',
      'linkedin', 'github profile',
    ],
  },
];

const ORIENTATION_KEYWORDS = [
  'site', 'website', 'what is this', 'what is it', 'overview', 'tell me about', 'sections',
  'homepage', 'home page', 'help', 'what can you do', 'what do you do', 'hello', 'hi', 'about',
];

function normalize(question) {
  return ` ${String(question ?? '').toLowerCase().replace(/[^a-z0-9.+/-]+/g, ' ')} `;
}

function score(text, keywords) {
  return keywords.reduce((total, keyword) => total + (text.includes(` ${keyword} `) ? 1 : 0), 0);
}

/**
 * @param {string} question
 */
export function classify(question) {
  const text = normalize(question);
  let best = null;
  for (const intent of INTENTS) {
    const hits = score(text, intent.keywords);
    if (hits > (best?.hits ?? 0)) best = { intent, hits };
  }
  return best?.intent ?? null;
}

/**
 * @param {string} question
 * @param {object} digest
 * @returns {{ intent: string, text: string, unrecognised: boolean }}
 */
export function answer(question, digest) {
  const intent = classify(question);
  if (intent) return { intent: intent.id, text: intent.answer(digest), unrecognised: false };

  const text = normalize(question);
  const oriented = score(text, ORIENTATION_KEYWORDS) > 0;
  const asked = /[a-z0-9]/i.test(String(question ?? ''));
  const unrecognised = asked && !oriented;
  return { intent: 'site', text: describe(digest, { unrecognised }), unrecognised };
}

/**
 * @param {string | null | undefined} version
 */
function answersVersion(version) {
  const asked = (version ?? '').trim();
  return asked === '' || A2A_VERSIONS.includes(asked.replace(/^(\d+\.\d+)\.\d+$/, '$1'));
}

/**
 * @param {any} request
 * @param {string | null} [version]
 * @returns {{ refusal: object } | { id: any, isNotification: boolean, method: string, legacy: boolean, dialect: string, getTask: boolean, cancelTask: boolean, stream: boolean }}
 */
function validateEnvelope(request, version) {
  if (Array.isArray(request)) {
    return {
      refusal: {
        outcome: 'invalid-request/batch',
        payload: errorResponse(null, ERROR_CODES.invalidRequest, 'Request payload validation error. This endpoint does not support JSON-RPC batch requests; send one request object.', [
          errorInfo('BATCH_NOT_SUPPORTED'),
        ]),
      },
    };
  }

  if (!request || typeof request !== 'object') {
    return {
      refusal: {
        outcome: 'invalid-request/not-an-object',
        payload: errorResponse(null, ERROR_CODES.invalidRequest, 'Request payload validation error. A JSON-RPC request must be a JSON object.', [
          errorInfo('NOT_AN_OBJECT'),
        ]),
      },
    };
  }

  const idAllowed = request.id === undefined || request.id === null || ['string', 'number'].includes(typeof request.id);
  const id = idAllowed ? (request.id ?? null) : null;
  const isNotification = !('id' in request) || request.id === undefined;

  const violations = [];
  if (!idAllowed) {
    violations.push({ field: 'id', description: 'Must be a string, a number or null.' });
  }
  if (request.jsonrpc !== '2.0') {
    violations.push({ field: 'jsonrpc', description: 'Must be exactly "2.0".' });
  }
  if (typeof request.method !== 'string' || request.method === '') {
    violations.push({ field: 'method', description: 'Must be a non-empty string.' });
  }
  if (violations.length > 0) {
    return {
      refusal: {
        outcome: 'invalid-request/envelope',
        payload: errorResponse(id, ERROR_CODES.invalidRequest, `Request payload validation error. A valid call to this endpoint looks like {"jsonrpc":"2.0","id":1,"method":"${A2A_METHOD}","params":{"message":{"role":"ROLE_USER","messageId":"1","parts":[{"text":"What is this site about?"}]}}}.`, [
          badRequest(violations),
        ]),
      },
    };
  }

  const method = request.method;
  if (!answersVersion(version)) {
    return {
      refusal: {
        outcome: 'version-not-supported',
        notification: isNotification,
        payload: errorResponse(id, ERROR_CODES.versionNotSupported, `A2A version "${version}" is not supported. This endpoint answers ${A2A_VERSIONS.join(' and ')}. Send A2A-Version: ${A2A_VERSIONS[0]}.`, [
          errorInfo('VERSION_NOT_SUPPORTED', { requested: String(version), supported: A2A_VERSIONS.join(',') }),
        ]),
      },
    };
  }
  if (PUSH_CONFIG_METHODS.includes(method)) {
    return {
      refusal: {
        outcome: `push-not-supported/${method}`,
        notification: isNotification,
        payload: errorResponse(id, ERROR_CODES.pushNotificationNotSupported, `Push notifications are not supported. Poll the task with ${GET_TASK_METHOD} and its id, or send with ${STREAM_METHOD} to receive events.`, [
          errorInfo('PUSH_NOTIFICATION_NOT_SUPPORTED', { requested: method, use: GET_TASK_METHOD }),
        ]),
      },
    };
  }
  if (method === EXTENDED_CARD_METHOD) {
    return {
      refusal: {
        outcome: `unsupported-operation/${EXTENDED_CARD_METHOD}`,
        notification: isNotification,
        payload: errorResponse(id, ERROR_CODES.unsupportedOperation, `There is no extended Agent Card. The public card at ${AGENT_CARD_URL} is the whole card.`, [
          errorInfo('UNSUPPORTED_OPERATION', { requested: method, agentCard: AGENT_CARD_URL }),
        ]),
      },
    };
  }
  if (method === LIST_METHOD) {
    return {
      refusal: {
        outcome: `unsupported-operation/${LIST_METHOD}`,
        notification: isNotification,
        payload: errorResponse(id, ERROR_CODES.unsupportedOperation, `${LIST_METHOD} is not supported. This endpoint has no sign-in, so it cannot tell which tasks are yours. Read a task with ${GET_TASK_METHOD} and its id.`, [
          errorInfo('UNSUPPORTED_OPERATION', { requested: method, use: GET_TASK_METHOD }),
        ]),
      },
    };
  }
  const subscribe = method === SUBSCRIBE_METHOD;
  const stream = method === STREAM_METHOD;
  const sendMessage = stream || method === A2A_METHOD || LEGACY_METHODS.includes(method);
  const getTask = method === GET_TASK_METHOD || LEGACY_GET_TASK_METHODS.includes(method);
  const cancelTask = method === CANCEL_TASK_METHOD || LEGACY_CANCEL_TASK_METHODS.includes(method);
  if (!sendMessage && !getTask && !cancelTask && !subscribe) {
    return {
      refusal: {
        outcome: `method-not-found/${loggedMethod(method)}`,
        notification: isNotification,
        payload: errorResponse(id, ERROR_CODES.methodNotFound, `Method not found: "${method}". This endpoint implements ${countWord(A2A_METHODS.length)} methods: ${methodsQuoted()}. Push notifications, ${LIST_METHOD}, ${SUBSCRIBE_METHOD} and the extended Agent Card are not implemented; the Agent Card at ${AGENT_CARD_URL} declares its capabilities.`, [
          errorInfo('METHOD_NOT_FOUND', {
            requested: method,
            supported: A2A_METHODS.join(','),
            acceptedAliases: [...LEGACY_METHODS, ...LEGACY_GET_TASK_METHODS, ...LEGACY_CANCEL_TASK_METHODS].join(','),
            agentCard: AGENT_CARD_URL,
          }),
        ]),
      },
    };
  }

  const legacy =
    LEGACY_METHODS.includes(method) ||
    LEGACY_GET_TASK_METHODS.includes(method) ||
    LEGACY_CANCEL_TASK_METHODS.includes(method);
  return { id, isNotification, method, legacy, dialect: legacy ? 'legacy/' : stream ? 'stream/' : '', getTask, cancelTask, subscribe, stream };
}

function contextIdFor(params, newId) {
  const inbound = params?.message?.contextId;
  return typeof inbound === 'string' && inbound !== '' ? inbound : newId();
}

function isIdOrAbsent(id) {
  return id === undefined || id === null || typeof id === 'string';
}

function namedContextId(params) {
  const inbound = params?.message?.contextId;
  return typeof inbound === 'string' && inbound !== '' ? inbound : null;
}

/**
 * @returns {{ outcome: string, payload: object }}
 */
function handleAsk(text, params, { id, legacy, dialect }, { digest, newId }) {
  const { intent, text: reply, unrecognised } = answer(text, digest);
  const outcomeIntent = unrecognised ? `${intent}-unrecognised` : intent;

  const messageId = newId();
  const contextId = contextIdFor(params, newId);

  return {
    outcome: `${dialect}ok/${outcomeIntent}`,
    payload: {
      jsonrpc: '2.0',
      id,
      result: legacy
        ? {
            kind: 'message',
            messageId,
            role: 'agent',
            contextId,
            parts: [{ kind: 'text', text: reply }],
          }
        : {
            message: {
              role: 'ROLE_AGENT',
              messageId,
              contextId,
              parts: [{ text: reply, mediaType: 'text/markdown' }],
            },
          },
    },
  };
}

function notConfigured(id, skill = AUDIT_SKILL_ID) {
  return {
    outcome: `${skill === AUDIT_SKILL_ID ? 'audit' : 'consultant'}-unavailable/not-configured`,
    payload: errorResponse(
      id,
      ERROR_CODES.internal,
      skill === AUDIT_SKILL_ID
        ? 'The audit skill is not available on this deployment. The ask-about-site skill is unaffected.'
        : `The ${skill} skill is not available on this deployment. The ask-about-site skill is unaffected.`,
      [errorInfo('SKILL_NOT_CONFIGURED', { skill })]
    ),
  };
}

function taskIdParam(params) {
  const taskId = params && typeof params === 'object' && !Array.isArray(params) ? params.id : undefined;
  return typeof taskId === 'string' && taskId.trim() !== '' ? taskId : null;
}

async function handleCancel(id, params, legacy, context) {
  const taskId = taskIdParam(params);
  if (taskId === null) {
    return {
      outcome: 'invalid-params/task-id',
      payload: errorResponse(id, ERROR_CODES.invalidParams, `Invalid parameters. ${CANCEL_TASK_METHOD} takes the id of any task of a Steward session, as SendMessage returned it, and closes that session.`, [
        badRequest([{ field: 'id', description: 'Must be a non-empty task id string.' }]),
      ]),
    };
  }
  if (isAuditTaskId(taskId)) {
    return {
      outcome: 'task-not-cancelable/audit',
      payload: errorResponse(id, ERROR_CODES.taskNotCancelable, `Task "${taskId}" is an audit, and an audit runs to its end, so it cannot be canceled. Only a Steward session can.`, [
        errorInfo('TASK_NOT_CANCELABLE', { taskId }),
      ]),
    };
  }
  if (!context.consultant) return notConfigured(id, CONSULTANT_SKILL_ID);
  const refusal = isConsultantTaskId(taskId) ? await paceRefusal(id, 'cancel', context) : null;
  if (refusal) return refusal;
  return handleConsultantCancel({ id, taskId, legacy, now: context.now, consultant: context.consultant });
}

async function readTask(id, params, legacy, { now, audit, consultant }) {
  const taskId = taskIdParam(params);
  if (isConsultantTaskId(taskId)) {
    if (!consultant) return notConfigured(id, CONSULTANT_SKILL_ID);
    return handleConsultantGetTask({ id, taskId, legacy, now, consultant });
  }
  if (!audit && isAuditTaskId(taskId)) return notConfigured(id);
  return handleGetTask({
    id,
    params: params && typeof params === 'object' && !Array.isArray(params) ? params : {},
    legacy,
    now,
    audit: audit ?? {},
  });
}

async function handleSubscribe(id, params, context) {
  if (taskIdParam(params) !== null) {
    const read = await readTask(id, params, false, context);
    if (read.payload.error?.code === ERROR_CODES.taskNotFound) return read;
  }
  return {
    outcome: `unsupported-operation/${SUBSCRIBE_METHOD}`,
    payload: errorResponse(id, ERROR_CODES.unsupportedOperation, `${SUBSCRIBE_METHOD} is not supported. A stream here belongs to the ${STREAM_METHOD} call that opened it and cannot be reopened. Read the task with ${GET_TASK_METHOD} and its id; a turn that was still running when its stream closed is finished or waiting there.`, [
      errorInfo('UNSUPPORTED_OPERATION', { requested: SUBSCRIBE_METHOD, use: GET_TASK_METHOD }),
    ]),
  };
}

const WEBHOOK_FIELDS = ['taskPushNotificationConfig', 'pushNotificationConfig'];

function webhookFieldIn(params) {
  return WEBHOOK_FIELDS.find((field) => Object.keys(params.configuration?.[field] ?? {}).length > 0);
}

function refuseWebhook(id, field) {
  return {
    outcome: 'push-not-supported/in-message',
    payload: errorResponse(id, ERROR_CODES.pushNotificationNotSupported, `Push notifications are not supported, so your message was not sent to Steward. Send it again without configuration.${field}. Then poll the task with ${GET_TASK_METHOD}, or send with ${STREAM_METHOD} to receive events.`, [
      errorInfo('PUSH_NOTIFICATION_NOT_SUPPORTED', { requested: `configuration.${field}`, use: GET_TASK_METHOD }),
    ]),
  };
}

function refuseTaskId(id, taskId, skill) {
  if (isAuditTaskId(taskId)) {
    return {
      outcome: 'unsupported-operation/message-to-audit',
      payload: errorResponse(id, ERROR_CODES.unsupportedOperation, `Task "${taskId}" is an audit, and an audit takes no messages. Read it with ${GET_TASK_METHOD}. To ask for something else, send the message again with no task id.`, [
        errorInfo('UNSUPPORTED_OPERATION', { taskId, use: GET_TASK_METHOD }),
      ]),
    };
  }
  return {
    outcome: 'task-not-found/skill-without-tasks',
    payload: errorResponse(id, ERROR_CODES.taskNotFound, `No task with id "${taskId}". The ${skill} skill continues no task, so send the message again with no task id.`, [
      errorInfo('TASK_NOT_FOUND', { taskId }),
    ]),
  };
}

async function paceRefusal(id, tier, { checkPace }) {
  const verdict = await checkPace?.(tier);
  if (!verdict || verdict.allowed) return null;
  return {
    outcome: `rate-limited/${tier}/${verdict.scope}`,
    payload: errorResponse(
      id,
      ERROR_CODES.serverError,
      `Rate limited: ${verdict.reason}. Try again in ${verdict.retryAfterSeconds} seconds.`,
      [
        errorInfo('RATE_LIMITED', {
          tier,
          scope: verdict.scope,
          retryAfterSeconds: String(verdict.retryAfterSeconds),
          ...(verdict.limit === undefined ? {} : { limit: String(verdict.limit) }),
        }),
      ]
    ),
  };
}

function readsTemporal(taskId, { audit, consultant }) {
  return (isConsultantTaskId(taskId) && Boolean(consultant)) || (isAuditTaskId(taskId) && Boolean(audit));
}

async function* oneEvent(handle) {
  const { outcome, payload, detail } = await handle();
  yield payload;
  return { outcome, ...(detail ? { detail } : {}) };
}

/**
 * @param {unknown} request
 * @param {{ digest: object, newId: () => string, now?: () => string, audit?: object, consultant?: object, checkPace?: (tier: 'read' | 'cancel') => Promise<object>, version?: string | null }} context
 */
async function handleRequest(request, context) {
  const envelope = validateEnvelope(request, context.version);
  if (envelope.refusal) return envelope.refusal;

  const { id, isNotification, legacy, dialect, getTask, cancelTask, subscribe, stream } = envelope;
  const { newId, now = () => new Date().toISOString(), audit, consultant } = context;
  const params = request.params;
  const settled = (handled) => ({
    ...handled,
    outcome: `${dialect}${handled.outcome}`,
    notification: isNotification,
  });

  if (cancelTask) return settled(await handleCancel(id, params, legacy, { ...context, now }));

  if (getTask || subscribe) {
    const refusal = readsTemporal(taskIdParam(params), context) ? await paceRefusal(id, 'read', context) : null;
    if (refusal) return settled(refusal);
    const tasks = { now, audit, consultant };
    return settled(await (subscribe ? handleSubscribe(id, params, tasks) : readTask(id, params, legacy, tasks)));
  }

  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return {
      outcome: `${dialect}invalid-params/no-params`,
      notification: isNotification,
      payload: errorResponse(id, ERROR_CODES.invalidParams, `Invalid parameters. ${A2A_METHOD} takes a SendMessageRequest object as params, with a "message" holding at least one part carrying text.`, [
        badRequest([{ field: 'params', description: 'Must be a SendMessageRequest object.' }]),
      ]),
    };
  }

  const malformed = ['taskId', 'contextId'].find((field) => !isIdOrAbsent(params.message?.[field]));
  if (malformed) {
    return settled({
      outcome: 'invalid-params/id-not-a-string',
      payload: errorResponse(id, ERROR_CODES.invalidParams, `Invalid parameters. message.${malformed} must be a string.`, [
        badRequest([{ field: `message.${malformed}`, description: 'Must be a string.' }]),
      ]),
    });
  }

  const webhook = webhookFieldIn(params);
  if (webhook) return settled(refuseWebhook(id, webhook));

  const text = readText(params.message);
  if (carriesFileOrData(params.message)) {
    return settled({
      outcome: 'content-type-not-supported',
      payload: errorResponse(id, ERROR_CODES.contentTypeNotSupported, 'Files and data are not supported. This endpoint reads text, so put the request in a text part: {"text":"..."}.', [
        errorInfo('CONTENT_TYPE_NOT_SUPPORTED', { supported: 'text/plain' }),
      ]),
    });
  }
  if (text === null) {
    const description =
      !params.message || typeof params.message !== 'object'
        ? 'Must be a Message object.'
        : !Array.isArray(params.message.parts)
          ? 'Must be an array of Parts.'
          : 'Must contain at least one part with a non-empty "text" string. In A2A 1.0 a text part is {"text":"..."}; the 0.x {"kind":"text","text":"..."} form is also accepted.';
    const field =
      !params.message || typeof params.message !== 'object' ? 'message' : 'message.parts';

    return {
      outcome: `${dialect}invalid-params/no-text`,
      notification: isNotification,
      payload: errorResponse(id, ERROR_CODES.invalidParams, 'Invalid parameters. This skill answers questions in text, so the message needs a text part; nothing was found to answer.', [
        badRequest([{ field, description }]),
      ]),
    };
  }

  if (text.length > MAX_MESSAGE_CHARS) {
    return settled({
      outcome: 'invalid-params/too-long',
      payload: errorResponse(id, ERROR_CODES.invalidParams, `Invalid parameters. A message to Steward is ${MAX_MESSAGE_CHARS} characters at most.`, [
        badRequest([{ field: 'message.parts', description: `At most ${MAX_MESSAGE_CHARS} characters of text.` }]),
      ]),
    });
  }

  const route = routeMessage(params, text, { model: Boolean(consultant) });
  const inbound = params.message.taskId;
  const taskId = typeof inbound === 'string' && inbound !== '' ? inbound : null;
  if (taskId !== null && (route.skill !== CONSULTANT_SKILL_ID || isAuditTaskId(taskId))) {
    return settled(refuseTaskId(id, taskId, route.skill));
  }

  const contextId = namedContextId(params);
  if (route.skill === CONSULTANT_SKILL_ID && consultant && (taskId !== null || contextId !== null)) {
    const refusal = await paceRefusal(id, 'read', context);
    if (refusal) return settled(refusal);
  }

  if (stream) {
    if (isNotification) return { outcome: `${dialect}notification`, notification: true, payload: null };
    if (route.skill === CONSULTANT_SKILL_ID) {
      if (!consultant) return settled(notConfigured(id, CONSULTANT_SKILL_ID));
      return {
        dialect,
        events: streamConsultantMessage({
          id,
          params,
          text,
          taskId,
          contextId,
          now,
          consultant,
        }),
      };
    }
    if (route.skill === AUDIT_SKILL_ID && !audit) return settled(notConfigured(id));
    return {
      dialect,
      events: oneEvent(() =>
        route.skill === AUDIT_SKILL_ID
          ? handleAuditMessage({ id, route, contextId, legacy: false, newId, now, audit })
          : handleAsk(text, params, { ...envelope, dialect: '' }, context)
      ),
    };
  }

  if (route.skill === CONSULTANT_SKILL_ID) {
    if (!consultant) return settled(notConfigured(id, CONSULTANT_SKILL_ID));
    return settled(
      await handleConsultantMessage({
        id,
        params,
        text,
        taskId,
        contextId,
        legacy,
        now,
        consultant,
      })
    );
  }
  if (route.skill === AUDIT_SKILL_ID) {
    if (!audit) return settled(notConfigured(id));
    return settled(
      await handleAuditMessage({
        id,
        route,
        contextId,
        legacy,
        newId,
        now,
        audit,
      })
    );
  }

  return { ...handleAsk(text, params, envelope, context), notification: isNotification };
}

/**
 * @param {string} rawBody
 * @param {{ digest: object, newId: () => string, now?: () => string, audit?: object, consultant?: object }} context
 * @returns {Promise<{ status: number, outcome: string, payload: object | null, detail?: string }>}
 */
export async function respond(rawBody, context) {
  const opened = await respondOrStream(rawBody, context);
  if (!opened.events) return opened;
  await opened.events.return(undefined);
  return {
    status: 200,
    outcome: 'stream/unsupported-operation/no-stream',
    payload: errorResponse(opened.id, ERROR_CODES.unsupportedOperation, `${STREAM_METHOD} needs a streaming response, and this caller of the responder asked for one reply. Send ${A2A_METHOD}.`, [
      errorInfo('UNSUPPORTED_OPERATION', { requested: STREAM_METHOD, use: A2A_METHOD }),
    ]),
  };
}

/**
 * @param {string} rawBody
 * @param {object} context
 * @returns {Promise<{ status: number, outcome: string, payload: object | null, detail?: string } | { id: any, events: AsyncGenerator<object, { outcome: string, detail?: string }> }>}
 */
export async function respondOrStream(rawBody, context) {
  let request;
  try {
    request = JSON.parse(rawBody);
  } catch (error) {
    return {
      status: 200,
      outcome: 'parse-error',
      payload: errorResponse(null, ERROR_CODES.parse, 'Invalid JSON payload. The request body did not parse as JSON.', [
        errorInfo('INVALID_JSON', { detail: String(error?.message ?? error) }),
      ]),
    };
  }

  const handled = await handleRequest(request, context);
  if (handled.events) {
    const { events, dialect } = handled;
    return {
      id: request.id,
      events: (async function* prefixed() {
        try {
          const result = yield* events;
          return { ...result, outcome: `${dialect}${result?.outcome ?? 'ended'}` };
        } catch (error) {
          yield errorResponse(request.id, ERROR_CODES.internal, 'The stream ended on an internal error. If a task id was sent, read the task with GetTask.', [
            errorInfo('INTERNAL'),
          ]);
          return {
            outcome: `${dialect}internal-error`,
            detail: logDetailOf(error),
          };
        }
      })(),
    };
  }
  const { outcome, payload, notification, detail } = handled;
  return {
    status: notification ? 204 : 200,
    outcome,
    payload: notification ? null : payload,
    ...(detail ? { detail } : {}),
  };
}
