import path from 'node:path';

export default async function* testTimesReporter(source) {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details?.type === 'suite' || !data.file) continue;
    const file = path.relative(process.cwd(), data.file).split(path.sep).join('/');
    yield `${JSON.stringify({ file, name: data.name, seconds: data.details.duration_ms / 1000 })}\n`;
  }
}
