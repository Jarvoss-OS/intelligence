import fs from "node:fs";
import { createFetchGate, isUsableAnswer, playwrightRenderer, queryStems, relevantCount, simplifyQuery, webClient } from "../src/web";

// Search reliability: an answer is used only when it is about the question, a worse answer is retried once in simpler words, then handed to the free browser
// engines one at a time, and when nothing usable exists the search says so. No network, no browser: engines and pages are fixtures.
const ENDPOINT = "http://10.0.0.5:8080/search";
const ok = (title, url, content = "") => ({ title, url, content });
const GOOD = { // what a healthy engine returns for each question (scenarios 7 to 9)
  "Accounting Bookkeeping Brisbane": [ok("Brisbane accountants and bookkeepers", "https://brisbane-accounts.example/", "Tax and bookkeeping for small business in Brisbane"), ok("Bookkeeping Brisbane | Ledger Co", "https://ledger.example/", "Bookkeeping services"), ok("Accounting firms Brisbane", "https://acct.example/", "Accountants")],
  "recruitment agencies Sydney": [ok("Sydney recruitment agency", "https://syd-recruit.example/", "Recruitment across Sydney"), ok("Top recruitment agencies in Sydney", "https://top.example/", "Staffing")],
  "marketing agencies London": [ok("London marketing agency", "https://ldn-marketing.example/", "Marketing agencies in London"), ok("Marketing agencies London", "https://agency.example/", "Digital marketing")],
};
const JUNK = [ok("Docker no cache build", "https://stackoverflow.example/q/1", "How to force docker to rebuild"), ok("Temp mail", "https://temp-mail.example/", "Disposable email"), ok("A novel", "https://novel.example/", "Chapter 12")];

function setup({ searx, browser = {}, renderer = true, seen = [] } = {}) {
  const searxRequests = [], browserRequests = [];
  const fetchImpl = async (u) => {
    const url = String(u);
    if (url.startsWith(ENDPOINT)) {
      const q = new URL(url).searchParams.get("q"); searxRequests.push(q);
      const answer = typeof searx === "function" ? searx(q, searxRequests.length) : searx;
      if (answer instanceof Response) return answer;
      return Response.json(answer);
    }
    return new Response("User-agent: *\nAllow: /");
  };
  const r = { render: jest.fn(async (url) => { browserRequests.push(url); const host = new URL(url).hostname; const handler = Object.entries(browser).find(([h]) => host.includes(h))?.[1]; if (!handler) throw new Error("no fixture"); return typeof handler === "function" ? handler(url) : handler; }) };
  const web = webClient({ fetchImpl, searxngUrl: ENDPOINT, searxngPrivate: true, ...(renderer ? { renderer: r } : {}), gate: createFetchGate({ minIntervalMs: 0, cooldownMs: 600000 }), resolve: async () => ["93.184.216.34"] });
  return { web, searxRequests, browserRequests, renderer: r };
}
const ddg = (rows) => ({ status: 200, text: "", html: rows.map(([u, t]) => `<div class="result"><a class="result__a" href="${u}">${t}</a><a class="result__snippet">${t}</a></div>`).join("") });
const bing = (rows) => ({ status: 200, text: "", html: rows.map(([u, t]) => `<li class="b_algo"><h2><a href="${u}">${t}</a></h2><div class="b_caption"><p>${t}</p></div></li>`).join("") });
const GOOGLE_CONSENT = { status: 200, html: "<html><body>Before you continue to Google</body></html>", text: "Before you continue to Google. We use cookies" };

describe("what counts as an answer about the question", () => {
  test("the distinctive words of a question, with no industry or place built in", () => {
    expect(queryStems("Accounting & Bookkeeping Brisbane businesses")).toEqual(expect.arrayContaining(["account", "bookkeep", "brisb"]));
    expect(queryStems("Accounting & Bookkeeping Brisbane businesses")).not.toContain("busi");
    expect(queryStems("marketing agencies London")).toEqual(expect.arrayContaining(["market", "agenc", "lond"]));
    expect(queryStems("the and for")).toEqual(expect.arrayContaining(["the", "and", "for"]));        // nothing distinctive: it falls back to the words themselves instead of accepting everything
  });
  test.each([["accountants Brisbane", GOOD["Accounting Bookkeeping Brisbane"]], ["Sydney recruitment agencies", GOOD["recruitment agencies Sydney"]], ["London marketing agencies", GOOD["marketing agencies London"]]])("%s: real answers are usable", (q, rows) => {
    const hits = rows.map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
    expect(isUsableAnswer(hits, q)).toBe(true);
  });
  test("pages that mention none of the question's words are not an answer", () => {
    const hits = JUNK.map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
    for (const q of ["accountants Brisbane", "recruitment agency Sydney", "marketing agency London"]) { expect(relevantCount(hits, q)).toBe(0); expect(isUsableAnswer(hits, q)).toBe(false); }
  });
  test("a mostly off-topic set is refused, a mostly on-topic one with a stray result is kept", () => {
    const on = GOOD["marketing agencies London"].map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
    const stray = JUNK.slice(0, 1).map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
    expect(isUsableAnswer([...on, ...stray], "marketing agencies London")).toBe(true);
    expect(isUsableAnswer([...on.slice(0, 1), ...JUNK.map((r) => ({ title: r.title, url: r.url, snippet: r.content })), ...JUNK.map((r) => ({ title: r.title, url: r.url + "2", snippet: r.content }))], "marketing agencies London")).toBe(false);
  });
  test("simplifying drops quotes, operators, punctuation and filler, keeps location and intent, and is null when nothing changes", () => {
    expect(simplifyQuery('"Accounting & Bookkeeping" Brisbane businesses')).toBe("Accounting Bookkeeping Brisbane");
    expect(simplifyQuery("Recruitment & Labour Hire Sydney businesses site:example.com")).toBe("Recruitment Labour Hire Sydney");
    expect(simplifyQuery("marketing agencies London")).toBeNull();
  });
});

describe("the search chain", () => {
  test("1. SearXNG returns relevant results: no retry and no browser", async () => {
    const { web, searxRequests, renderer } = setup({ searx: { results: GOOD["marketing agencies London"] }, browser: {} });
    const r = await web.search("marketing agencies London");
    expect(r).toMatchObject({ provider: "searxng", count: 2, attempts: [{ provider: "searxng", query: "marketing agencies London", outcome: "succeeded", results: 2, relevant: 2 }] });
    expect(searxRequests).toHaveLength(1); expect(renderer.render).not.toHaveBeenCalled();
  });

  test("2. SearXNG returns irrelevant results: one simplified retry, and the retry is what is used", async () => {
    const { web, searxRequests, renderer } = setup({ searx: (q) => ({ results: q === "Accounting Bookkeeping Brisbane" ? GOOD[q] : JUNK }), browser: {} });
    const r = await web.search('"Accounting & Bookkeeping" Brisbane businesses');
    expect(searxRequests).toEqual(['"Accounting & Bookkeeping" Brisbane businesses', "Accounting Bookkeeping Brisbane"]);
    expect(r.provider).toBe("searxng"); expect(r.count).toBe(3);
    expect(r.attempts).toMatchObject([{ outcome: "irrelevant", reason: "0 of 3 results were about the query" }, { outcome: "succeeded", retry: "simplified", query: "Accounting Bookkeeping Brisbane" }]);
    expect(renderer.render).not.toHaveBeenCalled();
  });

  test("3. SearXNG stays unusable: the browser engines are tried, in order, and the first usable one answers", async () => {
    const { web, browserRequests, searxRequests } = setup({ searx: { results: JUNK }, browser: { "google.com": GOOGLE_CONSENT, "duckduckgo.com": ddg([["https://a.example/", "Sydney recruitment agency"], ["https://b.example/", "Recruitment in Sydney"]]) } });
    const r = await web.search("recruitment agencies Sydney");
    expect(r).toMatchObject({ provider: "duckduckgo", count: 2 });
    expect(r.attempts.map((a) => `${a.provider}:${a.outcome}`)).toEqual(["searxng:irrelevant", "google:bot_wall", "duckduckgo:succeeded"]);
    expect(browserRequests.map((u) => new URL(u).hostname)).toEqual(["www.google.com", "html.duckduckgo.com"]);
    expect(searxRequests).toHaveLength(1);                   // nothing to simplify, so no second SearXNG request
  });

  test("4. an engine that blocks is respected: it rests, the next engine answers, and a repeat does not ask the blocked engine again", async () => {
    const { web, browserRequests } = setup({ searx: () => new Response("", { status: 429 }), browser: { "google.com": GOOGLE_CONSENT, "duckduckgo.com": { status: 403, html: "", text: "" }, "bing.com": bing([["https://www.bing.com/ck/a?u=a1" + Buffer.from("https://x.example/").toString("base64url"), "Marketing agency London"]]) } });
    const r = await web.search("marketing agency London");
    expect(r.provider).toBe("bing"); expect(r.results[0].url).toBe("https://x.example/");
    expect(r.attempts.map((a) => `${a.provider}:${a.outcome}`)).toEqual(["searxng:transient", "google:bot_wall", "duckduckgo:bot_wall", "bing:succeeded"]);
    const before = browserRequests.length;
    const again = await web.search("marketing agency London");
    expect(again.attempts.filter((a) => a.requested === false).map((a) => a.provider)).toEqual(expect.arrayContaining(["searxng", "google", "duckduckgo"]));
    expect(browserRequests.slice(before).map((u) => new URL(u).hostname)).toEqual(["www.bing.com"]);
  });

  test("5. every engine failing is an explicit search failure that names each attempt, never an empty success", async () => {
    const { web } = setup({ searx: { results: JUNK }, browser: { "google.com": GOOGLE_CONSENT, "duckduckgo.com": { status: 403, html: "", text: "" }, "bing.com": { status: 200, html: "<html>nothing here</html>", text: "" } } });
    await expect(web.search("accountants Brisbane")).rejects.toMatchObject({
      message: expect.stringContaining("Search unavailable (searxng: irrelevant, google: bot_wall, duckduckgo: bot_wall, bing: unavailable)"),
      searchAttempts: [expect.objectContaining({ provider: "searxng", outcome: "irrelevant" }), expect.objectContaining({ provider: "google", outcome: "bot_wall" }), expect.objectContaining({ provider: "duckduckgo" }), expect.objectContaining({ provider: "bing", outcome: "unavailable" })],
      permanent: true });
  });

  test("5b. without a browser, off-topic answers are a failure and not a result", async () => {
    const { web } = setup({ searx: { results: JUNK }, renderer: false });
    await expect(web.search("accountants Brisbane")).rejects.toMatchObject({ message: expect.stringContaining("Search unavailable (searxng: irrelevant)") });
  });

  test("6. a healthy engine that finds nothing is an honest no-results answer, and no browser is started", async () => {
    const { web, renderer, searxRequests } = setup({ searx: { results: [] }, browser: {} });
    const r = await web.search('"obscure thing" Brisbane businesses');
    expect(r).toMatchObject({ provider: "searxng", count: 0, results: [], no_results: true });
    expect(r.attempts.map((a) => a.outcome)).toEqual(["no_results", "no_results"]);        // the question, then once more in simpler words
    expect(searxRequests).toHaveLength(2); expect(renderer.render).not.toHaveBeenCalled();
  });

  test("6b. SearXNG reporting its engines down with no results is a failure, not 'no results'", async () => {
    const { web } = setup({ searx: { results: [], unresponsive_engines: [["duckduckgo", "CAPTCHA"]] }, renderer: false });
    await expect(web.search("accountants Brisbane")).rejects.toMatchObject({ message: expect.stringContaining("searxng: unavailable") });
  });

  test("results are de-duplicated and keep their title, snippet and link as evidence", async () => {
    const { web } = setup({ searx: { results: [...GOOD["marketing agencies London"], { ...GOOD["marketing agencies London"][0], url: "https://ldn-marketing.example/?utm_source=x" }] } });
    const r = await web.search("marketing agencies London");
    expect(r.results.map((x) => x.url)).toEqual(["https://ldn-marketing.example/", "https://agency.example/"]);
    expect(r.results[0]).toEqual({ url: "https://ldn-marketing.example/", title: "London marketing agency", snippet: "Marketing agencies in London" });
  });

  test("the result limit still applies", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ok(`London marketing agency ${i}`, `https://m${i}.example/`, "marketing London"));
    const { web } = setup({ searx: { results: rows } });
    expect((await web.search("marketing agencies London", 5)).count).toBe(5);
  });
});

describe("the browser: one at a time, memory-guarded, time-limited", () => {
  afterEach(() => { jest.restoreAllMocks(); jest.resetModules(); jest.dontMock("../src/optional"); });

  test("12. concurrent search renders run strictly one after another", async () => {
    let active = 0, peak = 0, launches = 0;
    jest.resetModules();
    jest.doMock("../src/optional", () => ({ optionalRequire: () => ({ chromium: { launch: async () => { launches++; return {
      newPage: async () => ({ route: async () => {}, goto: async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 25)); active--; return { status: () => 200 }; }, content: async () => "<html></html>", innerText: async () => "" }),
      close: async () => {} }; } } }) }));
    const { playwrightRenderer: fresh } = require("../src/web");
    const renderer = fresh({ env: {} });
    await Promise.all([1, 2, 3, 4].map((n) => renderer.render(`https://html.duckduckgo.com/html/?q=${n}`, { search: true })));
    expect(launches).toBe(4); expect(peak).toBe(1);
  });

  test("a browser is not started when the server is short of memory", async () => {
    jest.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => (String(file) === "/proc/meminfo" ? "MemTotal: 8000000 kB\nMemAvailable:  102400 kB\n" : jest.requireActual("node:fs").readFileSync(file, ...rest)));
    await expect(playwrightRenderer({ env: {} }).render("https://html.duckduckgo.com/html/?q=x", { search: true })).rejects.toMatchObject({ kind: "unavailable", message: expect.stringMatching(/Not enough free memory.*100 MB available, 500 MB needed/) });
  });

  test("a browser that overruns its time limit is closed", async () => {
    let closed = 0;
    jest.resetModules();
    jest.doMock("../src/optional", () => ({ optionalRequire: () => ({ chromium: { launch: async () => { let release; const hung = new Promise((r) => { release = r; }); return {
      newPage: async () => ({ route: async () => {}, goto: async () => { await hung; return { status: () => 200 }; }, content: async () => "", innerText: async () => "" }),
      close: async () => { closed++; release(); } }; } } }) }));
    const { playwrightRenderer: fresh } = require("../src/web");
    await fresh({ env: { JARVOSS_BROWSER_SEARCH_TIMEOUT_MS: "50" } }).render("https://html.duckduckgo.com/html/?q=x", { search: true }).catch(() => undefined);
    expect(closed).toBeGreaterThanOrEqual(1);
  });
});
