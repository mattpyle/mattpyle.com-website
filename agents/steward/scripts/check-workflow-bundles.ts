import { checkWorkflowBundles } from '../src/lib/workflow-bundle-files.js';

try {
  for (const each of await checkWorkflowBundles(process.argv[2])) {
    console.log(`workflow bundle ${each.role}: ${each.file} replays ${each.fixture}`);
  }
} catch (err) {
  console.error(`workflow bundle check failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
