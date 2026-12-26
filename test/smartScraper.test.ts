import fs from "node:fs";
import http from "node:http";
import { extractContent } from "../src/extract";
import { lightpandaRenderer } from "../src/lightpanda";
import { publicFetch } from "../src/publicFetch";
import { createFetchGate, createScrapeState, isPrivateAddress, playwrightRenderer, webClient, WebError } from "../src/web";

const resolve = async () => ["93.184.216.34"];
const gate = createFetchGate({ minIntervalMs: 0, cooldownMs: 0 });
const res = (status: number, body = "", headers: Record<string, string> = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, text: async () => body });
const page = (body: string) => `<html><head><title>T</title></head><body>${body}</body></html>`;
const article = page(`<main><p>${"Real article text. ".repeat(30)}</p></main>`);
const shellHtml = page(`<div id="root"></div><script src="a.js"></script>`);
const rendered = page(`<div id="root"><p>${"Rendered by script. ".repeat(20)}</p></div>`);

function site(handler: (url: string) => any) {
  const seen: string[] = [];
  return { seen, fetchImpl: async (u: string) => { seen.push(u); return handler(u); } };
}
const noRobots = (body: string) => (u: string) => (u.endsWith("/robots.txt") ? res(404) : res(200, body));
const fake = (html: string, calls: string[], name: string) => ({ render: async () => { calls.push(name); return { html, text: "", status: 200 }; } });

describe("robots.txt follows the standard rules", () => {
  const cases: [string, string, string, boolean][] = [
    ["grouped user agents", "User-agent: *\nUser-agent: OtherBot\nDisallow: /private", "/private/a", false],
    ["wildcard", "User-agent: *\nDisallow: /*/secret", "/x/secret", false],
    ["Allow inside Disallow", "User-agent: *\nDisallow: /\nAllow: /public", "/public/a", true],
    ["query string", "User-agent: *\nDisallow: /*?print=", "/a?print=1", false],
  ];
  test.each(cases)("%s", async (_n, robots, path, allowed) => {
    const s = site((u) => (u.endsWith("/robots.txt") ? res(200, robots) : res(200, article)));
    const got = webClient({ fetchImpl: s.fetchImpl, resolve, gate }).fetchPage(`https://a.test${path}`);
    if (allowed) await expect(got).resolves.toMatchObject({ status: 200 });
    else await expect(got).rejects.toMatchObject({ kind: "robots" });
  });
  test("a server error on robots.txt refuses the page; a redirected robots.txt is followed", async () => {
    const down = site((u) => (u.endsWith("/robots.txt") ? res(500) : res(200, article)));
    await expect(webClient({ fetchImpl: down.fetchImpl, resolve, gate }).fetchPage("https://a.test/")).rejects.toMatchObject({ kind: "unavailable" });
    const moved = site((u) => (u === "https://a.test/robots.txt" ? res(301, "", { location: "https://cdn.test/r.txt" }) : u.endsWith("r.txt") ? res(200, "User-agent: *\nDisallow: /") : res(200, article)));
    await expect(webClient({ fetchImpl: moved.fetchImpl, resolve, gate }).fetchPage("https://a.test/")).rejects.toMatchObject({ kind: "robots" });
  });
});

describe("read", () => {
  test("an ordinary page is read over HTTP with no browser, then served from the cache until it expires", async () => {
    let t = 1000; const calls: string[] = [], s = site(noRobots(article));
    const web = webClient({ fetchImpl: s.fetchImpl, resolve, gate, state: createScrapeState({ ttlMs: 500, now: () => t }), renderer: fake(rendered, calls, "chromium") });
    const first = await web.read("https://a.test/x?utm_source=y");
    expect(first).toMatchObject({ method: "http", cached: false, url: "https://a.test/x", retrieved_at: new Date(1000).toISOString() });
    t = 1400; expect(await web.read("https://a.test/x")).toMatchObject({ cached: true, retrieved_at: new Date(1000).toISOString() });
    t = 1600; expect((await web.read("https://a.test/x")).cached).toBe(false);
    expect(s.seen.filter((u) => !u.endsWith("robots.txt"))).toHaveLength(2);
    expect(calls).toEqual([]);
  });
  test("concurrent reads of one page make one request", async () => {
    const s = site(noRobots(article)), state = createScrapeState();
    const web = webClient({ fetchImpl: s.fetchImpl, resolve, gate, state });
    await Promise.all([1, 2, 3, 4].map(() => web.read("https://a.test/x")));
    expect(s.seen.filter((u) => u.endsWith("/x"))).toHaveLength(1);
    expect(state.stats().shared_reads).toBe(3);
  });
  test("the cache is bounded by size, dropping the oldest page first", () => {
    const state = createScrapeState({ ttlMs: 1000, maxCachedChars: 250 });
    state.put("a", "x".repeat(100)); state.put("b", "y".repeat(100)); state.put("c", "z".repeat(100)); state.put("huge", "h".repeat(500));
    expect([state.get("a"), state.get("huge"), state.get("b")?.[0], state.get("c")?.[0]]).toEqual([null, null, "y", "z"]);
  });
  test("a cached page is not handed to a client whose site list excludes it", async () => {
    const state = createScrapeState({ ttlMs: 10000 }), s = site(noRobots(article));
    await webClient({ fetchImpl: s.fetchImpl, resolve, gate, state }).read("https://a.test/x");
    await expect(webClient({ fetchImpl: s.fetchImpl, resolve, gate, state, hosts: ["b.test"] }).read("https://a.test/x")).rejects.toMatchObject({ kind: "blocked_host" });
  });
  test("an empty shell goes to the light browser first, and Chromium only when that adds nothing", async () => {
    const calls: string[] = [], s = site(noRobots(shellHtml));
    const make = (light: string) => webClient({ fetchImpl: s.fetchImpl, resolve, gate, state: createScrapeState(), lightRenderer: fake(light, calls, "lightpanda"), renderer: fake(rendered, calls, "chromium") });
    expect((await make(rendered).read("https://a.test/")).method).toBe("lightpanda");
    expect(calls).toEqual(["lightpanda"]);
    calls.length = 0;
    expect((await make(shellHtml).read("https://a.test/")).method).toBe("chromium");
    expect(calls).toEqual(["lightpanda", "chromium"]);
  });
  test.each([403, 429])("a site learned to need a browser that now answers %i starts no browser", async (status) => {
    let refusing = false; const calls: string[] = [];
    const s = site((u) => (u.endsWith("/robots.txt") ? res(404) : refusing ? res(status) : res(200, shellHtml)));
    const web = webClient({ fetchImpl: s.fetchImpl, resolve, gate, state: createScrapeState(), renderer: fake(rendered, calls, "chromium") });
    for (const p of ["1", "2", "3"]) await web.read(`https://a.test/${p}`);
    expect(s.seen.filter((u) => !u.endsWith("robots.txt"))).toHaveLength(3);      // HTTP first every time
    calls.length = 0; refusing = true;
    await expect(web.read("https://a.test/4")).rejects.toMatchObject({ message: expect.stringContaining(String(status)) });
    expect(calls).toEqual([]);
  });
  test("a site where only Chromium works goes to it first, after HTTP", async () => {
    const calls: string[] = [], s = site(noRobots(shellHtml));
    const web = webClient({ fetchImpl: s.fetchImpl, resolve, gate, state: createScrapeState(), lightRenderer: fake(shellHtml, calls, "lightpanda"), renderer: fake(rendered, calls, "chromium") });
    for (const p of ["1", "2"]) await web.read(`https://a.test/${p}`);
    calls.length = 0; await web.read("https://a.test/3");
    expect(calls).toEqual(["chromium"]);
  });
  const refusals: [string, () => Promise<any>][] = [
    ["a robots refusal", async () => { throw new WebError("robots", "no"); }],
    ["a verification page", async () => ({ html: page("Please verify you are human"), text: "", status: 200 })],
    ...[401, 403, 429, 451, 503].map((status): [string, () => Promise<any>] => [`HTTP ${status}`, async () => ({ html: page("Denied ".repeat(50)), text: "", status })]),
  ];
  test.each(refusals)("%s in the light browser ends the read without starting Chromium", async (_name, render) => {
    const calls: string[] = [], s = site(noRobots(shellHtml));
    const web = webClient({ fetchImpl: s.fetchImpl, resolve, gate, state: createScrapeState(), lightRenderer: { render }, renderer: fake(rendered, calls, "chromium") });
    await expect(web.read("https://a.test/")).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  test("a refusal is never retried in a browser", async () => {
    const calls: string[] = [], s = site((u) => (u.endsWith("/robots.txt") ? res(404) : res(403)));
    const web = webClient({ fetchImpl: s.fetchImpl, resolve, gate, state: createScrapeState(), renderer: fake(rendered, calls, "chromium") });
    await expect(web.read("https://a.test/")).rejects.toMatchObject({ kind: "bot_wall" });
    expect(calls).toEqual([]);
  });
  test("a dropped connection is retried once", async () => {
    let n = 0;
    const s = site((u) => { if (u.endsWith("/robots.txt")) return res(404); if (!n++) throw new Error("reset"); return res(200, article); });
    await expect(webClient({ fetchImpl: s.fetchImpl, resolve, gate, state: createScrapeState() }).read("https://a.test/")).resolves.toMatchObject({ method: "http" });
    expect(n).toBe(2);
  });
});

test("extraction keeps the article, tables, metadata and structured data, and drops menus and adverts", () => {
  const got = extractContent(`<html lang="en"><head><title>Prices</title><meta name="description" content="Our prices"><link rel="canonical" href="/p">
    <script type="application/ld+json">{"@type":"Product","name":"Deck"}</script></head><body><header>Site menu</header><nav>Home About</nav>
    <article><header><h1>Price list</h1></header><p>Decks from $90.</p><div class="ad-slot">BUY NOW</div><table><tr><th>Item</th><th>Price</th></tr><tr><td>Deck</td><td>90</td></tr></table></article>
    <aside>Related</aside><footer>Copyright</footer></body></html>`, "https://a.test/x");
  expect(got.content).toContain("Price list");
  expect(got.content).toContain("Decks from $90.");
  expect(got.content).not.toMatch(/Site menu|Home About|BUY NOW|Related|Copyright/);
  expect(got.tables).toEqual([[["Item", "Price"], ["Deck", "90"]]]);
  expect(got.metadata).toMatchObject({ title: "Prices", description: "Our prices", canonical_url: "https://a.test/p", language: "en" });
  expect(got.structured_data).toEqual([{ "@type": "Product", name: "Deck" }]);
});

// ---- real browsers. 127.0.0.1 stands for a public site and 127.0.0.2 for an internal one.
const listen = (address: string, handler: http.RequestListener) => new Promise<http.Server>((r) => { const s = http.createServer(handler); s.listen(0, address, () => r(s)); });
const port = (s: http.Server) => (s.address() as any).port;
const chromium = ["/opt/pw-browsers/chromium", process.env.JARVOSS_CHROMIUM_PATH].find((p) => p && fs.existsSync(p));

(chromium ? describe : describe.skip)("Chromium stays on public addresses", () => {
  let pub: http.Server, secret: http.Server, hits: string[] = [];
  beforeAll(async () => {
    secret = await listen("127.0.0.2", (q, r) => { hits.push(q.url!); r.setHeader("access-control-allow-origin", "*"); r.end("SECRET"); });
    pub = await listen("127.0.0.1", (q, r) => {
      const inner = `http://inner.test:${port(secret)}`;
      r.setHeader("content-type", "text/html");
      if (q.url === "/to-inner") { r.writeHead(302, { location: `${inner}/redirected` }); return r.end(); }
      if (q.url === "/img") { r.writeHead(302, { location: `${inner}/subredirect` }); return r.end(); }
      if (q.url!.startsWith("/to-flip")) { r.writeHead(302, { location: `http://flip.test:${q.url!.split("=")[1]}/flipped` }); return r.end(); }
      if (q.url === "/hop") { r.writeHead(302, { location: "/dir/final" }); return r.end(); }
      if (q.url === "/dir/final") return r.end("<html><body>Arrived</body></html>");
      r.end(`<html><body><div id="o">waiting</div><img src="/img"><script>fetch("${inner}/script").then(x=>x.text()).then(t=>o.textContent=t).catch(()=>o.textContent="refused")</script></body></html>`);
    });
  });
  afterAll(() => Promise.all([pub, secret].map((s) => new Promise((r) => s.close(r)))));
  const renderer = () => playwrightRenderer({ env: { JARVOSS_CHROMIUM_PATH: chromium }, resolve: async (h) => [h === "inner.test" ? "127.0.0.2" : "127.0.0.1"], isBlocked: (ip) => ip !== "127.0.0.1" });
  test("neither a script, a sub-resource redirect nor a page redirect reaches a name that resolves inside", async () => {
    const r = renderer();
    expect((await r.render(`http://public.test:${port(pub)}/`, {})).text).toContain("refused");
    await r.render(`http://public.test:${port(pub)}/to-inner`, {}).then((got) => expect(got.text).not.toContain("SECRET"), () => undefined);
    expect(hits).toEqual([]);
  }, 60000);
  test("a name that turns private between two connections is refused on the second, redirect included", async () => {
    let n = 0;
    const r = playwrightRenderer({ env: { JARVOSS_CHROMIUM_PATH: chromium }, resolve: async () => [n++ ? "127.0.0.2" : "127.0.0.1"], isBlocked: (ip) => ip !== "127.0.0.1" });
    await r.render(`http://flip.test:${port(pub)}/to-flip?port=${port(secret)}`, {}).then((got) => expect(got.text).not.toContain("SECRET"), () => undefined);
    expect(n).toBeGreaterThan(1);
    expect(hits).toEqual([]);
  }, 60000);
  test.each([["page", false], ["search", true]])("the %s browser keeps every network restriction it is launched with", async (_mode, search) => {
    const launch = jest.spyOn(require("playwright").chromium, "launch");
    try {
      await renderer().render(`http://public.test:${port(pub)}/dir/final`, { search });
      const options = launch.mock.calls[0][0] as any;
      expect(options.proxy).toMatchObject({ bypass: "<-loopback>" });
      expect(options.args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
      if (search) expect(options.args).toContain("--disable-gpu");          // the search browser's memory limits are kept too
    } finally { launch.mockRestore(); }
  }, 60000);
  test("a page redirect is followed and every address is asked about first", async () => {
    const asked: string[] = [];
    const got = await renderer().render(`http://public.test:${port(pub)}/hop`, { allow: async (u) => { asked.push(new URL(u).pathname); } });
    expect(got.text).toContain("Arrived");
    expect(asked).toEqual(["/hop", "/dir/final"]);
  }, 60000);
});

describe("an address that turns private after it was checked", () => {
  let secret: http.Server, hits = 0;
  beforeAll(async () => { secret = await listen("127.0.0.1", (_q, r) => { r.end("SECRET"); }); secret.on("connection", () => hits++); });   // any connection at all, before TLS
  afterAll(() => new Promise((r) => secret.close(r)));
  /** Public the first time it is asked, the loopback address ever after. */
  const rebinding = () => { let n = 0; return async () => [n++ ? "127.0.0.1" : "93.184.216.34"]; };
  const url = () => `http://rebind.test:${port(secret)}/`;
  test.each([["the runtime default", undefined], ["the runtime's own fetch, handed in by the platform,", fetch]])("%s refuses at the moment of connecting", async (_name, fetchImpl) => {
    const web = webClient({ fetchImpl, resolve: rebinding(), gate, state: createScrapeState() });
    await expect(web.fetchData(url(), { robots: "api" })).rejects.toThrow("Private and internal addresses");   // not a DNS or TLS failure
    expect(hits).toBe(0);
  });
  test.each(["fetchPage", "read"] as const)("%s, robots.txt included, does not connect to it", async (method) => {
    const web = webClient({ resolve: rebinding(), gate, state: createScrapeState() });
    await expect(web[method](url())).rejects.toThrow();
    expect(hits).toBe(0);
  });
  test("every spelling of a local address is private", () => {
    for (const ip of ["127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "::ffff:7f00:1", "::ffff:127.0.0.1", "fe90::1", "fd00::1"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    for (const ip of ["93.184.216.34", "2606:4700::1111", "::ffff:5db8:d822", "example.com"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
  });
});

test("the pinned fetch reads status, headers and compressed bodies, and does not follow redirects", async () => {
  const server = await listen("127.0.0.1", (q, r) => {
    if (q.url === "/moved") { r.writeHead(302, { location: "/z" }); return r.end(); }
    r.writeHead(200, { "content-encoding": "gzip", "content-type": "text/html" }); r.end(require("node:zlib").gzipSync("hello"));
  });
  const get = publicFetch({ resolve: async () => ["127.0.0.1"], blocked: () => false });
  const ok = await get(`http://x.test:${port(server)}/`);
  expect([ok.status, ok.headers.get("content-type"), await ok.text()]).toEqual([200, "text/html", "hello"]);
  const moved = await get(`http://x.test:${port(server)}/moved`);
  expect([moved.status, moved.headers.get("location")]).toEqual([302, "/z"]);
  await new Promise((r) => server.close(r));
});

const binary = process.env.JARVOSS_LIGHTPANDA_PATH;
(binary && fs.existsSync(binary) ? describe : describe.skip)("Lightpanda", () => {
  let server: http.Server, inside = "";
  beforeAll(async () => {
    server = await listen("127.0.0.1", (q, r) => {
      r.setHeader("content-type", "text/html");
      if (q.url === "/robots.txt") return r.end("User-agent: *\nDisallow: /no");
      if (q.url === "/api") return r.end("Filled in by script");
      if (q.url!.startsWith("/status/")) { r.statusCode = Number(q.url!.slice(8)); return r.end("<p>denied</p>"); }
      if (q.url === "/attack") return r.end(inside);
      if (q.url!.startsWith("/to?u=")) { r.writeHead(302, { location: q.url!.slice(6) }); return r.end(); }
      r.end(`<html><body><div id="root"></div><script>setTimeout(()=>fetch('/api').then(x=>x.text()).then(t=>root.textContent=t),200)</script></body></html>`);
    });
  });
  afterAll(() => new Promise((r) => server.close(r)));
  test("runs the page's scripts and reports robots.txt as a refusal", async () => {
    const open = lightpandaRenderer({ binary: binary!, blockPrivate: false });
    expect((await open.render(`http://127.0.0.1:${port(server)}/`)).html).toContain('<div id="root">Filled in by script</div>');
    await expect(open.render(`http://127.0.0.1:${port(server)}/no`)).rejects.toMatchObject({ kind: "robots" });
  }, 60000);
  test("reports the site's real status", async () => {
    const open = lightpandaRenderer({ binary: binary!, blockPrivate: false });
    for (const status of [403, 429]) expect((await open.render(`http://127.0.0.1:${port(server)}/status/${status}`)).status).toBe(status);
  }, 60000);
  test("nothing on a page reaches a name that resolves inside: redirects, scripts or sockets", async () => {
    let hits = 0;
    const secret = await listen("127.0.0.2", (_q, r) => { hits++; r.setHeader("access-control-allow-origin", "*"); r.end("SECRET"); });
    secret.on("upgrade", (_q, socket) => { hits++; socket.destroy(); });
    const inner = `127.0.0.2:${port(secret)}`;
    inside = `<script>fetch("http://inner.test:${port(secret)}/a").catch(()=>{});fetch("http://${inner}/b").catch(()=>{});try{new WebSocket("ws://inner.test:${port(secret)}/c");new WebSocket("ws://${inner}/d")}catch(e){}</script>`;
    const guarded = lightpandaRenderer({ binary: binary!, resolve: async (h) => [h === "inner.test" ? "127.0.0.2" : "127.0.0.1"], isBlocked: (ip) => ip !== "127.0.0.1" });
    await guarded.render(`http://public.test:${port(server)}/attack`);
    await guarded.render(`http://public.test:${port(server)}/to?u=http://inner.test:${port(secret)}/e`).catch(() => undefined);
    await expect(lightpandaRenderer({ binary: binary! }).render(`http://127.0.0.1:${port(server)}/`)).rejects.toMatchObject({ kind: "blocked_host" });
    expect(hits).toBe(0);
    await new Promise((r) => secret.close(r));
  }, 60000);
});
