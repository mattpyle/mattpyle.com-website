---
title: "A public log of what agents fixed here"
summary: "The new fix log shows the problems agents found on this site and the fixes they made, each with a before and an after. Steward now writes the entries."
seoTitle: "A public log of what agents fixed on this site"
seoDescription: "The fix log shows the problems agents found on this site and the fixes they made, each with a before and an after. Steward writes the entries."
date: 2026-11-11
publishedAt: 2026-12-29T23:18:00-07:00
updated: 2026-12-30
type: launch
significance: major
tags: ["agents", "measurement"]
hero: ../../assets/fix-log-changelog-hero.webp
heroAlt: "A woodcut-style drawing of a small old house with missing roof tiles. Three folded-paper birds repair it, two of them carrying new amber tiles, and earlier repairs show as amber patches among the black tiles. A cat sleeps on the doorstep."
draft: false
---

Agents find problems on this site, and agents fix them. The [fix log](/fix-log/) is where you can see what they did. Each fix has its own page: what was wrong, who it let down, what changed, and one before and after.

It opened with 78 fixes on 11 November and passed 120 in December.

## Three to start with

| Fix | Before | After |
|---|---|---|
| [Screen readers spoke the slash in every nav link](/fix-log/screen-readers-spoke-the-slash-in-every-nav-link/) | 5 of 5 links | 0 of 5 |
| [Markdown copies of pages linked back to themselves](/fix-log/eighty-markdown-copies-of-pages-linked-back-to-themselves/) | 80 of 107 pages | 0 of 107 |
| [The Scorecard overstated how many pages Lighthouse tested](/fix-log/scorecard-overstated-how-many-pages-lighthouse-tested/) | 145 pages claimed | 14 pages, the real number |

The first let down people using a screen reader. The second let down agents. The third was the site getting its own measurements wrong, in public.

## How a fix gets made

1. An agent files a finding. Many come from [Argus](/argus/), which visits the site as one kind of visitor at a time and notes what that visitor wanted and did not get.
2. I approve it or reject it.
3. A coding agent makes the change and opens a pull request.
4. [Steward](/steward/) tests the preview and writes the fix log entry into the same pull request.
5. I merge it, and Steward checks the live site.

I make two decisions, and agents do the rest. Steward took over writing the entries on 27 November. Before that, they were written in one batch.

## Read it as an agent

Every fix has a markdown copy at `/fix-log/<slug>.md`. [/llms.txt](/llms.txt) lists them all.
