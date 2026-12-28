// Universal discovery: a plain objective ("find companies hiring developers", "people struggling with GPU out-of-memory errors") in, normalised and evidence-backed results out.
// The caller never names a collector. Jarvoss reads the objective, picks the public methods that fit it, runs them through the existing Web client (site allow-list, private-address guard,
// per-host pacing), drops results that are not about the objective, tries the next suitable method when a source is empty, blocked or off-topic, and reports every method it used and why.
//
// The methods are ported from an earlier internal implementation (backend/lead_signal_service.py collectors and email_outreach/scrapers.py job boards) and keep their sources, endpoints and result shapes. Only public,
// documented, free interfaces are used. Nothing here writes anywhere or contacts anyone.
import * as cheerio from "cheerio";
import { queryStems, hostOf } from "./web";
import { stripHtml, clip, iso, FORUMS, FEEDS, pickByTags, forumFromUrl, boardFromUrl, githubRequest, githubTermLadder, parseGithubIssues, parseGithubRepos, parseGithubDiscussions, hfUrl, parseHuggingFace, YC_DIRECTORY, parseYc, showHnUrl, parseShowHn,
  tenderFinderUrl, parseTenderFinder, QBUILD_LISTING, parseQBuild, QLD_PIPELINE_PACKAGE, ckanDatastoreResource, qldPipelineSearch, parseQldPipeline, GITHUB_KINDS, type GithubKind } from "./discoverySources";

export type Kind = "discussion" | "job" | "project" | "article" | "company";
export type Hit = { source: string; method: string; kind: Kind; title: string; url: string; snippet: string; author: string | null; company: string | null; location: string | null; published_at: string | null; score: number; matched: string[] };
export type Intent = "problem" | "jobs" | "projects" | "news" | "companies" | "code" | "models" | "general";
export type MethodId = "hackernews" | "stackexchange" | "reddit" | "discourse" | "rss" | "remoteok" | "greenhouse" | "procurement" | "github" | "huggingface" | "companies";
export type Fetch = (url: string, opts?: { robots?: "respect" | "api"; headers?: Record<string, string>; method?: "GET" | "POST"; body?: string; maxBytes?: number }) => Promise<{ url: string; status: number; body: string }>;
export type Config = { forums?: string[]; feeds?: string[]; boards?: string[]; procurement_feeds?: string[]; subreddits?: string[]; sites?: string[]; reddit?: { id: string; secret: string } | null; since_days?: number; github?: { token?: string | null; kinds?: GithubKind[] } | null; cache_hours?: number };
export type MethodReport = { method: MethodId; reason: string; status: "ok" | "empty" | "irrelevant" | "failed" | "skipped"; fetched: number; kept: number; error?: string; cached?: boolean; sources?: string[] };

const day = 86400000;
const asJson = (body: string): any => { try { return JSON.parse(body); } catch { throw Object.assign(new Error("The source did not return JSON"), { kind: "unexpected_content" }); } };
const blank = (): Omit<Hit, "source" | "method" | "kind" | "title" | "url"> => ({ snippet: "", author: null, company: null, location: null, published_at: null, score: 0, matched: [] });

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Reading the objective

const WORDS: Record<Exclude<Intent, "general">, RegExp> = {
  jobs: /\b(hiring|hire|jobs?|careers?|vacanc\w+|recruit\w*|open roles?|positions?|job boards?)\b/i,
  projects: /\b(tenders?|procurement|contracts?|rfqs?|rfps?|construction|council|planning applications?|builders?|public works)\b/i,
  companies: /\b(compan(?:y|ies)|startups?|founders?|funded|y ?combinator|yc)\b/i,
  code: /\b(github|repos?|repositor\w+|open[- ]?source|pull requests?|prs?|librar(?:y|ies)|sdk|frameworks?)\b/i,
  models: /\b(hugging ?face|models?|checkpoints?|datasets?|spaces?|fine-?tun\w+|lora)\b/i,
  news: /\b(news|announce\w*|launch\w*|press|funding|raised|product hunt)\b/i,
  problem: /\b(problems?|issues?|bugs?|errors?|pain|struggl\w+|complain\w*|discuss\w*|experienc\w+|frustrat\w+|slow|fail\w*|outage|crash\w*|out of memory|oom|cost|expensive|help)\b/i,
};
/** What kind of thing the objective is after. A request can be several: "companies hiring developers who complain about GPU costs" is both jobs and problems. */
export function intentsOf(objective: string): Intent[] {
  const found = (Object.keys(WORDS) as Array<keyof typeof WORDS>).filter((k) => WORDS[k].test(objective));
  return found.length ? found : ["general"];
}
/** Words that say what KIND of result is wanted, not what it is about: "hiring", "tender", "struggling". The topic words ("construction", "GPU", "developers") are kept. */
const KIND_WORDS = /^(?:hiring|hire|hires|jobs?|careers?|vacanc\w+|recruit\w*|positions?|roles?|tenders?|procurement|contracts?|rfqs?|rfps?|projects?|news|announce\w*|launch\w*|press|problems?|issues?|struggl\w+|complain\w*|discuss\w*|experienc\w+|frustrat\w+|boards?|github|repos?|repositor\w+|open-?source|huggingface|startups?|founders?)$/i;
const NOISE = new Set(["find", "me", "my", "us", "our", "show", "get", "give", "list", "search", "look", "looking", "for", "all", "any", "some", "recent", "new", "latest", "relevant", "good", "best", "please", "the", "and", "who", "that", "which", "are", "is", "with", "have", "has", "about", "people", "companies", "company", "businesses", "business", "leads", "lead", "customers", "customer", "opportunities", "opportunity", "using", "use", "need", "needs", "want", "wants", "on", "in", "to", "of", "a", "an", "from", "or", "i", "we", "it", "this", "their", "them", "online"]);
/** The distinctive words to search for: the objective with the request wording and the intent wording removed. Falls back to the whole objective so a very short request still searches. */
export function searchTerms(objective: string): string {
  const words = String(objective ?? "").toLowerCase().split(/[^\p{L}\p{N}.+#-]+/u).filter(Boolean)
    .filter((w) => !NOISE.has(w) && !KIND_WORDS.test(w));
  return (words.length ? words : String(objective ?? "").toLowerCase().split(/\s+/).filter(Boolean)).slice(0, 8).join(" ");
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Parsers: one per source, pure, tested on recorded response shapes.

export function parseHackerNews(json: any): Hit[] {
  return (json?.hits ?? []).flatMap((h: any): Hit[] => {
    const id = h.objectID; const title = stripHtml(h.title ?? h.story_title ?? "");
    if (!id || (!title && !h.comment_text)) return [];
    return [{ ...blank(), source: "hacker_news", method: "hackernews", kind: "discussion", title: title || clip(h.comment_text, 90), url: `https://news.ycombinator.com/item?id=${id}`,
      snippet: clip(h.comment_text ?? h.story_text ?? h.url ?? ""), author: h.author ?? null, published_at: iso(h.created_at ?? h.created_at_i), score: Number(h.points ?? 0) }];
  });
}
export function parseStackExchange(json: any, site = "stackoverflow"): Hit[] {
  return (json?.items ?? []).flatMap((q: any): Hit[] => q?.link && q?.title ? [{ ...blank(), source: site === "stackoverflow" ? "stack_overflow" : `stack_exchange:${site}`, method: "stackexchange", kind: "discussion",
    title: stripHtml(q.title), url: q.link, snippet: clip((q.tags ?? []).join(" ")), author: q.owner?.display_name ? stripHtml(q.owner.display_name) : null, published_at: iso(q.creation_date),
    score: Number(q.score ?? 0) + (q.accepted_answer_id ? 5 : 0) }] : []);
}
export function parseDiscourse(json: any, base: string): Hit[] {
  const origin = base.replace(/\/+$/, "");
  const posts = new Map<number, any>((json?.posts ?? []).map((p: any) => [p.topic_id, p]));
  return (json?.topics ?? []).flatMap((t: any): Hit[] => t?.id && t?.title ? [{ ...blank(), source: `discourse:${new URL(origin).hostname}`, method: "discourse", kind: "discussion", title: stripHtml(t.title),
    url: `${origin}/t/${t.slug ?? "topic"}/${t.id}`, snippet: clip(posts.get(t.id)?.blurb ?? t.excerpt ?? ""), author: posts.get(t.id)?.username ?? null, published_at: iso(t.created_at), score: Number(t.like_count ?? 0) }] : []);
}
export function parseReddit(json: any): Hit[] {
  return (json?.data?.children ?? []).flatMap((c: any): Hit[] => { const d = c?.data; return d?.permalink && d?.title ? [{ ...blank(), source: `reddit:r/${d.subreddit ?? "all"}`, method: "reddit", kind: "discussion",
    title: stripHtml(d.title), url: `https://www.reddit.com${d.permalink}`, snippet: clip(d.selftext ?? ""), author: d.author ?? null, published_at: iso(d.created_utc), score: Number(d.score ?? 0) }] : []; });
}
/** RSS 2.0 and Atom, read as XML so scripts and markup in a feed are never evaluated. */
export function parseFeed(xml: string, feedUrl: string): Hit[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  const host = (() => { try { return new URL(feedUrl).hostname; } catch { return "feed"; } })();
  const rows = [...$("item").toArray(), ...$("entry").toArray()];
  return rows.flatMap((row): Hit[] => {
    const e = $(row); const title = stripHtml(e.children("title").first().text());
    const link = e.children("link").first(); const url = (link.attr("href") || link.text() || e.children("guid").first().text()).trim();
    if (!title || !/^https?:\/\//i.test(url)) return [];
    return [{ ...blank(), source: `rss:${host}`, method: "rss", kind: "article", title, url, snippet: clip(e.children("description, summary, content").first().text()),
      author: stripHtml(e.find("author > name, dc\\:creator, author").first().text()) || null, published_at: iso(e.children("pubDate, updated, published").first().text()) }];
  });
}
export function parseRemoteOk(json: any): Hit[] {
  return (Array.isArray(json) ? json : []).flatMap((j: any): Hit[] => j?.position && (j.url || j.id) ? [{ ...blank(), source: "remoteok", method: "remoteok", kind: "job", title: stripHtml(j.position),
    url: j.url || `https://remoteok.com/l/${j.id}`, snippet: clip(`${(j.tags ?? []).join(" ")} ${j.description ?? ""}`), company: j.company ? stripHtml(j.company) : null, location: j.location || "Remote", published_at: iso(j.date ?? j.epoch) }] : []);
}
export function parseGreenhouse(json: any, board: string): Hit[] {
  const jobs = Array.isArray(json) ? json : json?.jobs ?? [];
  return jobs.flatMap((j: any): Hit[] => j?.title && j?.absolute_url ? [{ ...blank(), source: `greenhouse:${board}`, method: "greenhouse", kind: "job", title: stripHtml(j.title), url: j.absolute_url,
    snippet: clip(stripHtml(j.content ?? "")), company: j.company_name ? stripHtml(j.company_name) : board, location: typeof j.location === "string" ? j.location : j.location?.name ?? null, published_at: iso(j.updated_at ?? j.first_published) }] : []);
}
/** Open Contracting Data Standard: a release package (`releases`) or a record package (`records[].compiledRelease`). */
export function parseOcds(json: any, feedUrl: string): Hit[] {
  const releases: any[] = [...(json?.releases ?? []), ...(json?.records ?? []).map((r: any) => r?.compiledRelease).filter(Boolean)];
  return releases.flatMap((r): Hit[] => {
    const t = r?.tender; if (!t?.title) return [];
    const doc = (t.documents ?? []).find((d: any) => /^https?:/i.test(d?.url ?? ""))?.url;
    const value = t.value?.amount ? `${t.value.currency ?? ""} ${t.value.amount}`.trim() : "";
    return [{ ...blank(), source: `ocds:${(() => { try { return new URL(feedUrl).hostname; } catch { return "feed"; } })()}`, method: "procurement", kind: "project", title: stripHtml(t.title),
      url: doc ?? `${feedUrl}${feedUrl.includes("?") ? "&" : "#"}ocid=${encodeURIComponent(r.ocid ?? r.id ?? "")}`, snippet: clip(`${t.description ?? ""} ${value ? `Value ${value}.` : ""} ${t.tenderPeriod?.endDate ? `Closes ${t.tenderPeriod.endDate}.` : ""}`),
      company: r.buyer?.name ? stripHtml(r.buyer.name) : null, location: t.items?.[0]?.deliveryAddress?.region ?? null, published_at: iso(r.date ?? t.tenderPeriod?.startDate) }];
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Methods: how each source is asked. `blocker` says what is missing when a method cannot run at all.

type Search = (query: string) => Promise<string[]>;
type Ctx = { fetch: Fetch; terms: string; objective: string; cfg: Config; now: Date; max: number; search?: Search };
type Method = { id: MethodId; label: string; intents: Intent[]; hosts: string[]; blocker(cfg: Config): string | null; run(ctx: Ctx): Promise<Hit[]> };
const since = (ctx: Ctx) => Math.floor((ctx.now.getTime() - (ctx.cfg.since_days ?? 30) * day) / 1000);
const q = encodeURIComponent;
const joined = <T,>(lists: T[][]) => lists.flat();
/** One fetch per entry; a single failing entry is skipped, and the method only fails when every entry failed. */
async function each<T>(items: string[], fn: (item: string) => Promise<T[]>): Promise<T[]> {
  const out: T[][] = []; let failure: unknown = null;
  for (const item of items) { try { out.push(await fn(item)); } catch (e) { failure = e; } }
  if (!out.length && failure) throw failure;
  return joined(out);
}
/** The words of the request, for choosing registry sources by topic. */
const wordsOf = (c: Ctx) => [...new Set(`${c.objective} ${c.terms}`.toLowerCase().split(/[^\p{L}\p{N}.+#-]+/u).filter((w) => w.length > 2))];
/** Nothing in the registry or in a web search fits this objective. Reported as "skipped" with the reason, never as a source that answered. */
const unresolved = (what: string) => Object.assign(new Error(`No ${what} was found for this objective`), { kind: "unresolved" });
const urlsFrom = async (c: Ctx, query: string) => { try { return c.search ? await c.search(query) : []; } catch { return []; } };
/** Discourse forums that fit the objective: the ported registry first, then forums recognised in web search results. Addresses the person supplied replace this. */
async function forumsFor(c: Ctx): Promise<string[]> {
  if (c.cfg.forums?.length) return c.cfg.forums;
  const found = pickByTags(FORUMS, wordsOf(c), 4).map((f) => f.host);
  if (found.length < 2) for (const u of await urlsFrom(c, `${c.terms} discourse forum`)) { const f = forumFromUrl(u); if (f && !found.includes(f) && found.length < 4) found.push(f); }
  if (!found.length) throw unresolved("Discourse forum");
  return found;
}
async function feedsFor(c: Ctx): Promise<string[]> {
  if (c.cfg.feeds?.length) return c.cfg.feeds;
  const found = pickByTags(FEEDS, wordsOf(c), 4).map((f) => f.url);
  if (!found.length) throw unresolved("news feed");
  return found;
}
async function boardsFor(c: Ctx): Promise<string[]> {
  if (c.cfg.boards?.length) return c.cfg.boards;
  const found: string[] = [];
  for (const u of await urlsFrom(c, `${c.terms} jobs boards.greenhouse.io`)) { const b = boardFromUrl(u); if (b && !found.includes(b) && found.length < 5) found.push(b); }
  if (!found.length) throw unresolved("Greenhouse job board");
  return found;
}
const ghHeaders = (cfg: Config): Record<string, string> => ({ accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(cfg.github?.token ? { authorization: `Bearer ${cfg.github.token}` } : {}) });
/** Runs each source of a built-in method; a source that fails is skipped, and the method only fails when every source failed. */
async function sources(fns: Array<() => Promise<Hit[]>>): Promise<Hit[]> {
  const out: Hit[][] = []; let failure: unknown = null;
  for (const fn of fns) { try { out.push(await fn()); } catch (e) { failure = e; } }
  if (!out.length && failure) throw failure;
  return joined(out);
}

export const METHODS: Method[] = [
  { id: "hackernews", label: "Hacker News", intents: ["problem", "news", "general"], hosts: ["news.ycombinator.com"], blocker: () => null,
    run: async (c) => parseHackerNews(asJson((await c.fetch(`https://hn.algolia.com/api/v1/search?query=${q(c.terms)}&tags=(story,comment)&numericFilters=created_at_i%3E${since(c)}&hitsPerPage=${Math.min(c.max, 50)}`, { robots: "api" })).body)) },
  { id: "stackexchange", label: "Stack Exchange", intents: ["problem", "general"], hosts: ["stackoverflow.com", "serverfault.com", "superuser.com"], blocker: () => null,
    run: async (c) => each(c.cfg.sites?.length ? c.cfg.sites : ["stackoverflow"], async (site) =>
      parseStackExchange(asJson((await c.fetch(`https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${q(c.terms)}&site=${q(site)}&fromdate=${since(c)}&pagesize=${Math.min(c.max, 50)}`, { robots: "api" })).body), site)) },
  { id: "github", label: "GitHub (issues, pull requests, repositories, discussions across all public repositories)", intents: ["problem", "code"], hosts: ["github.com"], blocker: () => null,
    run: async (c) => {
      const asked = c.cfg.github?.kinds?.filter((k) => GITHUB_KINDS.includes(k));
      const kinds: GithubKind[] = asked?.length ? asked : (["issues", "repositories", ...(/\b(pull requests?|prs?)\b/i.test(c.objective) ? ["pull_requests" as const] : []), ...(c.cfg.github?.token ? ["discussions" as const] : [])] as GithubKind[]);
      const days = c.cfg.since_days ?? 30;
      return each(kinds.slice(0, 3), async (kindName) => {
        const kind = kindName as GithubKind;
        if (kind === "discussions" && !c.cfg.github?.token) throw Object.assign(new Error("GitHub discussions can only be searched with a token (JARVOSS_GITHUB_SEARCH_TOKEN)"), { kind: "auth" });
        const ask = async (terms: string) => {
          const r = githubRequest(kind, terms, c.now, days, c.max);
          const body = asJson((await c.fetch(r.url, { robots: "api", method: r.method, ...(r.body ? { body: r.body } : {}), headers: { ...ghHeaders(c.cfg), ...(r.body ? { "content-type": "application/json" } : {}) } })).body);
          return (kind === "repositories" ? parseGithubRepos(body) : kind === "discussions" ? parseGithubDiscussions(body) : parseGithubIssues(body)) as Hit[];
        };
        if (kind !== "issues" && kind !== "pull_requests") return ask(c.terms);
        const [first, ...wider] = githubTermLadder(c.terms);
        const found = await ask(first);
        // Too little to choose from: search again with fewer words. A refused retry (rate limit) keeps what the first search found.
        for (const terms of found.length < 5 ? wider : []) {
          try { found.push(...(await ask(terms)).filter((h) => !found.some((f) => f.url === h.url))); }
          catch (e) { if (!found.length) throw e; }
        }
        return found;
      });
    } },
  { id: "huggingface", label: "Hugging Face (models and Spaces)", intents: ["models", "code"], hosts: ["huggingface.co"], blocker: () => null,
    run: async (c) => each(["models", "spaces"], async (kind) => parseHuggingFace(asJson((await c.fetch(hfUrl(kind as "models" | "spaces", c.terms, c.max), { robots: "api" })).body), kind as "models" | "spaces") as Hit[]) },
  { id: "companies", label: "Companies and startups (YC directory, Show HN launches)", intents: ["companies", "jobs", "news"], hosts: ["ycombinator.com", "workatastartup.com"], blocker: () => null,
    run: async (c) => sources([
      async () => parseYc(asJson((await c.fetch(YC_DIRECTORY, { robots: "api", maxBytes: 15_000_000 })).body), queryStems(c.terms), c.max) as Hit[],
      async () => parseShowHn(asJson((await c.fetch(showHnUrl(c.terms, c.max), { robots: "api" })).body)) as Hit[],
    ]) },
  { id: "reddit", label: "Reddit", intents: ["problem", "general"], hosts: ["reddit.com"],
    blocker: (cfg) => cfg.reddit?.id && cfg.reddit?.secret ? null : "Reddit's robots.txt disallows automated reads, so Jarvoss only uses Reddit's official API. Set JARVOSS_REDDIT_CLIENT_ID and JARVOSS_REDDIT_CLIENT_SECRET (a free Reddit app) to enable it",
    run: async (c) => {
      const auth = Buffer.from(`${c.cfg.reddit!.id}:${c.cfg.reddit!.secret}`).toString("base64");
      const token = asJson((await c.fetch("https://www.reddit.com/api/v1/access_token", { robots: "api", method: "POST", body: "grant_type=client_credentials", headers: { authorization: `Basic ${auth}`, "content-type": "application/x-www-form-urlencoded" } })).body)?.access_token;
      if (!token) throw Object.assign(new Error("Reddit did not issue an access token"), { kind: "auth" });
      const scope = c.cfg.subreddits?.length ? `r/${c.cfg.subreddits.map((s) => s.replace(/^r\//i, "")).join("+")}/` : "";
      return parseReddit(asJson((await c.fetch(`https://oauth.reddit.com/${scope}search?q=${q(c.terms)}&sort=new&t=month&limit=${Math.min(c.max, 50)}${scope ? "&restrict_sr=1" : ""}`, { robots: "api", headers: { authorization: `Bearer ${token}` } })).body));
    } },
  { id: "discourse", label: "Discourse forums", intents: ["problem", "general"], hosts: [], blocker: () => null,
    run: async (c) => each(await forumsFor(c), async (base) => parseDiscourse(asJson((await c.fetch(`${base.replace(/\/+$/, "")}/search.json?q=${q(c.terms)}%20order%3Alatest`, { robots: "api" })).body), base)) },
  { id: "rss", label: "RSS and news feeds", intents: ["news", "companies", "general"], hosts: [], blocker: () => null,
    run: async (c) => each(await feedsFor(c), async (feed) => parseFeed((await c.fetch(feed)).body, feed)) },
  { id: "remoteok", label: "RemoteOK job board", intents: ["jobs", "general"], hosts: ["remoteok.com"], blocker: () => null,
    run: async (c) => parseRemoteOk(asJson((await c.fetch("https://remoteok.com/api", { robots: "api" })).body)) },
  { id: "greenhouse", label: "Greenhouse job boards", intents: ["jobs"], hosts: ["boards.greenhouse.io", "job-boards.greenhouse.io"], blocker: () => null,
    run: async (c) => each(await boardsFor(c), async (board) => parseGreenhouse(asJson((await c.fetch(`https://boards-api.greenhouse.io/v1/boards/${q(board)}/jobs?content=true`, { robots: "api" })).body), board)) },
  // Procurement: feeds the person supplied are the only ones read. Otherwise the tender collectors the original already ran: TenderFinder (QTenders, NSW Buy, TenderLink and VendorPanel notices),
  // QBuild eTender's public current listing and the Queensland forward procurement pipeline.
  { id: "procurement", label: "Procurement notices (TenderFinder, QBuild eTender, Queensland forward pipeline, Open Contracting feeds)", intents: ["projects"], hosts: ["tenderfinder.com.au", "etender.hpw.qld.gov.au", "data.qld.gov.au"], blocker: () => null,
    run: async (c) => c.cfg.procurement_feeds?.length
      ? each(c.cfg.procurement_feeds, async (feed) => parseOcds(asJson((await c.fetch(feed, { robots: "api" })).body), feed))
      : sources([
        async () => parseTenderFinder(asJson((await c.fetch(tenderFinderUrl(c.terms))).body)) as Hit[],
        async () => parseQBuild((await c.fetch(QBUILD_LISTING)).body) as Hit[],
        async () => { const id = ckanDatastoreResource(asJson((await c.fetch(QLD_PIPELINE_PACKAGE, { robots: "api" })).body)); if (!id) throw Object.assign(new Error("The pipeline dataset has no searchable table"), { kind: "unexpected_content" });
          return parseQldPipeline(asJson((await c.fetch(qldPipelineSearch(id, c.terms, c.max), { robots: "api" })).body)) as Hit[]; },
      ]) },
];
export const METHOD_IDS = METHODS.map((m) => m.id) as MethodId[];

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Research caching and learning between executions. Both live in the workflow's own memory (the existing `workflow_memory` store), so a recurring objective gets cheaper and better each run.
// Original: search_index / commercial_llm_reeval_cache (cache) and adaptive_github_discovery / sales_outcomes (yield and outcome weights, back-off after repeated failures).

export type Store = { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> };
export type Outcomes = Record<string, { good: number; bad: number }>;
type MethodStat = { runs: number; fetched: number; kept: number; failures: number; streak: number; last_failure: string | null;
  /** Runs in a row, per search, that came back with results and none of them on topic. */
  misses?: Record<string, { n: number; at: string }> };
export type Learning = { methods: Partial<Record<MethodId, MethodStat>> };
type CacheEntry = { at: string; fetched: number; hits: Hit[] };
const CACHE_KEY = "discovery:cache", LEARN_KEY = "discovery:learning", MAX_CACHE = 30, CACHE_HITS = 60, BACKOFF_STREAK = 3, BACKOFF_MS = 6 * 3600000, IRRELEVANT_MS = 24 * 3600000, MAX_MISSES = 20;
const signature = (s: string) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
const hostScore = (outcomes: Outcomes, host: string) => { const o = outcomes[host]; return o ? (o.good - o.bad) / (o.good + o.bad + 3) : 0; };
/** How much a method has been worth: the share of its runs that kept on-topic results (starting from a neutral prior), moved by what became of leads from its hosts (replied or won against lost or opted out). */
export function methodWeight(m: Method, learning: Learning, outcomes: Outcomes): number {
  const s = learning.methods[m.id], yieldScore = s ? (s.kept + 1) / (s.runs + 2) : 0.5;
  return yieldScore + (m.hosts.length ? m.hosts.reduce((a, h) => a + hostScore(outcomes, h), 0) / m.hosts.length : 0);
}
const backingOff = (m: Method, learning: Learning, now: Date) => { const s = learning.methods[m.id]; return Boolean(s && s.streak >= BACKOFF_STREAK && s.last_failure && now.getTime() - new Date(s.last_failure).getTime() < BACKOFF_MS); };
const offTopic = (m: Method, learning: Learning, search: string, now: Date) => { const x = learning.methods[m.id]?.misses?.[search]; return Boolean(x && x.n >= BACKOFF_STREAK && now.getTime() - new Date(x.at).getTime() < IRRELEVANT_MS); };
/** The method's misses with this run counted: one more for a search that found only off-topic results, cleared by an on-topic one, unchanged by an empty answer. The newest searches are kept. */
function missesAfter(stat: MethodStat, search: string, fetched: number, relevant: number, now: Date): MethodStat["misses"] {
  const { [search]: previous, ...others } = stat.misses ?? {};
  if (relevant) return others;
  if (!fetched) return stat.misses;
  return Object.fromEntries([[search, { n: (previous?.n ?? 0) + 1, at: now.toISOString() }] as const, ...Object.entries(others)].sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, MAX_MISSES));
}

/** The methods worth trying for this objective, best fit first, then best learned yield. A method that cannot run is still listed, with the reason, so the answer can say what was not available. */
export function selectMethods(objective: string, restrict: readonly string[] | undefined, cfg: Config, learning: Learning = { methods: {} }, outcomes: Outcomes = {}): { method: Method; reason: string }[] {
  const wanted = intentsOf(objective);
  if (restrict?.length) {
    const unknown = restrict.filter((r) => !METHOD_IDS.includes(r as MethodId));
    if (unknown.length) throw Object.assign(new Error(`Unknown source ${unknown.join(", ")}. Available: ${METHOD_IDS.join(", ")}`), { kind: "invalid" });
    return restrict.map((id) => ({ method: METHODS.find((m) => m.id === id)!, reason: "named by the request" }));
  }
  const fits = (m: Method) => m.intents.filter((i) => wanted.includes(i));
  const configured = METHODS.filter((m) => fits(m).length && !m.blocker(cfg));
  // A source the request clearly needs but that cannot run is listed so the user hears why, instead of silently getting a different kind of result.
  const needed = METHODS.filter((m) => m.blocker(cfg) && wanted.length && m.intents.length === 1 && wanted.includes(m.intents[0]));
  return [...configured, ...needed].sort((a, b) => fits(b).length - fits(a).length || methodWeight(b, learning, outcomes) - methodWeight(a, learning, outcomes))
    .map((method) => ({ method, reason: `fits a request about ${fits(method).join(" and ")}` }));
}

const matchesOf = (h: Pick<Hit, "title" | "snippet" | "company" | "url">, stems: string[]) => {
  const text = `${h.title} ${h.snippet} ${h.company ?? ""}`.toLowerCase();
  return stems.filter((s) => text.includes(s));
};

export type DiscoverInput = { objective: string; query?: string; sources?: string[]; max_results?: number; config?: Config; now: Date; fetch: Fetch; maxMethods?: number;
  /** Resolves a source from the open web: web search result addresses for a query. Optional; without it only the registry is used. */
  search?: Search;
  /** Where the cache and the learned weights are kept between executions. Omit it (a dry run) and nothing is read or written. */
  store?: Store; persist?: boolean; fresh?: boolean; outcomes?: Outcomes };
export type DiscoverOutput = { results: Hit[]; methods: MethodReport[]; terms: string; intents: Intent[]; blocked: string[]; adapted: boolean };

/** Runs the selected methods. Sources the user named are the only ones used. Otherwise, when the first methods give too little that is on topic, the next suitable ones are tried, up to a bound. */
export async function discover(input: DiscoverInput): Promise<DiscoverOutput> {
  const cfg = input.config ?? {}, max = Math.max(1, Math.min(input.max_results ?? 20, 50)), outcomes = input.outcomes ?? {};
  const terms = (input.query ?? "").trim() || searchTerms(input.objective);
  const stems = queryStems(terms), search = signature([...stems].sort().join(" "));
  const need = stems.length >= 3 ? 2 : 1;
  const learning: Learning = (input.store && await input.store.get(LEARN_KEY).catch(() => null)) || { methods: {} };
  if (!learning.methods) learning.methods = {};
  const cache: Record<string, CacheEntry> = (input.store && !input.fresh && await input.store.get(CACHE_KEY).catch(() => null)) || {};
  const ttl = (cfg.cache_hours ?? 4) * 3600000, cfgSig = signature(JSON.stringify([cfg.forums, cfg.feeds, cfg.boards, cfg.procurement_feeds, cfg.subreddits, cfg.sites, cfg.since_days, cfg.github?.kinds, Boolean(cfg.github?.token)]));
  const plan = selectMethods(input.objective, input.sources, cfg, learning, outcomes);
  const restricted = Boolean(input.sources?.length);
  const budget = input.maxMethods ?? 4, enough = Math.min(max, 5);
  const methods: MethodReport[] = [], kept: Hit[] = [], seen = new Set<string>(), blocked: string[] = [];
  let ran = 0, adapted = false, dirty = false;
  for (const { method, reason } of plan) {
    const blocker = method.blocker(cfg);
    if (blocker) { methods.push({ method: method.id, reason, status: "skipped", fetched: 0, kept: 0, error: blocker }); blocked.push(`${method.label}: ${blocker}`); continue; }
    if (!restricted && backingOff(method, learning, input.now)) { const why = "It failed several runs in a row, so Jarvoss is leaving it alone for a few hours"; methods.push({ method: method.id, reason, status: "skipped", fetched: 0, kept: 0, error: why }); blocked.push(`${method.label}: ${why}`); continue; }
    if (!restricted && offTopic(method, learning, search, input.now)) { const why = "It returned nothing on topic for this search several runs in a row, so Jarvoss is leaving it alone for a day"; methods.push({ method: method.id, reason, status: "skipped", fetched: 0, kept: 0, error: why }); blocked.push(`${method.label}: ${why}`); continue; }
    if (!restricted && ran >= budget) break;
    if (!restricted && ran > 0 && kept.length >= enough) break;       // enough on-topic results: do not spend more requests
    if (ran > 0 && !restricted) adapted = true;
    ran++;
    const stat: MethodStat = learning.methods[method.id] ?? { runs: 0, fetched: 0, kept: 0, failures: 0, streak: 0, last_failure: null };
    const key = `${method.id}|${terms}|${cfgSig}`, hit = cache[key];
    try {
      let raw: Hit[], cached = false;
      if (hit && input.now.getTime() - new Date(hit.at).getTime() < ttl) { raw = hit.hits; cached = true; }
      else { raw = await method.run({ fetch: input.fetch, terms, objective: input.objective, cfg, now: input.now, max, search: input.search }); cache[key] = { at: input.now.toISOString(), fetched: raw.length, hits: raw.slice(0, CACHE_HITS) }; dirty = true; }
      const cutoff = input.now.getTime() - (cfg.since_days ?? 30) * day;
      const relevant = raw.flatMap((h) => {
        const matched = matchesOf(h, stems);
        const fresh = h.kind === "job" || h.kind === "project" || h.kind === "company" || !h.published_at || new Date(h.published_at).getTime() >= cutoff;
        return matched.length >= need && fresh ? [{ ...h, matched }] : [];
      });
      let added = 0;
      for (const h of relevant) { const k = h.url.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase(); if (!seen.has(k)) { seen.add(k); kept.push(h); added++; } }
      methods.push({ method: method.id, reason, status: !raw.length ? "empty" : relevant.length ? "ok" : "irrelevant", fetched: raw.length, kept: added, ...(cached ? { cached: true } : {}) });
      if (!cached) { learning.methods[method.id] = { ...stat, runs: stat.runs + 1, fetched: stat.fetched + raw.length, kept: stat.kept + added, streak: 0, misses: missesAfter(stat, search, raw.length, relevant.length, input.now) }; dirty = true; }
    } catch (e: any) {
      if (e?.kind === "unresolved") { methods.push({ method: method.id, reason, status: "skipped", fetched: 0, kept: 0, error: e.message }); blocked.push(`${method.label}: ${e.message}`); ran--; continue; }
      const error = `${e?.kind ?? "error"}: ${String(e?.message ?? e).slice(0, 160)}`;
      methods.push({ method: method.id, reason, status: "failed", fetched: 0, kept: 0, error });
      learning.methods[method.id] = { ...stat, runs: stat.runs + 1, failures: stat.failures + 1, streak: stat.streak + 1, last_failure: input.now.toISOString() }; dirty = true;
    }
  }
  if (input.store && input.persist !== false && dirty) {
    const newest = Object.entries(cache).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, MAX_CACHE);
    await input.store.set(CACHE_KEY, Object.fromEntries(newest)).catch(() => {});
    await input.store.set(LEARN_KEY, learning).catch(() => {});
  }
  const results = kept.sort((a, b) => b.matched.length - a.matched.length || hostScore(outcomes, hostOf(b.url)) - hostScore(outcomes, hostOf(a.url)) || b.score - a.score || String(b.published_at ?? "").localeCompare(String(a.published_at ?? ""))).slice(0, max);
  return { results, methods, terms, intents: intentsOf(input.objective), blocked, adapted };
}
