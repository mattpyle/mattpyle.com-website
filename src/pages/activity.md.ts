import type { APIRoute } from 'astro';
import {
  A2A_METHODS_LEGEND,
  A2A_SKILLS_LEGEND,
  MCP_CLIENTS_LEGEND,
  MCP_CLIENT_NOTES,
  MCP_METHODS_LEGEND,
  MCP_VERSION_NOTES,
  SIGNERS_LEGEND,
  SIGNER_HOST_NOTES,
  UNVERIFIED_HOST_NOTES,
  UNVERIFIED_LEGEND,
  buildActivity,
  excludeSelfAuditCensus,
  excludeSelfAuditTraffic,
  selfAuditAgents,
  utcStamp,
  verificationLabel,
} from '../lib/activity-summary.mjs';
import { flattenA2aHashes, hourStart, flattenMcpHashes, flattenSignerHashes, flattenTraffic, flattenUnverifiedHashes } from '../lib/agent-traffic.mjs';
import { readActivity } from '../lib/read-activity.mjs';
import { vercelVerifiedPercent } from '../lib/vercel-bot-check.mjs';
import { markdownSiblingFor } from '../lib/markdown-negotiation.mjs';
import { SITE_ORIGIN } from '../data/site-origin.mjs';

export const prerender = false;

const CANONICAL = `${SITE_ORIGIN}/activity/`;

function cell(value: string | number): string {
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function table(headers: string[], rows: (string | number)[][]): string {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map(row => `| ${row.map(cell).join(' | ')} |`),
  ].join('\n');
}

export const GET: APIRoute = async () => {
  const renderedAt = new Date();
  const traffic = await readActivity({ now: renderedAt });
  const allRows = traffic.ok ? flattenTraffic(traffic) : [];
  const signers = traffic.ok ? flattenSignerHashes(traffic.signerHashes) : [];
  const unverified = traffic.ok ? flattenUnverifiedHashes(traffic.unverifiedHashes) : [];
  const allMcp = traffic.ok ? flattenMcpHashes(traffic.mcpHashes) : [];
  const allA2a = traffic.ok ? flattenA2aHashes(traffic.a2aHashes) : [];

  const allActivity = traffic.ok
    ? buildActivity(allRows, renderedAt, {
        signers,
        unverified,
        mcp: allMcp,
        a2a: allA2a,
      })
    : null;
  const activity = traffic.ok
    ? buildActivity(excludeSelfAuditTraffic(allRows), renderedAt, {
        signers,
        unverified,
        mcp: excludeSelfAuditCensus(allMcp),
        a2a: excludeSelfAuditCensus(allA2a),
      })
    : null;

  function vercelShare(row: { family?: string; verification?: string }) {
    if (!traffic.ok || row.verification === 'signed') return '';
    const percent = vercelVerifiedPercent(traffic.botCheck, row.family ?? '', 'week');
    return percent === null ? '' : `${percent}%`;
  }

  const sections: string[] = [
    [
      '---',
      'title: "Activity: agent traffic to mattpyle.com"',
      'description: "Requests to this site\'s agent surfaces, pages served as Markdown, and pages read by named bots: the last 24 hours hour by hour, by surface, by client, and by page."',
      `canonical: ${CANONICAL}`,
      `source: ${CANONICAL}`,
      `rendered: ${renderedAt.toISOString()}`,
      'resolution: utc-hour',
      '---',
    ].join('\n'),

    '# Activity',
    `Fetches of this site's agent surfaces, pages served as Markdown to clients that asked for them, and pages fetched by a client that names itself in its user agent, says it is a bot, or whose signature verified. Page views by a browser are not counted. Default counts below exclude ${selfAuditAgents('`')}, matching \`/activity\`. Headline counts show external, self-audit, and combined totals side by side.`,
    `Read from the store at ${utcStamp(renderedAt)}. Every count is a UTC hour bucket or a rolling window over hour buckets; there are no per-request records and no sub-hour timestamps. The same figures as JSON: ${SITE_ORIGIN}/activity.json`,
  ];

  if (allActivity && activity && allActivity.counted) {
    const selfTotals = {
      day: allActivity.totals.day - activity.totals.day,
      week: allActivity.totals.week - activity.totals.week,
      month: allActivity.totals.month - activity.totals.month,
      total: allActivity.totals.total - activity.totals.total,
    };
    const selfMcpMethods = allActivity.mcp.methods.rows
      .map((row, i) => {
        const ext = activity.mcp.methods.rows[i];
        return {
          method: row.method,
          week: row.week - (ext?.week ?? 0),
          month: row.month - (ext?.month ?? 0),
        };
      })
      .filter((row) => row.week > 0 || row.month > 0);
    const selfA2aAll = [
      ...allActivity.a2a.skills.rows.map((row, i) => {
        const ext = activity.a2a.skills.rows[i];
        return { kind: row.kind, value: row.value, week: row.week - (ext?.week ?? 0), month: row.month - (ext?.month ?? 0) };
      }),
      ...allActivity.a2a.tiers.rows.map((row, i) => {
        const ext = activity.a2a.tiers.rows[i];
        return { kind: row.kind, value: row.value, week: row.week - (ext?.week ?? 0), month: row.month - (ext?.month ?? 0) };
      }),
    ].filter((row) => row.week > 0 || row.month > 0);

    sections.push(
      '## Headline counts',
      table(
        ['Window', 'External', 'Self-audits', 'All traffic'],
        [
          ['Last 24 hours', activity.totals.day, selfTotals.day, allActivity.totals.day],
          ['Last 7 days', activity.totals.week, selfTotals.week, allActivity.totals.week],
          ['Last 30 days', activity.totals.month, selfTotals.month, allActivity.totals.month],
          ['Recorded', activity.totals.total, selfTotals.total, allActivity.totals.total],
        ]
      ),

      '## The last day, hour by hour',
      table(
        ['Hour (UTC)', 'Requests'],
        activity.hours.map(hour => [`${String(hour.utcHour).padStart(2, '0')}:00`, hour.count])
      ),

      '## The last hour',
      `The newest hour bucket, which is the last row of the table above. Rows sum to ${activity.lastHour.total}.`
    );

    sections.push(
      activity.lastHour.rows.length > 0
        ? table(
            ['Client', 'Kind', 'Asked for', 'Requests'],
            activity.lastHour.rows.map(row => [row.family, row.kind, row.path, row.count])
          )
        : 'Nothing has been counted in the hour so far.'
    );

    sections.push(
      '## By surface',
      table(
        ['Surface', '7 days', '30 days', 'Recorded'],
        activity.surfaces.rows.map(row => [row.path ?? '', row.week, row.month, row.total])
      ),
      '## Pages read by bots',
      activity.botPages.rows.length > 0
        ? table(
            ['Page', '7 days', '30 days', 'Recorded'],
            activity.botPages.rows.map(row => [row.path ?? '', row.week, row.month, row.total])
          )
        : 'No named bot has fetched an ordinary page yet.',
      '## By client',
      table(
        ['Client', 'Kind', 'Verification', 'Vercel verified, 7 days', '7 days', '30 days', 'Recorded'],
        activity.clients.rows.map(row => [
          row.family ?? '',
          row.kind,
          verificationLabel(row.verification),
          vercelShare(row),
          row.week,
          row.month,
          row.recorded ?? 'not kept',
        ])
      ),
      '## Markdown negotiation'
    );

    sections.push(
      activity.pages.rows.length > 0
        ? table(
            ['Page', '7 days', '30 days', 'Recorded'],
            activity.pages.rows.map(row => [
              markdownSiblingFor(row.path ?? '') ?? row.path ?? '',
              row.week,
              row.month,
              row.total,
            ])
          )
        : 'No page has been served as Markdown yet.'
    );

    sections.push(
      '## Signers',
      SIGNERS_LEGEND,
      activity.signers.rows.length > 0
        ? table(
            ['Host', 'Last verified', '24 hours', '7 days', '30 days'],
            activity.signers.rows.map(row => {
              const note = SIGNER_HOST_NOTES[row.host as keyof typeof SIGNER_HOST_NOTES];
              const last = row.lastHour === null ? '' : utcStamp(hourStart(row.lastHour));
              return [note ? `${row.host} (${note})` : row.host, last, row.day, row.week, row.month];
            })
          )
        : 'No signature from outside this site has verified yet.'
    );
    if (activity.signers.omitted > 0) {
      sections.push(`${activity.signers.omitted} further host(s) below the top rows are not shown.`);
    }

    sections.push(
      '## Signatures that did not verify',
      UNVERIFIED_LEGEND,
      activity.unverified.rows.length > 0
        ? table(
            ['Host named', 'Form', 'Last seen', '7 days', '24 hours'],
            activity.unverified.rows.map(row => {
              const note = UNVERIFIED_HOST_NOTES[row.host as keyof typeof UNVERIFIED_HOST_NOTES];
              const last = row.lastHour === null ? '' : utcStamp(hourStart(row.lastHour));
              return [note ? `${row.host} (${note})` : row.host, row.form, last, row.week, row.day];
            })
          )
        : 'No request has offered a Signature-Agent header that did not verify in the last 7 days.'
    );
    if (activity.unverified.omitted > 0) {
      sections.push(`${activity.unverified.omitted} further row(s) below the top rows are not shown.`);
    }

    sections.push(
      '## MCP clients',
      MCP_CLIENTS_LEGEND,
      activity.mcp.clients.rows.length > 0
        ? table(
            ['Client', 'Protocol version', '7 days', '30 days'],
            activity.mcp.clients.rows.map(row => {
              const clientNote = MCP_CLIENT_NOTES[row.name as keyof typeof MCP_CLIENT_NOTES];
              const versionNote = MCP_VERSION_NOTES[row.protocolVersion as keyof typeof MCP_VERSION_NOTES];
              return [
                clientNote ? `${row.name} (${clientNote})` : (row.name ?? ''),
                versionNote ? `${row.protocolVersion} (${versionNote})` : (row.protocolVersion ?? ''),
                row.week,
                row.month,
              ];
            })
          )
        : 'No client has identified itself to the MCP endpoint yet.'
    );
    if (activity.mcp.clients.omitted > 0) {
      sections.push(`${activity.mcp.clients.omitted} further client(s) below the top rows are not shown.`);
    }

    sections.push(
      '## MCP methods',
      MCP_METHODS_LEGEND,
      table(
        ['Method', '7 days', '30 days'],
        activity.mcp.methods.rows.map(row => [row.method, row.week, row.month])
      ),
      '## A2A methods',
      A2A_METHODS_LEGEND,
      table(
        ['Method', '7 days', '30 days'],
        activity.a2a.methods.rows.map(row => [row.value, row.week, row.month])
      ),
      '## A2A skills and tiers',
      A2A_SKILLS_LEGEND,
      table(
        ['Value', 'Kind', '7 days', '30 days'],
        [...activity.a2a.skills.rows, ...activity.a2a.tiers.rows].map(row => [row.value, row.kind, row.week, row.month])
      ),
      '## Self-audits',
      `Requests from ${selfAuditAgents('`')}. These are excluded from the external tables above and included under \`includingSelfAudits\` in \`/activity.json\`.`,
      table(
        ['Window', 'Self-audits'],
        [
          ['Last 24 hours', selfTotals.day],
          ['Last 7 days', selfTotals.week],
          ['Last 30 days', selfTotals.month],
          ['Recorded', selfTotals.total],
        ]
      )
    );
    if (selfMcpMethods.length > 0) {
      sections.push(
        table(
          ['MCP method', '7 days', '30 days'],
          selfMcpMethods.map(row => [row.method, row.week, row.month])
        )
      );
    }
    if (selfA2aAll.length > 0) {
      sections.push(
        table(
          ['A2A value', 'Kind', '7 days', '30 days'],
          selfA2aAll.map(row => [row.value, row.kind, row.week, row.month])
        )
      );
    }
  } else if (traffic.ok) {
    sections.push('Nothing has been counted yet.');
  } else {
    sections.push('Live counts were unavailable for this render.');
  }

  return new Response(`${sections.join('\n\n')}\n`, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Link: `<${CANONICAL}>; rel="canonical"`,
      'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=86400',
      Vary: 'Accept',
    },
  });
};
