import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const [host, port, marker, holdMs] = process.argv.slice(2);
const PAGE = '<!doctype html><html lang="en"><head><title>Drain check</title></head><body><h1>Drain check</h1></body></html>';

let held = false;

createServer((request, response) => {
  const reply = () => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  };
  if (held) {
    reply();
    return;
  }
  held = true;
  writeFileSync(marker, `${new Date().toISOString()} ${request.method} ${request.url}\n`);
  setTimeout(reply, Number(holdMs));
}).listen(Number(port), host, () => {
  console.log(`slow target on http://${host}:${port}/, holding the first request ${holdMs} ms`);
});
