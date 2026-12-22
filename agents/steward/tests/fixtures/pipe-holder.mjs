import { spawn } from 'node:child_process';

const started = process.env.PIPE_HOLDER_STARTED ?? '';
const tell = started && `require('node:fs').writeFileSync(${JSON.stringify(started)}, process.pid + '\\n');`;
const holder = `process.stdout.write('holder ' + process.pid + '\\n', () => { ${tell} }); setTimeout(() => {}, 30_000)`;
const middle = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { stdio: 'inherit', detached: true }).unref()`;

spawn(process.execPath, ['-e', middle], { stdio: 'inherit' });
setInterval(() => {}, 1_000);
