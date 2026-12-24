import fs from 'node:fs';

const [, , mode, asked] = process.argv;
const say = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const use = () => say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } });

use();
if (mode === 'busy' || mode === 'busy-answers') setInterval(use, 50);
if (mode === 'heartbeats') setInterval(() => say({ type: 'tool_progress', tool_use_id: 't1-heartbeat-0', tool_name: 'Bash', heartbeat: true }), 50);

const answers = mode === 'answers' || mode === 'busy-answers' || mode === 'heartbeats';
let told = false;
setInterval(() => {
  if (told || !fs.existsSync(asked)) return;
  told = true;
  if (answers) say({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.25, num_turns: 2 });
  if (mode === 'exits') process.exit(130);
}, 20);
