import { writeWorkflowBundles } from '../src/lib/workflow-bundle-files.js';

const written = await writeWorkflowBundles(process.argv[2]);
for (const bundle of written) {
  console.log(`workflow bundle ${bundle.role}: ${bundle.file} sha256 ${bundle.sha256} (${bundle.bytes} bytes)`);
}
