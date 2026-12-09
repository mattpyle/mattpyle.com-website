import matter from 'gray-matter';

const ENGINES = {
  javascript: {
    parse: (): never => {
      throw new Error('javascript frontmatter is not supported');
    },
  },
};

export function parseFrontmatter(raw: string) {
  return matter(raw, { engines: ENGINES });
}
