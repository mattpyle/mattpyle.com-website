import type { APIRoute } from 'astro';
import {
  A2A_COUNTS_NOTE,
  A2A_METHODS_LEGEND,
  A2A_SKILLS_LEGEND,
  MCP_CLIENTS_LEGEND,
  MCP_COUNTS_NOTE,
  MCP_METHODS_LEGEND,
  SIGNERS_LEGEND,
  UNVERIFIED_FORMS,
  UNVERIFIED_LEGEND,
  buildActivity,
  excludeSelfAuditCensus,
  excludeSelfAuditTraffic,
  selfAuditAgents,
  VERCEL_CHECK_LEGEND,
} from '../lib/activity-summary.mjs';
import { SUB_HASH_LOOKBACK_DAYS, flattenA2aHashes, flattenMcpHashes, flattenSignerHashes, flattenTraffic, flattenUnverifiedHashes, hourStart } from '../lib/agent-traffic.mjs';
import {
  MAX_MCP_CLIENTS_PER_DAY,
  MAX_MCP_VERSIONS_PER_DAY,
  MAX_SIGNER_HOSTS_PER_DAY,
  NO_HOST,
  OTHER_MCP_CLIENT,
  OTHER_MCP_METHOD,
  OTHER_MCP_VERSION,
  OTHER_SIGNER_HOST,
  SELF_AUDIT_FAMILIES,
  UNVERIFIED_NAMED_WITHIN_DAYS,
  UNNAMED_MCP_CLIENT,
  UNSTATED_MCP_VERSION,
} from '../lib/agent-hits.mjs';
import { readActivity } from '../lib/read-activity.mjs';
import { vercelVerifiedPercent } from '../lib/vercel-bot-check.mjs';
import { markdownSiblingFor } from '../lib/markdown-negotiation.mjs';
import { SITE_ORIGIN } from '../data/site-origin.mjs';

export const prerender = false;

const CANONICAL = `${SITE_ORIGIN}/activity/`;

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  Link: `<${CANONICAL}>; rel="canonical"`,
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=86400',
  'Access-Control-Allow-Origin': '*',
};

export const GET: APIRoute = async () => {
  const renderedAt = new Date();
  const traffic = await readActivity({ now: renderedAt });

  if (!traffic.ok) {
    return new Response(
      `${JSON.stringify(
        {
          source: CANONICAL,
          renderedAt: renderedAt.toISOString(),
          resolution: 'utc-hour',
          counted: false,
          reason: traffic.reason,
        },
        null,
        2
      )}\n`,
      { headers: HEADERS }
    );
  }

  const allRows = flattenTraffic(traffic);
  const signers = flattenSignerHashes(traffic.signerHashes);
  const unverified = flattenUnverifiedHashes(traffic.unverifiedHashes);
  const allMcp = flattenMcpHashes(traffic.mcpHashes);
  const allA2a = flattenA2aHashes(traffic.a2aHashes);

  const allActivity = buildActivity(allRows, renderedAt, {
    signers,
    unverified,
    mcp: allMcp,
    a2a: allA2a,
  });
  const externalActivity = buildActivity(excludeSelfAuditTraffic(allRows), renderedAt, {
    signers,
    unverified,
    mcp: excludeSelfAuditCensus(allMcp),
    a2a: excludeSelfAuditCensus(allA2a),
  });

  function vercelPercent(row: { family?: string; verification?: string }, window: 'week' | 'month') {
    return row.verification === 'signed' ? null : vercelVerifiedPercent(traffic.ok ? traffic.botCheck : null, row.family ?? '', window);
  }

  function serializeBreakdown(activity: ReturnType<typeof buildActivity>) {
    return {
      totals: {
        last24Hours: activity.totals.day,
        last7Days: activity.totals.week,
        last30Days: activity.totals.month,
        recorded: activity.totals.total,
      },
      hours: activity.hours.map(hour => ({
        startedAt: hourStart(hour.bucket).toISOString(),
        utcHour: hour.utcHour,
        count: hour.count,
      })),
      lastHour: {
        startedAt: hourStart(activity.hours[activity.hours.length - 1].bucket).toISOString(),
        total: activity.lastHour.total,
        rows: activity.lastHour.rows.map(row => ({
          client: row.family,
          kind: row.kind,
          path: row.path,
          count: row.count,
        })),
      },
      surfaces: {
        rows: activity.surfaces.rows.map(row => ({
          path: row.path,
          last7Days: row.week,
          last30Days: row.month,
          recorded: row.total,
        })),
        omitted: activity.surfaces.omitted,
      },
      verification: activity.verification.map(row => ({
        state: row.state,
        last24Hours: row.day,
        last7Days: row.week,
        last30Days: row.month,
        recorded: row.total,
      })),
      clients: {
        rows: activity.clients.rows.map(row => ({
          client: row.family,
          kind: row.kind,
          verification: row.verification || null,
          last7Days: row.week,
          last30Days: row.month,
          recorded: row.recorded,
          vercelVerifiedPercent: {
            last7Days: vercelPercent(row, 'week'),
            last30Days: vercelPercent(row, 'month'),
          },
        })),
        omitted: activity.clients.omitted,
      },
      mcp: {
        methods: {
          proves: MCP_METHODS_LEGEND,
          otherMethod: OTHER_MCP_METHOD,
          rows: activity.mcp.methods.rows.map(row => ({
            method: row.method,
            last24Hours: row.day,
            last7Days: row.week,
            last30Days: row.month,
          })),
        },
        clients: {
          proves: MCP_CLIENTS_LEGEND,
          namedClientsPerDay: MAX_MCP_CLIENTS_PER_DAY,
          namedVersionsPerDay: MAX_MCP_VERSIONS_PER_DAY,
          otherClient: OTHER_MCP_CLIENT,
          otherVersion: OTHER_MCP_VERSION,
          unnamed: UNNAMED_MCP_CLIENT,
          unstated: UNSTATED_MCP_VERSION,
          rows: activity.mcp.clients.rows.map(row => ({
            client: row.name,
            protocolVersion: row.protocolVersion,
            last7Days: row.week,
            last30Days: row.month,
          })),
          omitted: activity.mcp.clients.omitted,
        },
      },
      a2a: {
        methods: {
          proves: A2A_METHODS_LEGEND,
          rows: activity.a2a.methods.rows.map(row => ({
            method: row.value,
            last24Hours: row.day,
            last7Days: row.week,
            last30Days: row.month,
          })),
        },
        skillsAndTiers: {
          proves: A2A_SKILLS_LEGEND,
          rows: [...activity.a2a.skills.rows, ...activity.a2a.tiers.rows].map(row => ({
            kind: row.kind,
            value: row.value,
            last24Hours: row.day,
            last7Days: row.week,
            last30Days: row.month,
          })),
        },
      },
      botPages: {
        rows: activity.botPages.rows.map(row => ({
          page: row.path,
          last7Days: row.week,
          last30Days: row.month,
          recorded: row.total,
        })),
        omitted: activity.botPages.omitted,
      },
      markdown: {
        rows: activity.pages.rows.map(row => ({
          page: row.path,
          markdown: markdownSiblingFor(row.path ?? '') ?? row.path,
          last7Days: row.week,
          last30Days: row.month,
          recorded: row.total,
        })),
        omitted: activity.pages.omitted,
      },
    };
  }

  const external = serializeBreakdown(externalActivity);
  const combined = serializeBreakdown(allActivity);

  const body = {
    source: CANONICAL,
    renderedAt: renderedAt.toISOString(),
    resolution: 'utc-hour',
    counts: 'Fetches of this site\'s agent surfaces, pages served as Markdown to clients that asked for them, and pages fetched by a client that names itself in its user agent, says it is a bot, or whose signature verified. Page views by a browser are not counted. A client whose Web Bot Auth signature verified is named by the hostname of the key directory that verified it. Any other client is named by the product name in its user agent, lowercased and up to 40 characters long; the rest of the user agent is not stored. A null recorded count belongs to a client whose earlier requests were stored without its name. A request that offered a Signature-Agent header that did not verify is also counted by the host the header named and the form of its first member. ' + MCP_COUNTS_NOTE + ' ' + A2A_COUNTS_NOTE + ` Top-level counts exclude ${selfAuditAgents()}, matching the default view on /activity; selfAudits gives their excluded counts and includingSelfAudits gives the combined totals.`,
    counted: allActivity.counted,
    selfAudits: {
      excludedByDefault: true,
      families: SELF_AUDIT_FAMILIES,
      totals: {
        last24Hours: allActivity.totals.day - externalActivity.totals.day,
        last7Days: allActivity.totals.week - externalActivity.totals.week,
        last30Days: allActivity.totals.month - externalActivity.totals.month,
        recorded: allActivity.totals.total - externalActivity.totals.total,
      },
    },
    totals: external.totals,
    hours: external.hours,
    lastHour: external.lastHour,
    surfaces: external.surfaces,
    verification: external.verification,
    clients: external.clients,
    vercelCheck: {
      proves: VERCEL_CHECK_LEGEND,
      checkedAt: traffic.botCheck?.checkedAt ?? null,
    },
    signers: {
      proves: SIGNERS_LEGEND,
      namedHostsPerDay: MAX_SIGNER_HOSTS_PER_DAY,
      otherHost: OTHER_SIGNER_HOST,
      lastVerifiedLooksBackDays: SUB_HASH_LOOKBACK_DAYS,
      rows: allActivity.signers.rows.map(row => ({
        host: row.host,
        last24Hours: row.day,
        last7Days: row.week,
        last30Days: row.month,
        lastVerifiedHour: row.lastHour === null ? null : hourStart(row.lastHour).toISOString(),
      })),
      omitted: allActivity.signers.omitted,
    },
    unverifiedSignatures: {
      proves: UNVERIFIED_LEGEND,
      hostNamedWhenVerifiedWithinDays: UNVERIFIED_NAMED_WITHIN_DAYS,
      otherHost: OTHER_SIGNER_HOST,
      noHost: NO_HOST,
      forms: UNVERIFIED_FORMS,
      totals: {
        last24Hours: allActivity.unverified.totals.day,
        last7Days: allActivity.unverified.totals.week,
      },
      rows: allActivity.unverified.rows.map(row => ({
        namedHost: row.host,
        form: row.form,
        last24Hours: row.day,
        last7Days: row.week,
        lastSeenHour: row.lastHour === null ? null : hourStart(row.lastHour).toISOString(),
      })),
      omitted: allActivity.unverified.omitted,
    },
    mcp: external.mcp,
    a2a: external.a2a,
    botPages: external.botPages,
    markdown: external.markdown,
    includingSelfAudits: combined,
  };

  return new Response(`${JSON.stringify(body, null, 2)}\n`, { headers: HEADERS });
};
