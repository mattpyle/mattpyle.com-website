---
title: "The discovery documents follow the current drafts"
summary: "The ARD manifest, a new AI Catalog document and the MCP Server Card are now served with the media types and headers their current drafts name, and the site cites those drafts."
date: 2026-12-12
updated: 2027-01-02
type: infra
significance: minor
tags: ["agents", "web-standards"]
draft: true
---

Several drafts that this site follows have moved. The documents an agent uses to discover it now follow.

## What an agent gets

| Path | Served as | Draft |
|---|---|---|
| `/.well-known/ard.json` | `application/ard+json` | `draft-bu-dawn-ard-discovery-00`. The manifest no longer carries `specVersion`. |
| `/.well-known/ai-catalog.json` | `application/ai-catalog+json` | AI Catalog 0.9, built from the same entries. It names the MCP Server Card. |
| `/mcp/server-card` | `application/mcp-server-card+json` | SEP-2127, with the CORS headers it requires and one hour of caching. |

The two paths that start an MCP client are the card at `<mcp-url>/server-card` and the AI Catalog on the domain.

## What is on the way out

`/.well-known/mcp-server` follows `draft-serra-mcp-discovery-uri`, which expired. It still answers, and it will be removed.

The DNS records that point at this site followed an earlier revision of DNS-AID. On 2 January 2027 they moved to `draft-mozleywilliams-dawn-dnsaid-00`.
