import type { ImageMetadata } from 'astro';
import { rewriteImagePaths } from './markdown-images.mjs';

const modules = import.meta.glob<ImageMetadata>(
  '../assets/**/*.{png,jpg,jpeg,gif,webp,avif,svg}',
  { eager: true, import: 'default' }
);

const builtPaths = new Map<string, string>(
  Object.entries(modules).map(([key, image]) => [key.replace(/^\.\.\//, 'src/'), image.src])
);

export function contentImagePath(sourcePath: string): string | undefined {
  return builtPaths.get(sourcePath);
}

type Unresolved = 'throw' | 'keep';

export function withPublicImages(
  body: string,
  entry: { filePath?: string },
  origin: string,
  unresolved: Unresolved
): string {
  return rewriteImagePaths(body, {
    filePath: entry.filePath,
    lookup: contentImagePath,
    origin,
    onUnresolved:
      unresolved === 'throw'
        ? undefined
        : ({ target, line, filePath }) =>
            console.warn(
              `markdown-images: ${filePath ?? 'entry'} body line ${line}: image ${JSON.stringify(target)} has no built address; left as written`
            ),
  });
}
