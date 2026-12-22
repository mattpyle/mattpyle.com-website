import path from 'node:path';

const line = (time) => `${JSON.stringify(time)}\n`;

export default async function* testTimesReporter(source) {
  for await (const { type, data } of source) {
    if (!data?.file || data.details?.type === 'suite') continue;
    const file = path.relative(process.cwd(), data.file).split(path.sep).join('/');
    const seconds = data.details?.duration_ms / 1000;
    const isWholeFile = data.nesting === 0 && path.resolve(data.name ?? '') === path.resolve(data.file);
    if (type === 'test:complete' && isWholeFile) yield line({ file, seconds });
    if ((type === 'test:pass' || type === 'test:fail') && !isWholeFile) yield line({ file, name: data.name, seconds });
  }
}
