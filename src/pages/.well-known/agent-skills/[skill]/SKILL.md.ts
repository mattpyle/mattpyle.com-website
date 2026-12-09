import type { APIRoute, GetStaticPaths } from 'astro';
import { normaliseSkillBody, parseSkillFrontmatter } from '../../../../lib/agent-skills.mjs';

const sources = import.meta.glob('../../../../data/skills/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

export const getStaticPaths: GetStaticPaths = () =>
  Object.entries(sources)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, source]) => {
      const file = path.slice(path.lastIndexOf('/') + 1);
      const body = normaliseSkillBody(source);
      const { name } = parseSkillFrontmatter(body, `src/data/skills/${file}`);
      const slug = file.slice(0, -'.md'.length);
      if (name !== slug) {
        throw new Error(`src/data/skills/${file}: frontmatter name "${name}" does not match the filename "${slug}"`);
      }
      return { params: { skill: slug }, props: { body } };
    });

export const GET: APIRoute = ({ props }) =>
  new Response(props.body as string, {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
