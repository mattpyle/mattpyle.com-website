import { msToNumber } from '@temporalio/common/lib/time';

const rule = (selector, message) => ({
  meta: { type: 'problem', schema: [] },
  create: (context) => ({ [selector]: (node) => context.report({ node, message }) }),
});

const LIST_QUEUES = {
  publicAuditActivities: 'QUEUE_AUDIT',
  auditActivities: 'QUEUE_AUDIT',
  findingsActivities: 'QUEUE_FINDINGS',
  watchActivities: 'QUEUE_FINDINGS_WATCH',
  checksActivities: 'QUEUE_FINDINGS_CHECKS',
  fixActivities: 'QUEUE_FIX',
};

const LONGEST_WITHOUT_HEARTBEAT = msToNumber('2 minutes');

const longStubHeartbeats = {
  meta: { type: 'problem', schema: [] },
  create: (context) => ({
    ObjectExpression(node) {
      const option = (name) => node.properties.find((property) => property.type === 'Property' && property.key.name === name);
      const limit = option('startToCloseTimeout')?.value;
      if (limit?.type !== 'Literal' || msToNumber(limit.value) <= LONGEST_WITHOUT_HEARTBEAT || option('heartbeatTimeout')) return;
      context.report({
        node: limit,
        message:
          'An activity that may run for more than 2 minutes sets a heartbeatTimeout. Without one, a dead attempt holds its slot until this limit.',
      });
    },
  }),
};

const FIXER = 'name=/^(fixerArgv|runAsFixer|cleanUpFixer)$/';

const PROXY = 'CallExpression[callee.property.name="proxyActivities"]';

export const stewardRules = {
  rules: {
    'proxy-on-its-queue': rule(
      Object.entries(LIST_QUEUES)
        .map(([list, queue]) => `${PROXY}:has(TSTypeQuery[exprName.name="${list}"]) > ObjectExpression > Property[key.name="taskQueue"]:not([value.name="${queue}"])`)
        .join(', '),
      'The queue here is not the one that serves this list of activities (src/hosted-registry.ts). No worker would run the activity, and the run would wait without an error.',
    ),
    'long-stub-heartbeats': longStubHeartbeats,
    'skipping-server-per-test': rule(
      'CallExpression[callee.name=/^before(Each)?$/] CallExpression[callee.name="createTestEnv"]',
      'Use useTestEnv() from tests/helpers/test-env.ts. It gives each test a server that can still skip time, where a run left open on a shared one can hang every later test.',
    ),
    'shared-workflow-bundle': rule(
      'Literal[value=/src\\u002fworkflows\\u002findex\\.ts$/]',
      'Use workflowBundle() from tests/helpers/workflow-bundle.ts, which compiles the workflows once for the whole run.',
    ),
    'no-queue-literal': rule(
      'Literal[value=/^steward-(light|heavy|audit|audit-fast|findings|findings-checks|findings-watch|fix)$/]',
      'Import the queue name from src/lib/task-queues.ts, so a workflow and its worker cannot differ.',
    ),
    'patch-names-a-constant': rule(
      [
        'CallExpression:matches([callee.name=/^(patched|deprecatePatch)$/], [callee.property.name=/^(patched|deprecatePatch)$/]):not([arguments.0.name=/_PATCH$/])',
        'Program > VariableDeclaration > VariableDeclarator[id.name=/_PATCH$/]',
      ].join(', '),
      'Name an exported _PATCH constant: the replay check and the patch tests find no other form.',
    ),
    'no-patch-activation-callback': rule(
      'Property[key.name="patchActivationCallback"]',
      'patched() must answer as the SDK documents: the replay check does not know about this callback.',
    ),
    'sign-steward-requests': rule(
      [
        'Program:has(Identifier[name="AUDIT_USER_AGENT"]) CallExpression[callee.name=/^(fetch|undiciFetch)$/]',
        'Property[value.name="AUDIT_USER_AGENT"]:matches([key.value=/^user-agent$/i], [key.name=/^user-agent$/i])',
      ].join(', '),
      "Send Steward's own requests through stewardFetch or signingFetch, which sign them. A plain fetch under this user agent goes out unsigned.",
    ),
    'fixer-user-only': rule(
      `:matches(Literal[value="sudo"], CallExpression[callee.${FIXER}], ImportSpecifier[imported.${FIXER}])`,
      'Only the fix attempt and the fix review run commands as the fixer user.',
    ),
    'publish-not-as-fixer': rule(
      `:matches(FunctionDeclaration, VariableDeclarator)[id.name="fixPublish"] :matches(Literal[value="sudo"], Identifier[${FIXER}])`,
      'fixPublish holds a live token, so it runs nothing as the fixer user.',
    ),
    'temporal-client-by-verb': rule(
      'CallExpression[callee.object.name=/^(Native)?Connection$/][callee.property.name=/^(connect|lazy)$/]',
      'Open a client with openTemporal in src/lib/temporal-verbs.ts, which gives a verb that only reads the read-only key.',
    ),
  },
};
