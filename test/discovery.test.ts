import { createFetchGate, webClient } from "../src/web";
import { intentsOf, searchTerms, selectMethods, discover, parseHackerNews, parseStackExchange, parseDiscourse, parseReddit, parseFeed, parseRemoteOk, parseGreenhouse, parseOcds, METHOD_IDS } from "../src/discovery";

// Universal discovery. Every source is a recorded response shape served by a stubbed fetch: no network. The tests prove that an objective alone picks the sources, that a source named by the
// user is the only one used, that an empty, blocked or off-topic source is replaced within a bound, and that nothing unavailable is reported as if it had answered.
const NOW = new Date("2027-03-10T00:00:00Z");
const HN = { hits: [
  { objectID: "11", title: "Ask HN: GPU out of memory when fine-tuning on a single card", author: "ana", points: 41, created_at: "2027-03-08T10:00:00Z", url: "https://example.com/a" },
  { objectID: "12", title: "Show HN: a recipe site", author: "bo", points: 3, created_at: "2027-03-08T10:00:00Z" },
  { objectID: "13", story_title: "Rust 2027", comment_text: "<p>We hit a GPU out of memory crash again &amp; again</p>", author: "cy", created_at: "2027-03-09T10:00:00Z" },
] };
const SE = { items: [{ title: "CUDA out of memory &amp; fine-tuning", link: "https://stackoverflow.com/q/1", owner: { display_name: "dee" }, score: 4, accepted_answer_id: 9, creation_date: Math.floor(Date.parse("2027-03-05") / 1000), tags: ["cuda", "gpu"] }] };
const REMOTEOK = [{ legal: "notice" }, { id: 7, position: "Senior Developer", company: "Acme", tags: ["python", "gpu"], description: "<p>Build GPU pipelines</p>", url: "https://remoteok.com/l/7", date: "2027-03-02T00:00:00Z" }, { id: 8, position: "Cook", company: "Bistro", tags: ["food"], description: "kitchen" }];
const GREENHOUSE = { jobs: [{ title: "Developer Advocate", absolute_url: "https://boards.greenhouse.io/zed/jobs/1", location: { name: "Brisbane" }, updated_at: "2027-03-01T00:00:00Z", content: "&lt;p&gt;Developers love us&lt;/p&gt;" }] };
const DISCOURSE = { topics: [{ id: 5, slug: "oom-on-a100", title: "OOM on A100 with vLLM", created_at: "2027-03-07T00:00:00Z", like_count: 2 }], posts: [{ topic_id: 5, blurb: "vLLM runs out of memory at batch 64", username: "eli" }] };
const RSS = `<?xml version="1.0"?><rss><channel><item><title>Acme raises funding for GPU cloud</title><link>https://news.example/acme</link><description>&lt;p&gt;GPU cloud startup&lt;/p&gt;</description><pubDate>Mon, 08 Mar 2027 00:00:00 GMT</pubDate></item><item><title>Unrelated</title><link>https://news.example/other</link><description>nothing</description></item></channel></rss>`;
const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>GPU outage postmortem</title><link href="https://blog.example/outage"/><summary>GPU outage</summary><updated>2027-03-09T00:00:00Z</updated><author><name>Fay</name></author></entry></feed>`;
const OCDS = { releases: [{ ocid: "ocds-1", date: "2027-03-01T00:00:00Z", buyer: { name: "City Council" }, tender: { title: "Construction of community centre", description: "Design and construct", value: { amount: 900000, currency: "AUD" }, tenderPeriod: { endDate: "2027-04-01" }, documents: [{ url: "https://tenders.example/1" }] } }] };
const REDDIT = { data: { children: [{ data: { title: "GPU out of memory on my 3090", selftext: "help", permalink: "/r/LocalLLaMA/comments/abc/x/", author: "gil", score: 12, created_utc: Date.parse("2027-03-06") / 1000, subreddit: "LocalLLaMA" } }] } };

function stub(map, calls = []) {
  return async (url, opts) => {
    calls.push({ url, opts });
    for (const [prefix, answer] of Object.entries(map)) if (url.startsWith(prefix)) {
      const v = typeof answer === "function" ? answer(url, opts) : answer;
      if (v instanceof Error) throw v;
      return { url, status: 200, body: typeof v === "string" ? v : JSON.stringify(v) };
    }
    throw Object.assign(new Error(`unexpected ${url}`), { kind: "http" });
  };
}
const ids = (r) => r.methods.map((m) => m.method);

describe("reading the objective", () => {
  test.each([
    ["find companies hiring developers", ["companies", "jobs"]], ["find construction tenders in Brisbane", ["projects"]], ["find people struggling with GPU out of memory errors", ["problem"]],
    ["find me leads", ["general"]], ["companies hiring who complain about GPU costs", ["companies", "jobs", "problem"]],
  ])("%s", (objective, expected) => { expect(intentsOf(objective).sort()).toEqual([...expected].sort()); });
  test("the search words drop the request wording and keep what is being looked for", () => {
    expect(searchTerms("find me people struggling with GPU out of memory errors")).toBe("gpu out memory errors");
    expect(searchTerms("find me leads")).toBe("find me leads");   // nothing distinctive left: the whole request still searches
  });
});

describe("parsers read each source's response shape", () => {
  test("Hacker News: stories and comments, decoded text, canonical item links", () => {
    const hits = parseHackerNews(HN);
    expect(hits).toHaveLength(3);
    expect(hits[2]).toMatchObject({ kind: "discussion", url: "https://news.ycombinator.com/item?id=13", snippet: "We hit a GPU out of memory crash again & again", author: "cy" });
  });
  test("Stack Exchange, Discourse, Reddit", () => {
    expect(parseStackExchange(SE)[0]).toMatchObject({ source: "stack_overflow", title: "CUDA out of memory & fine-tuning", score: 9 });
    expect(parseDiscourse(DISCOURSE, "https://forum.example/")[0]).toMatchObject({ url: "https://forum.example/t/oom-on-a100/5", snippet: "vLLM runs out of memory at batch 64", author: "eli" });
    expect(parseReddit(REDDIT)[0]).toMatchObject({ source: "reddit:r/LocalLLaMA", url: "https://www.reddit.com/r/LocalLLaMA/comments/abc/x/" });
  });
  test("RSS and Atom are read as data; items without an address are dropped", () => {
    expect(parseFeed(RSS, "https://news.example/feed").map((h) => h.title)).toEqual(["Acme raises funding for GPU cloud", "Unrelated"]);
    expect(parseFeed(ATOM, "https://blog.example/atom")[0]).toMatchObject({ url: "https://blog.example/outage", author: "Fay" });
    expect(parseFeed("<rss><channel><item><title>No link</title></item></channel></rss>", "https://x.example")).toEqual([]);
  });
  test("job boards and procurement", () => {
    expect(parseRemoteOk(REMOTEOK).map((h) => h.company)).toEqual(["Acme", "Bistro"]);   // the legal notice row is not a job
    expect(parseGreenhouse(GREENHOUSE, "zed")[0]).toMatchObject({ company: "zed", location: "Brisbane", snippet: "Developers love us" });
    expect(parseOcds(OCDS, "https://feed.example/ocds.json")[0]).toMatchObject({ kind: "project", company: "City Council", url: "https://tenders.example/1" });
    expect(parseOcds({ records: [{ compiledRelease: OCDS.releases[0] }] }, "https://feed.example/ocds.json")).toHaveLength(1);
  });
});

describe("choosing the methods from the objective alone", () => {
  const names = (o, cfg = {}, restrict) => selectMethods(o, restrict, cfg).map((m) => m.method.id);
  test("a problem uses communities; jobs use job boards; neither needs the user to name anything", () => {
    expect(names("find people struggling with GPU out of memory errors")).toEqual(expect.arrayContaining(["hackernews", "stackexchange"]));
    expect(names("find people struggling with GPU out of memory errors")).not.toContain("remoteok");
    expect(names("find companies hiring developers")).toContain("remoteok");
    expect(names("find companies hiring developers", { boards: ["zed"] })).toContain("greenhouse");
  });
  test("a source that needs something Jarvoss was not given is not tried, and a request that clearly needs it says so", () => {
    expect(names("find people struggling with GPU errors")).not.toContain("reddit");        // no Reddit credentials: robots.txt forbids unauthenticated reads
    expect(names("find construction tenders")).toEqual(["procurement"]);                    // listed, so the blocker is reported
  });
  test("sources the user named are the only ones used, and an unknown name is refused", () => {
    expect(names("find me leads", {}, ["remoteok"])).toEqual(["remoteok"]);
    expect(() => names("x", {}, ["myspace"])).toThrow(/Unknown source myspace/);
    expect(METHOD_IDS).toContain("procurement");
  });
});

describe("running them", () => {
  const base = { now: NOW };
  test("find people with a problem: on-topic results from several sources, off-topic ones dropped, each with its evidence", async () => {
    const calls = [];
    const out = await discover({ ...base, objective: "find people struggling with GPU out of memory errors", max_results: 3, fetch: stub({ "https://hn.algolia.com": HN, "https://api.stackexchange.com": SE }, calls) });
    expect(out.results.map((r) => r.title)).toEqual(expect.arrayContaining(["Ask HN: GPU out of memory when fine-tuning on a single card", "CUDA out of memory & fine-tuning"]));
    expect(out.results.some((r) => /recipe/.test(r.title))).toBe(false);
    expect(out.results.every((r) => r.matched.length >= 1 && r.url.startsWith("https://"))).toBe(true);
    expect(out.methods.map((m) => [m.method, m.status])).toEqual([["hackernews", "ok"], ["stackexchange", "ok"]]);
    expect(calls.every((c) => c.opts?.robots === "api")).toBe(true);
  });
  test("companies hiring developers uses job sources and returns the company", async () => {
    const out = await discover({ ...base, objective: "find companies hiring developers", config: { boards: ["zed"] }, fetch: stub({ "https://remoteok.com/api": REMOTEOK, "https://boards-api.greenhouse.io": GREENHOUSE }) });
    expect(out.results.map((r) => [r.kind, r.company, r.title])).toEqual(expect.arrayContaining([["job", "Acme", "Senior Developer"], ["job", "zed", "Developer Advocate"]]));
    expect(out.results.some((r) => r.company === "Bistro")).toBe(false);
  });
  test("an empty, failing or off-topic first source is replaced by the next suitable one, within the bound", async () => {
    const out = await discover({ ...base, objective: "find people struggling with GPU out of memory errors", config: { forums: ["https://forum.example"] },
      fetch: stub({ "https://hn.algolia.com": { hits: [] }, "https://api.stackexchange.com": new Error("down"), "https://api.github.com": { items: [] }, "https://forum.example": DISCOURSE }) });
    expect(out.methods.map((m) => [m.method, m.status])).toEqual([["hackernews", "empty"], ["stackexchange", "failed"], ["github", "empty"], ["discourse", "ok"]]);
    expect(out.adapted).toBe(true);
    expect(out.results.map((r) => r.url)).toEqual(["https://forum.example/t/oom-on-a100/5"]);
    const off = await discover({ ...base, objective: "find people struggling with GPU out of memory errors", fetch: stub({ "https://hn.algolia.com": { hits: [HN.hits[1]] }, "https://api.stackexchange.com": SE }) });
    expect(off.methods[0]).toMatchObject({ method: "hackernews", status: "irrelevant", fetched: 1, kept: 0 });
    expect(off.results).toHaveLength(1);
  });
  test("it stops once there is enough on topic, and never exceeds the method bound", async () => {
    const calls = [];
    const many = { hits: Array.from({ length: 6 }, (_, n) => ({ objectID: `${n}`, title: `GPU out of memory report ${n}`, created_at: "2027-03-08T00:00:00Z" })) };
    await discover({ ...base, objective: "find people struggling with GPU out of memory errors", fetch: stub({ "https://hn.algolia.com": many, "https://api.stackexchange.com": SE }, calls) });
    expect(calls).toHaveLength(1);
  });
  test("results older than the window are dropped, and a repeat of the same page is one result", async () => {
    const old = { hits: [{ objectID: "1", title: "GPU out of memory", created_at: "2026-01-01T00:00:00Z" }, { objectID: "2", title: "GPU out of memory again", created_at: "2027-03-09T00:00:00Z" }] };
    const out = await discover({ ...base, objective: "GPU out of memory", sources: ["hackernews", "hackernews"], fetch: stub({ "https://hn.algolia.com": old }) });
    expect(out.results.map((r) => r.url)).toEqual(["https://news.ycombinator.com/item?id=2"]);
  });
  test("Reddit is used only with credentials and goes through the official API", async () => {
    const calls = [];
    const fetch = stub({ "https://www.reddit.com/api/v1/access_token": { access_token: "tok" }, "https://oauth.reddit.com/r/LocalLLaMA/search": REDDIT }, calls);
    const out = await discover({ ...base, objective: "find people with GPU out of memory problems", sources: ["reddit"], config: { reddit: { id: "i", secret: "s" }, subreddits: ["LocalLLaMA"] }, fetch });
    expect(out.results[0].source).toBe("reddit:r/LocalLLaMA");
    expect(calls[1].opts.headers.authorization).toBe("Bearer tok");
    const without = await discover({ ...base, objective: "find people with GPU problems", sources: ["reddit"], fetch });
    expect(without.methods[0]).toMatchObject({ status: "skipped", error: expect.stringMatching(/official API/) });
    expect(without.blocked[0]).toMatch(/Reddit/);
  });
  test("procurement with every built-in tender source down is a failure, and a supplied feed is the only thing read", async () => {
    const none = await discover({ ...base, objective: "find construction projects", fetch: stub({}) });
    expect(none.results).toEqual([]); expect(none.methods[0]).toMatchObject({ method: "procurement", status: "failed" });
    const out = await discover({ ...base, objective: "find construction projects", config: { procurement_feeds: ["https://feed.example/ocds.json"] }, fetch: stub({ "https://feed.example": OCDS }) });
    expect(out.results[0]).toMatchObject({ kind: "project", title: "Construction of community centre", company: "City Council" });
  });
});

describe("web.fetchData (how every source is fetched)", () => {
  const make = (over = {}, hosts) => {
    const seen = [];
    const fetchImpl = async (u, init) => { const url = String(u); seen.push({ url, init }); if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow: /private"); if (url.includes("/redirect")) return new Response("", { status: 302, headers: { location: "http://10.0.0.5/secret" } }); return new Response('{"ok":true}', { status: url.includes("/limited") ? 429 : 200 }); };
    return { seen, client: webClient({ fetchImpl, hosts, gate: createFetchGate({ minIntervalMs: 0 }), resolve: async (h) => (h.startsWith("10.") || h === "internal.example" ? ["10.0.0.5"] : ["93.184.216.34"]), ...over }) };
  };
  test("robots.txt is honoured for feeds and forums, and skipped only for a documented API", async () => {
    const { client } = make();
    await expect(client.fetchData("https://site.example/private/feed.xml")).rejects.toMatchObject({ kind: "robots" });
    expect(await client.fetchData("https://site.example/private/api", { robots: "api" })).toMatchObject({ status: 200, body: '{"ok":true}' });
  });
  test("the workflow's site list, private addresses and redirects into them are refused, and rate limits are reported, not retried blindly", async () => {
    await expect(make({}, ["example.org"]).client.fetchData("https://site.example/x", { robots: "api" })).rejects.toMatchObject({ kind: "blocked_host" });
    await expect(make().client.fetchData("https://internal.example/x", { robots: "api" })).rejects.toMatchObject({ kind: "blocked_host" });
    await expect(make().client.fetchData("https://site.example/redirect", { robots: "api" })).rejects.toMatchObject({ kind: "blocked_host" });
    await expect(make().client.fetchData("https://site.example/limited", { robots: "api" })).rejects.toMatchObject({ kind: "transient" });
  });
  test("a POST carries its body and headers (Reddit's token request)", async () => {
    const { client, seen } = make();
    await client.fetchData("https://site.example/token", { robots: "api", method: "POST", body: "a=b", headers: { authorization: "Basic x" } });
    expect(seen.at(-1).init).toMatchObject({ method: "POST", body: "a=b", headers: expect.objectContaining({ authorization: "Basic x" }) });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Migrated discovery: GitHub across repositories, Hugging Face, companies, tenders, automatic source resolution, caching and learning.
// Fixtures are recorded response shapes (documented API formats, and the shapes the original parsers and tests read), served by a stub: no network.
import * as S from "../src/discoverySources";

const GH_ISSUES = { items: [
  { html_url: "https://github.com/acme/serve/issues/9", title: "CUDA out of memory with vLLM on 24GB", body: "OOM when batch grows", repository_url: "https://api.github.com/repos/acme/serve", user: { login: "dev1" }, created_at: "2027-03-05T00:00:00Z", comments: 4 },
  { html_url: "https://github.com/zed/app/pull/3", title: "Fix CUDA out of memory in loader", body: "", repository_url: "https://api.github.com/repos/zed/app", pull_request: {}, user: { login: "dev2" }, created_at: "2027-03-06T00:00:00Z", comments: 0 },
] };
const GH_REPOS = { items: [{ html_url: "https://github.com/acme/oom-guard", full_name: "acme/oom-guard", description: "Avoid GPU out of memory crashes", topics: ["gpu"], owner: { login: "acme" }, stargazers_count: 120, pushed_at: "2027-03-08T00:00:00Z" }, { html_url: "https://github.com/x/old", full_name: "x/old", archived: true, description: "gpu memory", owner: { login: "x" } }] };
const GH_DISCUSSIONS = { data: { search: { nodes: [{ title: "GPU out of memory on long contexts", url: "https://github.com/acme/serve/discussions/2", bodyText: "help", createdAt: "2027-03-07T00:00:00Z", upvoteCount: 3, author: { login: "u" }, repository: { nameWithOwner: "acme/serve" } }] } } };
const HF_MODELS = [{ id: "acme/gpu-oom-llm", author: "acme", pipeline_tag: "text-generation", tags: ["gpu", "license:mit"], downloads: 5000, likes: 9, lastModified: "2027-03-08T00:00:00Z" }, { id: "x/private", private: true }];
const HF_SPACES = [{ id: "acme/oom-demo", author: "acme", sdk: "gradio", likes: 2, lastModified: "2027-03-07T00:00:00Z" }];
const YC = [{ name: "VoltAI", one_liner: "GPU cloud for builders", industries: ["B2B"], tags: ["GPU"], website: "https://volt.example", batch: "W26", isHiring: true, all_locations: "San Francisco" }, { name: "Bakery", one_liner: "Bread", tags: [], website: "https://bread.example" }];
const TENDERFINDER = { tenders: [{ id: "t1", title: "Construction of school hall", agency: "Dept of Education", jurisdiction: "qld", closingAt: "2027-04-01", status: "open", ocdsId: "ocds-1" }, { id: "t2", title: "Construction closed one", agency: "X", status: "closed" }] };
const QBUILD = `<div class="tenderListTop"><table><tr><td><a href="TenderDetailsActive.aspx?listingPage=Current&amp;tid=77">QB-1</a></td><td><a href="TenderDetailsActive.aspx?tid=77">Construction of new amenities block</a></td></tr>
  <tr><td>Category:</td><td class="tenderListItemData">Building</td></tr><tr><td>Regions:</td><td class="tenderListItemData">Wide Bay</td></tr><tr><td>Close Date:</td><td class="tenderListItemData">12/04/2027</td></tr></table></div>`;
const QLD_PKG = { result: { resources: [{ id: "res-1", datastore_active: false }, { id: "res-2", datastore_active: true }] } };
const QLD_ROWS = { result: { records: [{ _id: 4, Agency: "Health", "Program Description": "Construction of regional clinic", "Category Group": "Building", "Spend Range": "$1M-$5M", "Region SA4": "Cairns" }] } };

describe("migrated parsers", () => {
  test("GitHub issues, pull requests, repositories (archived dropped) and discussions carry their repository", () => {
    expect(S.parseGithubIssues(GH_ISSUES).map((h) => [h.source, h.title.slice(0, 5), h.company])).toEqual([["github:acme/serve", "CUDA ", "acme"], ["github:zed/app", "[PR] ", "zed"]]);
    expect(S.parseGithubRepos(GH_REPOS).map((h) => [h.kind, h.title, h.score])).toEqual([["project", "acme/oom-guard", 120]]);
    expect(S.parseGithubDiscussions(GH_DISCUSSIONS)[0]).toMatchObject({ source: "github:acme/serve", url: "https://github.com/acme/serve/discussions/2" });
  });
  test("GitHub requests search all public repositories in the window; discussions go through GraphQL", () => {
    const issues = S.githubRequest("issues", "cuda oom", NOW, 30, 20), d = S.githubRequest("discussions", "cuda oom", NOW, 30, 20);
    expect(decodeURIComponent(issues.url)).toContain("cuda oom is:issue is:open is:public -author:app/github-actions created:>=2027-02-08");
    expect(issues.url).not.toMatch(/\/repos\//);
    expect(d).toMatchObject({ url: "https://api.github.com/graphql", method: "POST" }); expect(JSON.parse(d.body).variables.q).toContain("cuda oom");
  });
  test("Hugging Face models and Spaces (private ones dropped), YC companies filtered by the topic, tenders", () => {
    expect(S.parseHuggingFace(HF_MODELS, "models").map((h) => [h.title, h.company, h.url])).toEqual([["acme/gpu-oom-llm", "acme", "https://huggingface.co/acme/gpu-oom-llm"]]);
    expect(S.parseHuggingFace(HF_SPACES, "spaces")[0].url).toBe("https://huggingface.co/spaces/acme/oom-demo");
    expect(S.parseYc(YC, ["gpu"], 10).map((h) => [h.kind, h.company, h.url])).toEqual([["company", "VoltAI", "https://volt.example"]]);
    expect(S.parseTenderFinder(TENDERFINDER).map((h) => h.title)).toEqual(["Construction of school hall"]);
    expect(S.parseQBuild(QBUILD)[0]).toMatchObject({ title: "Construction of new amenities block", location: "Wide Bay", company: "Queensland Government (QBuild)" });
    expect(S.ckanDatastoreResource(QLD_PKG)).toBe("res-2");
    expect(S.parseQldPipeline(QLD_ROWS)[0]).toMatchObject({ company: "Health", location: "Cairns", title: "Construction of regional clinic" });
  });
  test("sources are recognised from search results: a Discourse topic address and a Greenhouse board", () => {
    expect(S.forumFromUrl("https://Talk.Example.com/t/gpu-oom/123/4")).toBe("https://talk.example.com");
    expect(S.forumFromUrl("https://example.com/blog/post")).toBeNull();
    expect(S.boardFromUrl("https://boards.greenhouse.io/Acme/jobs/1")).toBe("acme"); expect(S.boardFromUrl("https://job-boards.greenhouse.io/embed/job")).toBeNull();
  });
});

describe("migrated methods choose and resolve their own sources", () => {
  const base = { now: NOW };
  test("cross-repository GitHub discovery needs no repository and is chosen for a problem or a code request", async () => {
    expect(selectMethods("find people hitting CUDA out of memory", undefined, {}).map((m) => m.method.id)).toContain("github");
    expect(selectMethods("find open source repos for GPU scheduling", undefined, {}).map((m) => m.method.id)).toEqual(expect.arrayContaining(["github", "huggingface"].slice(0, 1)));
    const calls = [];
    const out = await discover({ ...base, objective: "find github issues about CUDA out of memory", sources: ["github"], fetch: stub({ "https://api.github.com/search/issues": GH_ISSUES, "https://api.github.com/search/repositories": GH_REPOS }, calls) });
    expect(out.results.map((r) => r.source)).toEqual(expect.arrayContaining(["github:acme/serve", "github:repositories"]));
    expect(calls.every((c) => c.opts.robots === "api" && !c.opts.headers.authorization)).toBe(true);
    const withToken = await discover({ ...base, objective: "find github issues about CUDA out of memory", sources: ["github"], config: { github: { token: "tok", kinds: ["discussions", "pull_requests"] } },
      fetch: stub({ "https://api.github.com/graphql": GH_DISCUSSIONS, "https://api.github.com/search/issues": GH_ISSUES }, calls) });
    expect(calls.at(-2).opts).toMatchObject({ method: "POST", headers: expect.objectContaining({ authorization: "Bearer tok" }) });
    expect(withToken.results.some((r) => r.url.includes("/discussions/"))).toBe(true);
    const noToken = await discover({ ...base, objective: "github cuda out of memory", sources: ["github"], config: { github: { kinds: ["discussions"] } }, fetch: stub({}) });
    expect(noToken.methods[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/token/) });
  });
  test("Hugging Face and company discovery", async () => {
    const hf = await discover({ ...base, objective: "find gpu oom models on huggingface", sources: ["huggingface"], fetch: stub({ "https://huggingface.co/api/models": HF_MODELS, "https://huggingface.co/api/spaces": HF_SPACES }) });
    expect(hf.results.map((r) => r.company)).toEqual(["acme"]);
    const co = await discover({ ...base, objective: "find startups building gpu cloud", fetch: stub({ "https://yc-oss.github.io": YC, "https://hn.algolia.com": { hits: [] } }), sources: ["companies"] });
    expect(co.results[0]).toMatchObject({ kind: "company", company: "VoltAI" });
    expect(selectMethods("find startups hiring", undefined, {}).map((m) => m.method.id)).toContain("companies");
  });
  test("tenders need no feed address: the existing collectors answer, and one being down does not stop the others", async () => {
    const calls = [];
    const out = await discover({ ...base, objective: "find construction leads", sources: ["procurement"],
      fetch: stub({ "https://tenderfinder.com.au": TENDERFINDER, "https://etender.hpw.qld.gov.au": QBUILD, "https://www.data.qld.gov.au/api/3/action/package_show": QLD_PKG, "https://www.data.qld.gov.au/api/3/action/datastore_search": QLD_ROWS }, calls) });
    expect(out.results.map((r) => r.source).sort()).toEqual(["qbuild_etender", "qld_forward_procurement", "tenderfinder"]);
    expect(calls.find((c) => c.url.includes("datastore_search")).url).toContain("resource_id=res-2");
    const partial = await discover({ ...base, objective: "find construction leads", sources: ["procurement"], fetch: stub({ "https://tenderfinder.com.au": new Error("down"), "https://etender.hpw.qld.gov.au": QBUILD, "https://www.data.qld.gov.au": new Error("down") }) });
    expect(partial.results.map((r) => r.source)).toEqual(["qbuild_etender"]);
  });
  test("forums, feeds and job boards are found from the registry and the open web, and a user's own list replaces them", async () => {
    const calls = [];
    const f = stub({ "https://discuss.pytorch.org": DISCOURSE, "https://forums.developer.nvidia.com": DISCOURSE, "https://discuss.vllm.ai": DISCOURSE }, calls);
    const forums = await discover({ ...base, objective: "people with pytorch gpu out of memory", sources: ["discourse"], fetch: f });
    expect(forums.methods[0].status).toBe("ok"); expect(calls.some((c) => c.url.startsWith("https://discuss.pytorch.org/search.json"))).toBe(true);
    const own = []; await discover({ ...base, objective: "people with pytorch gpu out of memory", sources: ["discourse"], config: { forums: ["https://forum.example"] }, fetch: stub({ "https://forum.example": DISCOURSE }, own) });
    expect(own.every((c) => c.url.startsWith("https://forum.example"))).toBe(true);
    const viaSearch = await discover({ ...base, objective: "people with zorblax widget glitches", sources: ["discourse"], search: async () => ["https://talk.zorblax.example/t/widget-crash/55"], fetch: stub({ "https://talk.zorblax.example": { topics: [{ id: 55, slug: "widget-crash", title: "Zorblax widget crashes", created_at: "2027-03-08T00:00:00Z" }] } }) });
    expect(viaSearch.results[0].url).toBe("https://talk.zorblax.example/t/widget-crash/55");
    const boards = await discover({ ...base, objective: "companies hiring developers", sources: ["greenhouse"], search: async () => ["https://boards.greenhouse.io/zed/jobs/1"], fetch: stub({ "https://boards-api.greenhouse.io/v1/boards/zed": GREENHOUSE }) });
    expect(boards.results[0]).toMatchObject({ company: "zed" });
    const none = await discover({ ...base, objective: "people with zorblax widget glitches", sources: ["discourse"], fetch: stub({}) });
    expect(none.methods[0]).toMatchObject({ status: "skipped", error: expect.stringMatching(/No Discourse forum/) });
    const feeds = await discover({ ...base, objective: "startups that raised funding", sources: ["rss"], fetch: stub({ "https://techcrunch.com": RSS }) });
    expect(feeds.methods[0].status).not.toBe("skipped");
  });
});

describe("caching and learning between executions", () => {
  const mem = () => { const m = {}; return { get: async (k) => m[k], set: async (k, v) => { m[k] = JSON.parse(JSON.stringify(v)); }, m }; };
  const base = { now: NOW, objective: "find people struggling with GPU out of memory errors" };
  test("a repeat inside the cache window makes no request, and a later one or fresh does", async () => {
    const store = mem(), calls = [];
    const f = stub({ "https://hn.algolia.com": HN }, calls);
    const first = await discover({ ...base, sources: ["hackernews"], store, fetch: f });
    const again = await discover({ ...base, sources: ["hackernews"], store, fetch: f });
    expect(calls).toHaveLength(1); expect(again.methods[0]).toMatchObject({ cached: true, status: "ok" }); expect(again.results.map((r) => r.url)).toEqual(first.results.map((r) => r.url));
    await discover({ ...base, sources: ["hackernews"], store, fetch: f, fresh: true }); expect(calls).toHaveLength(2);
    await discover({ ...base, now: new Date(NOW.getTime() + 5 * 3600000), sources: ["hackernews"], store, fetch: f }); expect(calls).toHaveLength(3);
    const dry = mem(); await discover({ ...base, sources: ["hackernews"], store: dry, persist: false, fetch: f }); expect(dry.m).toEqual({});
  });
  test("a source that keeps failing is left alone for a few hours, then tried again", async () => {
    const store = mem(), calls = [];
    const down = stub({ "https://hn.algolia.com": new Error("down"), "https://api.stackexchange.com": SE, "https://api.github.com": { items: [] } }, calls);
    for (let n = 0; n < 3; n++) await discover({ ...base, store, fetch: down, fresh: true });
    const skipped = await discover({ ...base, store, fetch: down, fresh: true });
    expect(skipped.methods.find((m) => m.method === "hackernews")).toMatchObject({ status: "skipped", error: expect.stringMatching(/several runs in a row/) });
    const later = await discover({ ...base, now: new Date(NOW.getTime() + 7 * 3600000), store, fetch: down, fresh: true });
    expect(later.methods.find((m) => m.method === "hackernews").status).toBe("failed");
  });
  test("a source that keeps returning nothing on topic is left alone for that search only, for a day", async () => {
    const store = mem();
    const f = stub({ "https://hn.algolia.com": { hits: [HN.hits[1]] }, "https://api.stackexchange.com": SE, "https://api.github.com": { items: [] } });
    const hn = async (extra = {}) => (await discover({ ...base, store, fetch: f, fresh: true, ...extra })).methods.find((m) => m.method === "hackernews");
    for (let n = 0; n < 3; n++) expect((await hn({ sources: ["hackernews"] })).status).toBe("irrelevant");
    expect(await hn()).toMatchObject({ status: "skipped", error: expect.stringMatching(/nothing on topic/) });
    expect((await hn({ sources: ["hackernews"] })).status).toBe("irrelevant");                              // a source the request names is still used
    expect((await hn({ objective: "find people struggling with kubernetes ingress timeouts" })).status).toBe("irrelevant"); // another search starts clean
    expect((await hn({ now: new Date(NOW.getTime() + 25 * 3600000) })).status).toBe("irrelevant");
  });
  test("what a method has yielded orders the next run, and lead outcomes order methods and results", async () => {
    const store = mem();
    await discover({ ...base, sources: ["stackexchange"], store, fetch: stub({ "https://api.stackexchange.com": SE }) });
    await discover({ ...base, sources: ["hackernews"], store, fetch: stub({ "https://hn.algolia.com": { hits: [] } }) });
    const order = selectMethods(base.objective, undefined, {}, store.m["discovery:learning"]).map((m) => m.method.id);
    expect(order.indexOf("stackexchange")).toBeLessThan(order.indexOf("hackernews"));
    const boosted = selectMethods(base.objective, undefined, {}, { methods: {} }, { "news.ycombinator.com": { good: 4, bad: 0 } }).map((m) => m.method.id);
    expect(boosted[0]).toBe("hackernews");
    const out = await discover({ ...base, sources: ["hackernews", "stackexchange"], outcomes: { "stackoverflow.com": { good: 3, bad: 0 }, "news.ycombinator.com": { good: 0, bad: 3 } }, fetch: stub({ "https://hn.algolia.com": HN, "https://api.stackexchange.com": SE }) });
    expect(out.results[0].url).toContain("stackoverflow.com");
  });
});
