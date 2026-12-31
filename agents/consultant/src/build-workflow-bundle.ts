import fs from 'node:fs/promises';
import { buildWorkflowBundle, replay, workflowSource, BUNDLE_ENV } from './workflow-bundle.js';

const [file, historyFile, workflowId] = process.argv.slice(2);
if (!file || !historyFile || !workflowId) {
  throw new Error('usage: build-workflow-bundle.ts <bundle file> <recorded history> <workflow id>');
}
const code = await buildWorkflowBundle();
await fs.writeFile(file, code, 'utf8');
await replay(workflowSource({ [BUNDLE_ENV]: file }), historyFile, workflowId);
console.log(`workflow bundle: ${file} (${Buffer.byteLength(code)} bytes) replays ${historyFile}`);
