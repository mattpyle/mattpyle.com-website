export interface RobotsGroup {
  agents: string[];
  rules: Array<{ allow: boolean; path: string }>;
  crawlDelay?: number;
}

export interface ParsedRobots {
  groups: RobotsGroup[];
  sitemaps: string[];
  contentSignals: string[];
  malformedLines: Array<{ line: number; text: string }>;
  unknownFields: string[];
}

export function parseRobots(text: string): ParsedRobots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  const contentSignals: string[] = [];
  const malformedLines: Array<{ line: number; text: string }> = [];
  const unknownFields = new Set<string>();

  let current: RobotsGroup | null = null;
  let acceptingAgents = false;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const withoutComment = lines[i].replace(/#.*$/, '').trim();
    if (!withoutComment) continue;
    const colon = withoutComment.indexOf(':');
    if (colon === -1) {
      malformedLines.push({ line: i + 1, text: lines[i].trim().slice(0, 120) });
      continue;
    }
    const field = withoutComment.slice(0, colon).trim().toLowerCase();
    const value = withoutComment.slice(colon + 1).trim();

    switch (field) {
      case 'user-agent': {
        if (!current || !acceptingAgents) {
          current = { agents: [], rules: [] };
          groups.push(current);
          acceptingAgents = true;
        }
        current.agents.push(value.toLowerCase());
        break;
      }
      case 'allow':
      case 'disallow': {
        acceptingAgents = false;
        if (!current) {
          malformedLines.push({ line: i + 1, text: lines[i].trim().slice(0, 120) });
          break;
        }
        current.rules.push({ allow: field === 'allow', path: value });
        break;
      }
      case 'crawl-delay': {
        acceptingAgents = false;
        const n = Number(value);
        if (current && Number.isFinite(n)) current.crawlDelay = n;
        break;
      }
      case 'sitemap': {
        acceptingAgents = false;
        sitemaps.push(value);
        break;
      }
      case 'content-signal': {
        acceptingAgents = false;
        contentSignals.push(value);
        break;
      }
      default:
        acceptingAgents = false;
        unknownFields.add(field);
    }
  }

  return { groups, sitemaps, contentSignals, malformedLines, unknownFields: [...unknownFields] };
}

export function groupFor(robots: ParsedRobots, agent: string): RobotsGroup | null {
  const needle = agent.toLowerCase();
  let best: { group: RobotsGroup; length: number } | null = null;
  let wildcard: RobotsGroup | null = null;
  for (const group of robots.groups) {
    for (const token of group.agents) {
      if (token === '*') {
        wildcard ??= group;
        continue;
      }
      if (needle.includes(token) && (!best || token.length > best.length)) {
        best = { group, length: token.length };
      }
    }
  }
  return best?.group ?? wildcard;
}

function patternMatches(pattern: string, path: string): boolean {
  if (pattern === '') return false;
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : `${pattern}*`).replace(/\*+/g, '*');

  let p = 0;
  let s = 0;
  let lastStar = -1;
  let resumeAt = 0;
  while (s < path.length) {
    if (p < body.length && body[p] === '*') {
      lastStar = p++;
      resumeAt = s;
    } else if (p < body.length && body[p] === path[s]) {
      p++;
      s++;
    } else if (lastStar >= 0) {
      p = lastStar + 1;
      s = ++resumeAt;
    } else {
      return false;
    }
  }
  while (p < body.length && body[p] === '*') p++;
  return p === body.length;
}

export interface RobotsVerdict {
  allowed: boolean;
  rule?: { allow: boolean; path: string; agents: string[] };
}

export function isAllowed(robots: ParsedRobots, agent: string, path: string): RobotsVerdict {
  const group = groupFor(robots, agent);
  if (!group) return { allowed: true };
  let winner: { allow: boolean; path: string } | null = null;
  for (const rule of group.rules) {
    if (!patternMatches(rule.path, path)) continue;
    if (
      !winner ||
      rule.path.length > winner.path.length ||
      (rule.path.length === winner.path.length && rule.allow && !winner.allow)
    ) {
      winner = rule;
    }
  }
  if (!winner) return { allowed: true };
  return { allowed: winner.allow, rule: { ...winner, agents: group.agents } };
}

export const AI_AGENTS: Array<{ token: string; kind: 'crawler' | 'user-triggered'; operator: string }> = [
  { token: 'GPTBot', kind: 'crawler', operator: 'OpenAI' },
  { token: 'OAI-SearchBot', kind: 'crawler', operator: 'OpenAI' },
  { token: 'ChatGPT-User', kind: 'user-triggered', operator: 'OpenAI' },
  { token: 'ClaudeBot', kind: 'crawler', operator: 'Anthropic' },
  { token: 'Claude-User', kind: 'user-triggered', operator: 'Anthropic' },
  { token: 'Claude-SearchBot', kind: 'crawler', operator: 'Anthropic' },
  { token: 'PerplexityBot', kind: 'crawler', operator: 'Perplexity' },
  { token: 'Perplexity-User', kind: 'user-triggered', operator: 'Perplexity' },
  { token: 'Google-Extended', kind: 'crawler', operator: 'Google' },
  { token: 'Applebot-Extended', kind: 'crawler', operator: 'Apple' },
  { token: 'meta-externalagent', kind: 'crawler', operator: 'Meta' },
  { token: 'Bytespider', kind: 'crawler', operator: 'ByteDance' },
];
