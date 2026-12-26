# @jarvoss/intelligence

Reusable AI execution logic for [Jarvoss](https://jarvoss.com), licensed under Apache 2.0.

| Entry point | What it holds |
| --- | --- |
| `@jarvoss/intelligence/web` | Web reading: URL normalisation, a fetch gate (robots.txt, private-address and size limits), page parsing, change detection, an optional browser renderer. A bot wall or login page is reported, never worked around. |
| `/discovery`, `/research` | Source discovery across public, documented interfaces, and evidence-based company research. |
| `/delegation` | What a model may delegate to, checked before anything runs, with one bounded repair. |
| `/dispatch` | Deterministic rules for when asking an AI employee again would only repeat the spend. |
| `/evidence` | Has the work really been done? Completion criteria checked against recorded steps. |
| `/recovery` | Classifying a failure and deciding whether to retry in place. |
| `/template`, `/batching`, `/transport`, `/text`, `/optional` | Small shared helpers. |

The platform keeps what is its own: its capability catalogue, what counts as a write, storage, billing and the product UI. This package only receives plain values and small callbacks.

```
npm install github:Jarvoss-OS/intelligence
npm test
```

Playwright is an optional peer dependency, used only for pages that need a browser.

## Reading a page

`webClient().read(url)` is the one entry point: cache, then HTTP, then a browser only when the page is an empty shell without its scripts (Lightpanda first if
`lightRenderer` is set, then Chromium). It returns `text`, `content` (without menus and adverts), `links`, `tables`, `metadata`, `structured_data`, `method`,
`retrieved_at` and `cached`. Concurrent reads of one page share one fetch. A refusal (robots.txt, a verification page, a private address) is never retried another way.
HTTP is always tried first. With the runtime's own `fetch`, each connection is made to an address that was checked at that moment.
The cache (5 minutes), what each site needs and the counts per method (`createScrapeState().stats()`) are held in memory, per process.

Lightpanda (`lightpandaRenderer({ binary })`, AGPL-3.0, installed by the operator, not bundled) is not used for clients limited to a site list, because it follows
redirects without asking about each one. Set `JARVOSS_LIGHTPANDA_PATH` to run its test.
