import { writeFileSync } from 'node:fs';

writeFileSync(process.argv[2], `${process.pid}\n`);
setTimeout(() => {}, 60_000);
