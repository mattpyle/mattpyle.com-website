import { spawn } from 'node:child_process';

const holder = `
const { PIPE_HOLDER_STARTED: started } = process.env;
process.stdout.write('holder ' + process.pid + '\\n', () => {
  if (started) require('node:fs').writeFileSync(started, process.pid + '\\n');
});
setTimeout(() => {}, 30_000);
`;
const middle = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { stdio: 'inherit', detached: true }).unref()`;

spawn(process.execPath, ['-e', middle], { stdio: 'inherit' });
setInterval(() => {}, 1_000);
