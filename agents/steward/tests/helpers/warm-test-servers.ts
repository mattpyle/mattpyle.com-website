import { createLocalEnv, createTestEnv } from './test-env.js';

for (const create of [createTestEnv, createLocalEnv]) {
  const env = await create();
  await env.teardown();
}
