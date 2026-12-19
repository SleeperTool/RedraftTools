# Sleeper Tools: working notes for Claude

## Keep every description accurate, with every change

Whenever a change alters what a page does, how a number is calculated, or what a tab shows,
review and update every description it affects, in the same change, without being asked:

- Home page cards (`index.html`)
- Each page's subtitle (`<p class="sub">`) and any sub-tab bar text (Streamers, Playoff Tools)
- Section headings and lead lines (`<p class="lead">`), including text built in JavaScript
- The explanation section at the bottom of each page (`.explain`), including tab-specific paragraphs
  (`data-ex` on League Analysis, Player Rankings, Kickers; `data-ht-sec` on the Hall of Fame)
- Breakdown text, tooltips (`title=`), hints (`<p class="hint">`) and the PDF footer on Power Rankings

Keep them concise: say what it does and how it's calculated, cut anything repeated or out of date.
When finishing a change, list which descriptions were updated (or say none needed to change).

## Workflow

- Branch from `main`, bump the cache version (in `version.json`, `var MINE` and `sleeper-core.js?v=` in each page),
  test every page with the sample data (#demo) in a browser, then push the branch and share the PR link.
