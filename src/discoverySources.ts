// Source registry and extra collectors for universal discovery, ported from an earlier internal implementation (apps/automation): config/research_sources.yml (the enabled public Discourse forums and feeds),
// backend/adaptive_github_discovery.py (GitHub Search roles and query shape), backend/hf_models.py (Hugging Face Hub listing), email_outreach/scrapers.py (YC directory),
// backend/acquisition_sources.py (Show HN), backend/tenderfinder.py, backend/qbuild_etender.py and config/manley_scrape_sources.yml (qld_forward_procurement).
// Only public, documented, free interfaces. Sources the original left disabled or planned (Replicate, Civitai, Freelancer, LinkedIn, Indeed, Crunchbase) are not here.
// Pure parsers and data only: fetching and ranking live in discovery.ts.

import { htmlToText } from "./text";

export type Parsed = { source: string; method: string; kind: "discussion" | "job" | "project" | "article" | "company"; title: string; url: string; snippet: string; author: string | null; company: string | null; location: string | null; published_at: string | null; score: number; matched: string[] };

export const stripHtml = (v: unknown) => htmlToText(v).replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
export const clip = (v: unknown, n = 400) => stripHtml(v).slice(0, n);
export const iso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === "") return null;
  const d = typeof v === "number" ? new Date(v < 1e12 ? v * 1000 : v) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const base = (): Pick<Parsed, "snippet" | "author" | "company" | "location" | "published_at" | "score" | "matched"> => ({ snippet: "", author: null, company: null, location: null, published_at: null, score: 0, matched: [] });

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Registry. `tags` are the topic words a source is about; an objective that shares a tag selects the source, so nobody has to supply a forum address or a feed.

export type Forum = { host: string; tags: string };
export const FORUMS: Forum[] = [
  { host: "https://discuss.pytorch.org", tags: "pytorch ml machine learning deep learning gpu cuda training model" },
  { host: "https://discuss.huggingface.co", tags: "huggingface transformers ml machine learning model models datasets inference diffusers" },
  { host: "https://community.openai.com", tags: "openai api gpt chatgpt llm assistants" },
  { host: "https://discuss.ray.io", tags: "ray distributed ml machine learning serve training cluster" },
  { host: "https://forum.cursor.com", tags: "cursor ide coding ai assistant editor" },
  { host: "https://community.cloudflare.com", tags: "cloudflare workers cdn dns hosting website security" },
  { host: "https://replit.discourse.group", tags: "replit hosting coding ide deploy" },
  { host: "https://community.vercel.com", tags: "vercel nextjs next.js deploy hosting frontend website" },
  { host: "https://forums.developer.nvidia.com", tags: "nvidia gpu cuda drivers tensorrt jetson inference" },
  { host: "https://discuss.vllm.ai", tags: "vllm inference llm serving gpu model throughput" },
  { host: "https://community.wandb.ai", tags: "wandb weights biases experiment tracking ml training" },
  { host: "https://forum.langchain.com", tags: "langchain langgraph agents llm rag" },
  { host: "https://community.grafana.com", tags: "grafana monitoring dashboards observability metrics alerts" },
  { host: "https://forums.docker.com", tags: "docker containers compose devops deploy" },
  { host: "https://discuss.kubernetes.io", tags: "kubernetes k8s containers cluster devops deploy" },
  { host: "https://discuss.elastic.co", tags: "elasticsearch elastic kibana search logging observability" },
  { host: "https://forum.weaviate.io", tags: "weaviate vector database embeddings search rag" },
  { host: "https://discuss.hashicorp.com", tags: "terraform vault consul nomad infrastructure devops" },
  { host: "https://discuss.circleci.com", tags: "circleci ci cd pipeline build devops" },
  { host: "https://community.n8n.io", tags: "n8n automation workflow integration no-code zapier" },
  { host: "https://forum.sentry.io", tags: "sentry error monitoring crash bugs" },
  { host: "https://forum.gitlab.com", tags: "gitlab git ci pipeline repository devops" },
  { host: "https://community.jenkins.io", tags: "jenkins ci cd pipeline build devops" },
  { host: "https://community.make.com", tags: "make integromat automation workflow integration no-code" },
  { host: "https://forum.bubble.io", tags: "bubble no-code app builder website" },
  { host: "https://community.fly.io", tags: "fly.io hosting deploy servers" },
  { host: "https://community.render.com", tags: "render hosting deploy servers web service" },
  { host: "https://discuss.linuxcontainers.org", tags: "lxc lxd incus containers linux" },
  { host: "https://forum.level1techs.com", tags: "hardware homelab gpu server pc build linux" },
];

export type Feed = { url: string; tags: string };
export const FEEDS: Feed[] = [
  { url: "https://techcrunch.com/category/artificial-intelligence/feed/", tags: "startup startups funding raised raises fundraise company companies ai investment seed series" },
  { url: "https://www.producthunt.com/feed", tags: "launch launched product startup startups app tool new" },
  { url: "https://huggingface.co/blog/feed.xml", tags: "huggingface ml machine learning model models open source ai" },
  { url: "https://dev.to/feed/tag/ai", tags: "ai developer developers coding llm tutorial" },
  { url: "https://lobste.rs/t/ai.rss", tags: "ai ml programming developer" },
  { url: "https://medium.com/feed/tag/artificial-intelligence", tags: "ai artificial intelligence ml" },
  { url: "https://simonwillison.net/atom/everything/", tags: "llm ai prompt models sqlite python" },
  { url: "https://www.latent.space/feed", tags: "ai engineering llm agents models" },
  { url: "https://forum.proxmox.com/forums/-/index.rss", tags: "proxmox virtualization homelab server" },
];

/** How well a source's tags fit the words of the objective: the number of distinct request words sharing a stem with a tag. */
export function tagFit(tags: string, words: string[]): number {
  const t = tags.toLowerCase().split(/\s+/).filter(Boolean);
  return new Set(words.filter((w) => w.length > 2 && t.some((x) => x === w || (w.length > 3 && (x.startsWith(w) || w.startsWith(x)) && Math.min(x.length, w.length) >= 4)))).size;
}
export function pickByTags<T extends { tags: string }>(list: T[], words: string[], max: number): T[] {
  return list.map((s) => ({ s, n: tagFit(s.tags, words) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, max).map((x) => x.s);
}

/** A Discourse forum recognised from a search result: Discourse topic addresses are always `/t/<slug>/<id>`. */
export function forumFromUrl(url: string): string | null {
  const m = /^(https?:\/\/[^/]+)\/t\/[^/]+\/\d+/i.exec(url); return m ? m[1].toLowerCase() : null;
}
/** A Greenhouse job board recognised from a search result, for example boards.greenhouse.io/acme/jobs/1. */
export function boardFromUrl(url: string): string | null {
  const m = /^https?:\/\/(?:job-)?boards(?:\.eu)?\.greenhouse\.io\/([a-z0-9_-]+)/i.exec(url);
  return m && !["embed", "v1"].includes(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// GitHub: cross-repository discovery with the Search API. The roles follow adaptive_github_discovery.py: a generic root is searched in a constrained form, results carry the repository they came from.

export const GITHUB_KINDS = ["issues", "pull_requests", "repositories", "discussions"] as const;
export type GithubKind = (typeof GITHUB_KINDS)[number];
const ghDay = (d: Date) => d.toISOString().slice(0, 10);

/** The search address for one kind. Issues and pull requests share an endpoint and differ by `is:`. Discussions are only searchable through GraphQL, so they get a request body instead. */
/** GitHub search needs EVERY word to match, so request wording ("where", "can", "open") and a long objective both return nothing. */
const GITHUB_FILLER = new Set(["where", "when", "how", "what", "why", "can", "could", "would", "should", "will", "do", "does", "be", "been", "am", "not", "but", "so", "as", "at", "by", "if", "into", "that's", "i'm", "someone", "anyone", "developer", "developers", "open", "helpful", "helpfully", "help", "comment", "reply", "respond", "github"]);
/** The searches to try for issues and pull requests, narrowest first: the leading four distinctive words, then three. */
export function githubTermLadder(terms: string): string[] {
  const words = terms.split(/\s+/).filter(Boolean), kept = words.filter((w) => !GITHUB_FILLER.has(w.toLowerCase()));
  const use = kept.length ? kept : words;
  return [...new Set([use.slice(0, 4).join(" "), use.slice(0, 3).join(" ")])];
}
export function githubRequest(kind: GithubKind, terms: string, now: Date, sinceDays: number, max: number): { url: string; method: "GET" | "POST"; body?: string } {
  const per = Math.min(Math.max(max, 1), 50), from = ghDay(new Date(now.getTime() - sinceDays * 86400000));
  const q = (s: string) => encodeURIComponent(s);
  if (kind === "issues") return { url: `https://api.github.com/search/issues?q=${q(`${terms} is:issue is:open is:public -author:app/github-actions created:>=${from} in:title,body`)}&per_page=${per}`, method: "GET" };
  if (kind === "pull_requests") return { url: `https://api.github.com/search/issues?q=${q(`${terms} is:pr is:open is:public -author:app/github-actions created:>=${from} in:title,body`)}&per_page=${per}`, method: "GET" };
  if (kind === "repositories") return { url: `https://api.github.com/search/repositories?q=${q(`${terms} pushed:>=${from} in:name,description,readme`)}&sort=stars&order=desc&per_page=${per}`, method: "GET" };
  const query = `query($q:String!,$n:Int!){search(query:$q,type:DISCUSSION,first:$n){nodes{... on Discussion{title url bodyText createdAt upvoteCount author{login} repository{nameWithOwner}}}}}`;
  return { url: "https://api.github.com/graphql", method: "POST", body: JSON.stringify({ query, variables: { q: `${terms} created:>=${from}`, n: per } }) };
}
export function parseGithubIssues(json: any): Parsed[] {
  return (json?.items ?? []).flatMap((i: any): Parsed[] => {
    if (!i?.html_url || !i?.title) return [];
    const repo = String(i.repository_url ?? "").replace("https://api.github.com/repos/", "") || String(i.html_url).split("/").slice(3, 5).join("/");
    const pr = Boolean(i.pull_request);
    return [{ ...base(), source: `github:${repo}`, method: "github", kind: "discussion", title: `${pr ? "[PR] " : ""}${stripHtml(i.title)}`, url: i.html_url, snippet: clip(i.body ?? ""), author: i.user?.login ?? null, company: repo.split("/")[0] || null,
      published_at: iso(i.created_at), score: Number(i.reactions?.total_count ?? 0) + Number(i.comments ?? 0) }];
  });
}
export function parseGithubRepos(json: any): Parsed[] {
  return (json?.items ?? []).flatMap((r: any): Parsed[] => r?.html_url && r?.full_name && !r.private && !r.disabled && !r.archived
    ? [{ ...base(), source: "github:repositories", method: "github", kind: "project", title: r.full_name, url: r.html_url, snippet: clip(`${r.description ?? ""} ${(r.topics ?? []).join(" ")}`), author: r.owner?.login ?? null, company: r.owner?.login ?? null,
      published_at: iso(r.pushed_at ?? r.updated_at), score: Number(r.stargazers_count ?? 0) }] : []);
}
export function parseGithubDiscussions(json: any): Parsed[] {
  return (json?.data?.search?.nodes ?? []).flatMap((d: any): Parsed[] => d?.url && d?.title
    ? [{ ...base(), source: `github:${d.repository?.nameWithOwner ?? "discussions"}`, method: "github", kind: "discussion", title: `[Discussion] ${stripHtml(d.title)}`, url: d.url, snippet: clip(d.bodyText ?? ""), author: d.author?.login ?? null,
      company: String(d.repository?.nameWithOwner ?? "").split("/")[0] || null, published_at: iso(d.createdAt), score: Number(d.upvoteCount ?? 0) }] : []);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Hugging Face Hub (hf_models.py, acquisition_sources.hf_spaces): public models and Spaces, author kept as the company. No contact is claimed: the Hub publishes none.

export const hfUrl = (kind: "models" | "spaces", terms: string, max: number) => `https://huggingface.co/api/${kind}?search=${encodeURIComponent(terms)}&sort=lastModified&direction=-1&limit=${Math.min(Math.max(max, 1), 50)}`;
export function parseHuggingFace(json: any, kind: "models" | "spaces"): Parsed[] {
  return (Array.isArray(json) ? json : []).flatMap((m: any): Parsed[] => {
    const id = String(m?.id ?? m?.modelId ?? ""); if (!id.includes("/") || m.private || m.disabled) return [];
    const author = m.author || id.split("/")[0];
    return [{ ...base(), source: `huggingface:${kind}`, method: "huggingface", kind: "project", title: id, url: `https://huggingface.co/${kind === "spaces" ? "spaces/" : ""}${id}`, author, company: author,
      snippet: clip(`${m.pipeline_tag ?? m.sdk ?? ""} ${(m.tags ?? []).filter((t: string) => !t.includes(":")).slice(0, 8).join(" ")} ${m.downloads ? `${m.downloads} downloads.` : ""} ${m.likes ? `${m.likes} likes.` : ""}`),
      published_at: iso(m.lastModified ?? m.createdAt), score: Number(m.downloads ?? 0) / 100 + Number(m.likes ?? 0) }];
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Companies and startups (scrapers.scrape_yc_directory, acquisition_sources show_hn): the YC company directory and Show HN launches.

export const YC_DIRECTORY = "https://yc-oss.github.io/api/companies/all.json";
export function parseYc(json: any, stems: string[], max: number): Parsed[] {
  const out: Parsed[] = [];
  for (const c of Array.isArray(json) ? json : []) {
    if (!c?.name) continue;
    const industries = [...(c.industries ?? []), c.industry, c.subindustry].filter(Boolean).join(" "), tags = (c.tags ?? []).join(" ");
    const snippet = clip(`${c.one_liner ?? ""} ${industries} ${tags}${c.batch ? ` YC ${c.batch}.` : ""}${c.isHiring ? " Hiring." : ""}${c.team_size ? ` Team of ${c.team_size}.` : ""}`);
    const text = `${c.name} ${snippet} ${c.long_description ?? ""}`.toLowerCase();
    const hits = stems.filter((s) => text.includes(s));
    if (stems.length && !hits.length) continue;
    out.push({ ...base(), source: "yc_directory", method: "companies", kind: "company", title: stripHtml(c.name), url: c.website || c.url || `https://www.ycombinator.com/companies/${c.slug ?? ""}`, snippet, company: stripHtml(c.name),
      location: c.all_locations || null, published_at: iso(c.launched_at), score: hits.length + (c.isHiring ? 2 : 0) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, max);
}
export const showHnUrl = (terms: string, max: number) => `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(terms)}&tags=show_hn&hitsPerPage=${Math.min(Math.max(max, 1), 50)}`;
export function parseShowHn(json: any): Parsed[] {
  return (json?.hits ?? []).flatMap((h: any): Parsed[] => h?.objectID && h?.title
    ? [{ ...base(), source: "hacker_news:show", method: "companies", kind: "company", title: stripHtml(h.title).replace(/^Show HN:\s*/i, ""), url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`, snippet: clip(h.story_text ?? h.title), author: h.author ?? null,
      published_at: iso(h.created_at ?? h.created_at_i), score: Number(h.points ?? 0) }] : []);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Tenders: the collectors the original already ran. TenderFinder republishes QTenders, NSW Buy, TenderLink and VendorPanel notices (their own pages disallow automated access), QBuild eTender
// lists every current Queensland government building tender publicly, and the Queensland forward procurement pipeline is an open CKAN dataset.

export const tenderFinderUrl = (terms: string) => `https://tenderfinder.com.au/api/tenders?q=${encodeURIComponent(terms.slice(0, 120))}`;
export function parseTenderFinder(json: any): Parsed[] {
  return (json?.tenders ?? []).flatMap((t: any): Parsed[] => t?.id && t?.title && (t.status ?? "open") === "open"
    ? [{ ...base(), source: "tenderfinder", method: "procurement", kind: "project", title: stripHtml(t.title), url: `https://tenderfinder.com.au/tenders/${t.id}`, company: t.agency ? stripHtml(t.agency) : null, location: t.jurisdiction ? String(t.jurisdiction).toUpperCase() : null,
      snippet: clip(`${t.category ?? ""} ${t.closingAt ? `Closes ${t.closingAt}.` : ""} ${t.ocdsId ? `Reference ${t.ocdsId}.` : ""}`), published_at: iso(t.publishedAt ?? t.createdAt) }] : []);
}
export const QBUILD_LISTING = "https://etender.hpw.qld.gov.au/public/TendersListingCurrent.aspx";
/** First page of QBuild eTender's public current-tenders listing. The email addresses and the named officers are not taken: only the tender. */
export function parseQBuild(html: string): Parsed[] {
  const out: Parsed[] = [];
  for (const block of String(html ?? "").split('<div class="tenderListTop">').slice(1)) {
    const link = /<a [^>]*href="(TenderDetails\w+\.aspx\?(?:[^"]*&amp;)?tid=(\d+))"[^>]*>([^<]+)<\/a>\s*<\/td>\s*<td>\s*<a [^>]*href="[^"]*"[^>]*>([^<]+)<\/a>/.exec(block);
    if (!link) continue;
    const label = (name: string) => stripHtml((new RegExp(`${name}:</td>\\s*<td class="tenderListItemData">(.*?)</td>`, "s").exec(block) ?? [])[1] ?? "");
    out.push({ ...base(), source: "qbuild_etender", method: "procurement", kind: "project", title: stripHtml(link[4]), url: `https://etender.hpw.qld.gov.au/public/TenderDetailsActive.aspx?listingPage=Current&tid=${link[2]}`, company: "Queensland Government (QBuild)",
      location: label("Regions") || null, snippet: clip(`${stripHtml(link[3])}. ${label("Category")}. ${label("Local Authorities")}. ${label("Close Date") ? `Closes ${label("Close Date")}.` : ""}`) });
  }
  return out;
}
export const QLD_PIPELINE_PACKAGE = "https://www.data.qld.gov.au/api/3/action/package_show?id=forward-procurement-pipeline";
export const qldPipelineSearch = (resourceId: string, terms: string, max: number) => `https://www.data.qld.gov.au/api/3/action/datastore_search?resource_id=${encodeURIComponent(resourceId)}&q=${encodeURIComponent(terms)}&limit=${Math.min(Math.max(max, 1), 50)}`;
export function ckanDatastoreResource(json: any): string | null {
  const r = (json?.result?.resources ?? []).find((x: any) => x?.datastore_active && x?.id); return r ? String(r.id) : null;
}
export function parseQldPipeline(json: any): Parsed[] {
  return (json?.result?.records ?? []).flatMap((r: any): Parsed[] => r?.["Program Description"]
    ? [{ ...base(), source: "qld_forward_procurement", method: "procurement", kind: "project", title: clip(r["Program Description"], 200), url: `https://www.data.qld.gov.au/dataset/forward-procurement-pipeline?record=${r._id ?? encodeURIComponent(String(r["Program Description"]).slice(0, 40))}`,
      company: r.Agency ? stripHtml(r.Agency) : null, location: r["Region SA4"] ? stripHtml(r["Region SA4"]) : null,
      snippet: clip([r["Category Group"], r["Spend Range"] ? `Spend ${r["Spend Range"]}` : "", r["Estimated Timing for Release to Market"] ? `Release ${r["Estimated Timing for Release to Market"]}` : "", r["Business Unit"]].filter(Boolean).join(". ")) }] : []);
}
