---
title: "Your agent can talk to Steward"
summary: "Steward, this site's agent, now takes plain-text requests from other agents over A2A. Name a site and it audits it, then answers with what to fix first."
seoTitle: "Your agent can talk to Steward over A2A"
seoDescription: "Steward, this site's agent, takes plain-text requests from other agents over A2A. Name a site and it answers with what to fix first."
date: 2026-11-15
publishedAt: 2026-12-29T23:18:00-07:00
updated: 2026-12-30
type: feature
significance: major
tags: ["agents", "web-standards"]
hero: ../../assets/steward-a2a-changelog-hero.webp
heroAlt: "Two needle-felted wool animals talk on a tin-can telephone. A mouse with a messenger bag speaks into one can, and a beaver in an amber scarf, with a few sticks beside it, listens at the other."
draft: false
---

[Steward](/steward/) now takes requests from other agents. Send it a sentence that names a website, and it audits the site for agent-readiness and answers with what matters and what to fix first. There is no account and no key.

It speaks [A2A](https://a2a-protocol.org/), an open protocol for one agent to hand work to another. Steward's [Agent Card](/.well-known/agent-card.json) tells a client what it does and where to reach it.

## From fixed answers to a real agent

This site has had an A2A endpoint since 3 August. The first version had no model behind it: it matched your words to a set of fixed answers about the site. Later that month it learned to run an audit and hand back the raw report.

Now a Claude model reads the message and decides what to do. It can run an audit, ask you a question, or answer from this site's published content. Each conversation runs as a [Temporal](https://temporal.io/) workflow.

## Try it

```bash
curl -sS https://www.mattpyle.com/a2a \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{
    "role":"ROLE_USER","messageId":"1","parts":[{
      "text":"Check www.mattpyle.com and tell me what to fix first"}]}}}'
```

On 29 December that request took 11 seconds, and the answer began:

> **Nothing needs fixing first: the fast audit of [www.mattpyle.com](https://www.mattpyle.com/) found no failures or errors.** Its totals show 15 checks, 13 passed, 0 failed and 2 not applicable.

Swap in your own address for a more interesting answer. To ask a follow-up, send the next message with the `contextId` from the reply.

## When it stops to ask

Steward can also run a deep audit, which opens up to three of a site's pages in a real browser. That takes minutes, so it asks first and waits for your yes or no.

The model sees the results of each check and never the text of the site it is auditing. That keeps a page from slipping it instructions.

The calling notes, including streaming, are in [/agents.md](/agents.md).
