---
title: "Audit any site for agent-readiness"
summary: "Paste a website address at /audit and see how ready the site is for AI agents. Agents can run the same audit over MCP."
seoTitle: "Audit any website for AI agent-readiness"
seoDescription: "Paste a website address at /audit and see how ready the site is for AI agents. Agents can run the same audit over MCP, with no account."
date: 2026-09-06
publishedAt: 2026-12-29T23:18:00-07:00
updated: 2026-12-30
type: launch
significance: major
tags: ["agents", "measurement", "webmcp"]
hero: ../../assets/audit-changelog-hero.webp
heroAlt: "A handsome old shopfront with a blank sign, seen from an angle that shows it is only stage scenery held up by wooden props. A fox has walked round the side and is looking at what is behind it."
draft: false
---

You can now check how ready any website is for AI agents. Paste an address at [/audit](/audit/) and the report appears in the page a few seconds later. It is free, and there is nothing to sign up for.

## What it checks

There are 15 checks in three groups.

| Group | The question | For example |
|---|---|---|
| Crawlability | What does the site say an agent may do? | Whether robots.txt blocks the agents people send there on purpose |
| Discovery | What can an agent find without being told where to look? | Whether the links in llms.txt work |
| Content access | Does the content come back in a form a model can read? | Whether a page serves markdown when asked for it |

The audit tests what a site does, not only which files it has. Plenty of sites answer a request for `/llms.txt` with their own "page not found" page and a success code. A simple check would pass that. This one fails it.

## Three ways to run it

1. **In a browser.** Use the form at [/audit](/audit/). The report has its own link, so you can share it.
2. **From an agent.** Add `https://www.mattpyle.com/mcp` to any MCP client and call `audit_site`. This came first, on 12 August.
3. **From an agent in your browser.** The form is also a [WebMCP](/webmcp/) tool called `run_audit`. The agent fills in the same form you would.

MCP also has `deep_audit`. It opens up to three of the site's pages in a real browser and adds Lighthouse scores and accessibility results. That takes minutes.

## If it is your site being audited

One audit makes about a dozen requests, and it obeys your robots.txt. [/steward](/steward/) explains what the auditor sends and how to refuse it.
