// Web connection: static fetch (native fetch + Cheerio), optional JavaScript rendering (Playwright, in the worker only), extraction, hashing and change detection.
// Ported from an earlier internal research crawler (crawl_extract.py, browser_fetch.py): URL normalisation, content fingerprints, shell-page detection and the
// rule that a bot wall, captcha or login page is reported and never solved or worked around. The original is not a runtime dependency.
import { providerFetch } from "./transport";
import { sha256 } from "./hash";
import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import * as cheerio from "cheerio";
import { egressProxy } from "./egress";
import { publicFetch } from "./publicFetch";
import { extractContent, type Extracted } from "./extract";
import robotsParser from "robots-parser";
import { optionalRequire } from "./optional";

export const MAX_TEXT_CHARS = 60_000, MAX_LINKS = 200, SHELL_TEXT_CHARS = 200, MAX_BODY_BYTES = 3_000_000;
export const USER_AGENT = "JarvossBot/1.0 (+https://jarvoss.example/bot; public pages only)";
const TRACKING = /^(utm_|fbclid$|gclid$|msclkid$|mc_eid$|mc_cid$|_ga$|igshid$)/i;
const SKIP_SCHEMES = /^(mailto:|tel:|javascript:|data:|ftp:|file:)/i;
const BINARY_EXT = /\.(?:jpe?g|png|gif|svg|webp|ico|css|js|zip|gz|mp[34]|mov|avi|woff2?|ttf|eot|exe|dmg|pdf)$/i;
const SHELL_ROOTS = ["__next", "root", "app", "__nuxt", "ng-app"];
const CHALLENGE = /access denied|verify you are (?:a )?human|captcha|security checkpoint|unusual traffic|are you a robot|request blocked|just a moment|checking your browser|attention required|pardon our interruption/i;

export class WebError extends Error {
  kind: "invalid_url" | "blocked_host" | "robots" | "bot_wall" | "http" | "transient" | "too_large" | "unavailable";
  /** The site said no (or slow down). No other method is tried against it. */
  refused?: boolean;
  constructor(kind: WebError["kind"], message: string) { super(message); this.kind = kind; }
}

/** One canonical https form of a URL (host lower-cased, fragment and tracking parameters dropped, query sorted, trailing slash removed), or null. */
export function normaliseUrl(url: string, base?: string): string | null {
  const raw = String(url ?? "").trim();
  if (!raw || SKIP_SCHEMES.test(raw)) return null;
  let u: URL;
  try { u = new URL(raw, base); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const port = u.port && u.port !== "80" && u.port !== "443" ? `:${u.port}` : "";
  const q = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let path = u.pathname.replace(/\/{2,}/g, "/") || "/";
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return `https://${host}${port}${path}${q.length ? `?${new URLSearchParams(q)}` : ""}`;
}
export const hostOf = (url: string): string => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
/** Hash of the visible text with case and whitespace folded, so cosmetic re-serving is never a "change". */
export const contentHash = (text: string): string => sha256(String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim());
export const looksBlocked = (text: string): boolean => CHALLENGE.test(String(text ?? "").slice(0, 1500));

export type ParsedPage = { title: string; text: string; links: { url: string; text: string }[]; needs_render: boolean; truncated: boolean };
export function parseHtml(html: string, baseUrl = "", maxChars = MAX_TEXT_CHARS, maxLinks = MAX_LINKS): ParsedPage {
  const $ = cheerio.load(html || "");
  const links: ParsedPage["links"] = [], seen = new Set<string>();
  $("a[href]").each((_, a) => {
    if (links.length >= maxLinks) return;
    const target = normaliseUrl($(a).attr("href") ?? "", baseUrl || undefined);
    if (!target || seen.has(target)) return;
    try { if (BINARY_EXT.test(new URL(target).pathname)) return; } catch { return; }
    seen.add(target); links.push({ url: target, text: $(a).text().replace(/\s+/g, " ").trim().slice(0, 120) });
  });
  const scripts = $("script").length;
  const title = ($("title").first().text() || $('meta[property="og:title"]').attr("content") || "").trim().slice(0, 300);
  $("script, style, noscript, template, svg, iframe, title").remove();
  const text = $.root().text().replace(/\s+/g, " ").trim();
  const shellRoot = SHELL_ROOTS.some((id) => $(`#${id}`).length > 0);
  return { title, text: text.slice(0, maxChars), links, needs_render: text.length < SHELL_TEXT_CHARS && scripts >= 1 && (shellRoot || scripts >= 3), truncated: text.length > maxChars };
}
/** Text of the elements matching a CSS selector (or an attribute of them). */
export function extractSelected(html: string, selector: string, attribute?: string, baseUrl?: string): string[] {
  const $ = cheerio.load(html || "");
  const out: string[] = [];
  $(selector).slice(0, 200).each((_, el) => {
    const v = attribute ? $(el).attr(attribute) ?? "" : $(el).text().replace(/\s+/g, " ").trim();
    out.push(attribute && /^(href|src)$/i.test(attribute) && baseUrl ? normaliseUrl(v, baseUrl) ?? v : v);
  });
  return out.filter(Boolean);
}

/** Loopback, private, link-local and metadata addresses are never fetched (server-side request forgery guard). */
export function isPrivateAddress(ip: string): boolean {
  const family = net.isIP(ip);
  // BlockList reads every spelling of an address, including IPv4 written inside IPv6 (::ffff:7f00:1).
  return family ? PRIVATE.check(ip, family === 4 ? "ipv4" : "ipv6") : false;
}
const PRIVATE = new net.BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(address, bits, "ipv6");
export type Resolver = (host: string) => Promise<string[]>;
const defaultResolver: Resolver = async (host) => (await dns.lookup(host, { all: true })).map((r) => r.address);

const SEARCH_URL = "https://html.duckduckgo.com/html/";
const ROBOTS_AGENT = "JarvossBot";

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Search quality: a result set is only used when it is about what was asked. Engines that a datacenter address has been flagged on can still answer
// "successfully" with unrelated pages, so an answer is checked, retried once in simpler words, and only then handed to the next provider.
const FILLER = new Set(["the", "and", "for", "with", "near", "best", "top", "list", "directory", "find", "local", "businesses", "business", "companies", "company", "firms", "firm", "inc", "ltd", "pty", "llc", "from", "that", "this", "are", "what", "who", "how"]);
const stem = (word: string) => word.slice(0, Math.max(4, word.length - 3));
/** The distinctive words of a query, shortened so "accounting" also matches "accountants". Nothing here knows an industry or a place. */
export function queryStems(query: string): string[] {
  const words = String(query ?? "").toLowerCase().replace(/\b(?:site|inurl|intitle|filetype):\S+/g, " ").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const meaningful = words.filter((w) => w.length >= 3 && !FILLER.has(w) && w !== "or");
  return [...new Set((meaningful.length ? meaningful : words.filter((w) => w.length >= 2)).map(stem))];
}
/** How many results mention at least one of the query's distinctive words in their title, snippet or address. Off-topic answers from a flagged address mention none. */
export function relevantCount(hits: { url?: string; title?: string; snippet?: string }[], query: string): number {
  const stems = queryStems(query);
  if (!stems.length) return hits.length;
  return hits.filter((h) => { const text = `${h.title ?? ""} ${h.snippet ?? ""} ${h.url ?? ""}`.toLowerCase(); return stems.some((t) => text.includes(t)); }).length;
}
/** A result set is usable when at least a third of it, and at least one result, is about the query. */
export const isUsableAnswer = (hits: { url?: string; title?: string; snippet?: string }[], query: string) => { const n = relevantCount(hits, query); return n >= 1 && n / hits.length >= 0.3; };
/** The same question without quotes, operators, punctuation and filler words that free engines answer poorly. Null when it would not change anything. */
export function simplifyQuery(query: string): string | null {
  const original = String(query ?? "").replace(/\s+/g, " ").trim();
  const words = original.replace(/["'\u201c\u201d]/g, " ").replace(/\b(?:site|inurl|intitle|filetype):\S+/gi, " ").split(/[^\p{L}\p{N}]+/u).filter((w) => w && !/^(?:or|and)$/i.test(w) && !FILLER.has(w.toLowerCase()));
  const simple = words.join(" ").trim();
  return simple && simple.toLowerCase() !== original.toLowerCase() ? simple : null;
}

/** Memory available to start a browser (Linux MemAvailable; unlimited where the system does not report it). A browser is not started below JARVOSS_BROWSER_MIN_FREE_MB (default 500). */
export function availableMemoryMb(): number {
  try { const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync("/proc/meminfo", "utf8")); if (m) return Math.floor(Number(m[1]) / 1024); } catch { /* not Linux */ }
  return Number.POSITIVE_INFINITY;                      // no /proc/meminfo (not the Linux server): no guard
}
let searchBrowserTail: Promise<unknown> = Promise.resolve();
/** Search browsers run strictly one after another, whatever the page-render concurrency is. */
const oneSearchBrowserAtATime = <T,>(fn: () => Promise<T>): Promise<T> => { const run = searchBrowserTail.then(fn, fn); searchBrowserTail = run.catch(() => undefined); return run; };

export type Renderer = { render(url: string, opts: { screenshot?: boolean; search?: boolean; allow?: (url: string) => Promise<unknown> }): Promise<{ html: string; text: string; status: number; screenshot?: Buffer }> };
/** Playwright renderer for the worker container. One polite page load; a challenge page is reported as a bot wall, never solved. No stealth flags. */
export function playwrightRenderer({ env = process.env, blockPrivate = true, resolve = defaultResolver, isBlocked = isPrivateAddress }: { env?: any; blockPrivate?: boolean; resolve?: Resolver; isBlocked?: (ip: string) => boolean } = {}): Renderer {
  const renderer: Renderer = {
    async render(url, opts = {}) {
      const { screenshot, search } = opts;
      if (search) return oneSearchBrowserAtATime(() => renderOnce(url, opts));
      return renderOnce(url, opts);
    },
  };
  async function renderOnce(url: string, { screenshot, search, allow }: { screenshot?: boolean; search?: boolean; allow?: (url: string) => Promise<unknown> }) {
      const pw: any = optionalRequire("playwright");
      if (!pw) throw new WebError("unavailable", "JavaScript rendering is not available on this server (Playwright is not installed)");
      if (search) {
        const need = Number(env.JARVOSS_BROWSER_MIN_FREE_MB) || 500, free = availableMemoryMb();
        if (free < need) throw new WebError("unavailable", `Not enough free memory to start a search browser (${free} MB available, ${need} MB needed)`);
      }
      // A rendered page runs script that can ask for any address, so all of its traffic goes through a proxy that checks where each name really resolves.
      const egress = blockPrivate ? await egressProxy({ resolve, blocked: isBlocked }) : null;
      const browser = await pw.chromium.launch({ headless: true, ...(env.JARVOSS_CHROMIUM_PATH ? { executablePath: env.JARVOSS_CHROMIUM_PATH } : {}),
        ...(egress ? { proxy: { server: egress.url, bypass: "<-loopback>" } } : {}),
        // One list: a second `args` key would silently replace the network restriction.
        args: [...(egress ? ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : []), ...(search ? ["--disable-dev-shm-usage", "--disable-gpu", "--js-flags=--max-old-space-size=256"] : [])] })
        .catch(async (error: unknown) => { await egress?.close(); throw error; });
      const limit = search ? setTimeout(() => { browser.close().catch(() => undefined); }, Number(env.JARVOSS_BROWSER_SEARCH_TIMEOUT_MS) || 40000) : null;   // a browser that overruns is closed, never left running
      try {
        const page = await browser.newPage({ userAgent: USER_AGENT, locale: "en-AU", ...(search ? { javaScriptEnabled: false, serviceWorkers: "block" } : {}) });
        if (search) {
          // A search page needs only its own HTML. Refuse redirects and all other requests.
          await page.route("**/*", async (route: any) => {
            if (route.request().url() !== url || !route.request().isNavigationRequest()) return route.abort();
            try {
              const response = await route.fetch({ maxRedirects: 0, timeout: 15000 });
              if (response.status() >= 300 && response.status() < 400) return route.abort();
              await route.fulfill({ response });
            } catch {
              await route.abort();
            }
          });
        }
        // Redirects of the page itself are not followed by the browser: each new address is checked (allow-list, robots.txt) before it is requested.
        let redirect: string | null = null, redirectStatus = 0, refused: WebError | null = null, resp: any = null, target = url;
        if (!search) await page.route("**/*", async (route: any) => {
          try {
            const request = route.request(), u = new URL(request.url()), h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
            const literal = blockPrivate && isBlocked === isPrivateAddress && (h === "localhost" || /\.(localhost|internal|local)$/.test(h) || isPrivateAddress(h));
            if (!/^https?:$/.test(u.protocol) || literal) return await route.abort();
            if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return await route.continue();
            if (allow) await allow(u.href);
            const response = await route.fetch({ maxRedirects: 0, timeout: 15000 });
            const location = response.headers()["location"];
            if (response.status() >= 300 && response.status() < 400 && location) { redirect = new URL(location, u).href; redirectStatus = response.status(); return await route.abort("aborted"); }   // "aborted" leaves no error page to interrupt the next navigation
            await route.fulfill({ response });
          } catch (error) { if (error instanceof WebError) refused = error; await route.abort().catch(() => undefined); }
        });
        for (let hop = 0; ; hop++) {
          redirect = null;
          resp = await page.goto(target, { timeout: 30000, waitUntil: "domcontentloaded" }).catch((error: unknown) => {
            if (refused) throw refused;
            if (redirect) return null;
            if (search) throw new WebError("transient", "Chromium could not load the public search provider");
            throw error;
          });
          if (!redirect) break;
          if (hop >= 4) throw new WebError("http", "Too many redirects");
          target = redirect;
        }
        if (!search) await page.waitForTimeout(1500);
        if (refused) throw refused;
        const html = (await page.content()).slice(0, MAX_BODY_BYTES), text = await page.innerText("body");
        if (!search && looksBlocked(text)) throw new WebError("bot_wall", "The site showed a verification page; Jarvoss does not bypass these");
        return { html, text, status: resp?.status() ?? redirectStatus, ...(screenshot ? { screenshot: await page.screenshot({ type: "png", fullPage: false }) } : {}) };
      } finally { if (limit) clearTimeout(limit); await browser.close().catch(() => undefined); await egress?.close(); }
  }
  return renderer;
}

/** Politeness and budgets for fetching: a minimum gap between requests to the same site, a cooldown after a site pushes back (403, 429, 503 or a verification page), and a cap on how many
 *  browser renders run at once. Ordinary HTTP is always tried first; the browser is the fallback. Jarvoss backs off; it never tries to get past a site's protection. */
export function createFetchGate({ minIntervalMs = process.env.NODE_ENV === "test" ? 0 : 1000, cooldownMs = process.env.NODE_ENV === "test" ? 0 : 30 * 60000, maxRenders = Number(process.env.JARVOSS_BROWSER_CONCURRENCY) || 2, now = () => Date.now(), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { minIntervalMs?: number; cooldownMs?: number; maxRenders?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
  const hosts = new Map<string, { next: number; cooldownUntil: number }>(); let active = 0; const waiting: (() => void)[] = [];
  return {
    async enter(host: string) {
      const g = hosts.get(host) ?? { next: 0, cooldownUntil: 0 }, t = now();
      if (g.cooldownUntil > t) throw new WebError("transient", `Pausing requests to ${host} for a while because it pushed back. Jarvoss does not try to get around that`);
      const wait = Math.max(0, g.next - t); g.next = Math.max(t, g.next) + minIntervalMs; hosts.set(host, g);
      if (wait) await sleep(wait);
    },
    pushedBack(host: string, retryAfter?: string | null) {
      const g = hosts.get(host) ?? { next: 0, cooldownUntil: 0 };
      const t = now();
      const until = retryAfter && /^\d+$/.test(retryAfter) ? t + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? "");
      g.cooldownUntil = Math.max(g.cooldownUntil, t + cooldownMs, Number.isFinite(until) ? until : 0);
      hosts.set(host, g);
    },
    async render<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= maxRenders) await new Promise<void>((r) => waiting.push(r));
      active++;
      try { return await fn(); } finally { active--; waiting.shift()?.(); }
    },
    stats: () => ({ active_renders: active, queued_renders: waiting.length, cooling: [...hosts.entries()].filter(([, g]) => g.cooldownUntil > now()).map(([h]) => h) }),
  };
}
const defaultGate = createFetchGate();

export type Method = "http" | "lightpanda" | "chromium";
/** What one server process shares between all its clients: cached pages, reads in flight, which sites need a browser, and counts for each method.
 *  Only public pages fetched without credentials are held. Everything is in memory and starts empty after a restart. */
export function createScrapeState({ ttlMs = process.env.NODE_ENV === "test" ? 0 : 5 * 60000, maxEntries = 200, maxCachedChars = 30_000_000, now = () => Date.now() } = {}) {
  const cache = new Map<string, { at: number; value: any; size: number }>(), sites = new Map<string, { shells: number; chromium: number; reads: number }>();
  const methods: Record<string, { ok: number; failed: number; total_ms: number }> = {};
  let hits = 0, held = 0;
  const drop = (key: string) => { held -= cache.get(key)?.size ?? 0; cache.delete(key); };
  const state = {
    now, shared: 0, inflight: new Map<string, Promise<any>>(),
    get(key: string) { const e = cache.get(key); if (!e || now() - e.at >= ttlMs) return null; hits++; return e.value; },
    put(key: string, value: any) {
      if (ttlMs <= 0) return;
      const size = JSON.stringify(value).length;                          // pages can be megabytes each: the whole cache is bounded by size, not only by count
      drop(key);
      if (size > maxCachedChars) return;
      cache.set(key, { at: now(), value, size }); held += size;
      while (cache.size > maxEntries || held > maxCachedChars) drop(cache.keys().next().value!);
    },
    /** True once Chromium was what worked twice in a row for a site; every tenth time the cheaper browser is tried first again. */
    prefersChromium(host: string) { const s = sites.get(host); return Boolean(s && s.chromium >= 2 && ++s.reads % 10 !== 0); },
    learn(host: string, method: Method) {
      const s = sites.get(host) ?? { shells: 0, chromium: 0, reads: 0 };
      s.shells = method === "http" ? 0 : s.shells + 1;
      s.chromium = method === "chromium" ? s.chromium + 1 : 0;
      sites.delete(host); sites.set(host, s);
      if (sites.size > 1000) sites.delete(sites.keys().next().value!);
    },
    async timed<T>(method: Method, fn: () => Promise<T>): Promise<T> {
      const m = (methods[method] ??= { ok: 0, failed: 0, total_ms: 0 }), start = Date.now();
      try { const out = await fn(); m.ok++; return out; } catch (e) { m.failed++; throw e; } finally { m.total_ms += Date.now() - start; }
    },
    stats: () => ({ methods: structuredClone(methods), cache_hits: hits, shared_reads: state.shared, cached_pages: cache.size, browser_sites: [...sites].filter(([, s]) => s.shells >= 2).map(([h]) => h) }),
  };
  return state;
}
export type ScrapeState = ReturnType<typeof createScrapeState>;
const defaultState = createScrapeState();

export function webClient({ fetchImpl: injected, signal, resolve = defaultResolver, renderer, lightRenderer, searxngUrl, searxngPrivate = false, hosts, gate = defaultGate, state = defaultState }: { lightRenderer?: Renderer; state?: ScrapeState; fetchImpl?: any; resolve?: Resolver; renderer?: Renderer; searxngUrl?: string; searxngPrivate?: boolean; hosts?: string[]; gate?: ReturnType<typeof createFetchGate>; signal?: AbortSignal } = {}) {
  // An outside signal (the hosted tool timeout) cancels every request this client makes; each request still has its own timeout.
  // With the runtime's own fetch, the connection is pinned to an address that was checked. A test or a platform may supply its own transport instead.
  const own = injected && injected !== fetch ? injected : null;
  const baseFetch = own ?? publicFetch({ resolve, blocked: isPrivateAddress });
  /** Only for the operator's own private search endpoint, which the guard would refuse. */
  const operatorFetch = own ?? fetch;
  const fetchImpl = signal ? (url: string, init: any = {}) => baseFetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal }) : baseFetch;
  const robotsCache = new Map<string, Promise<any>>();
  const hostAllowed = (url: string) => !hosts?.length || hosts.some((h) => hostOf(url) === h.toLowerCase().replace(/^www\./, "") || hostOf(url).endsWith(`.${h.toLowerCase()}`));
  async function guard(url: string): Promise<string> {
    const u = normaliseUrl(url);
    if (!u) throw new WebError("invalid_url", "That is not a fetchable web address");
    if (!hostAllowed(u)) throw new WebError("blocked_host", `${hostOf(u)} is outside this workflow's allowed sites`);
    const host = new URL(u).hostname;
    const addrs = net.isIP(host) ? [host] : await resolve(host).catch(() => { throw new WebError("transient", `Could not resolve ${host}`); });
    if (!addrs.length || addrs.some(isPrivateAddress)) throw new WebError("blocked_host", "Private and internal addresses are never fetched");
    return u;
  }
  /** robots.txt for this address, by the standard rules (grouped agents, Allow, wildcards). A missing file (4xx) allows; a server or network failure does not. */
  async function disallowed(u: string) {
    const target = new URL(u);
    let pending = robotsCache.get(target.origin);
    if (!pending) {
      pending = loadRobots(target.origin);
      robotsCache.set(target.origin, pending);
      pending.catch(() => robotsCache.delete(target.origin));              // a failure is not remembered
    }
    const rules = await pending;
    return rules ? rules.isAllowed(target.href, ROBOTS_AGENT) === false : false;
  }
  async function loadRobots(origin: string) {
    const unreachable = () => new WebError("unavailable", "Could not check the site’s robots.txt");
    let at = `${origin}/robots.txt`;
    for (let hop = 0; hop < 5; hop++) {
      const r = await providerFetch(fetchImpl, at, { headers: { "user-agent": USER_AGENT }, redirect: "manual" }, 8000, (kind) => new WebError(kind, "Could not check the site’s robots.txt"));
      const location = r.status >= 300 && r.status < 400 ? r.headers?.get("location") : null;
      if (location) { at = new URL(location, at).toString(); await publicOnly(at); continue; }
      if (r.ok) return robotsParser(`${origin}/robots.txt`, String(await r.text()));
      if (r.status >= 500 || r.status === 429) throw unreachable();
      return null;
    }
    return null;
  }
  /** robots.txt may redirect to another host (a CDN): that hop is held to the public-address rule, not the workflow's site list. */
  async function publicOnly(url: string) {
    const host = new URL(url).hostname;
    const addrs = net.isIP(host) ? [host] : await resolve(host);
    if (!/^https?:/.test(url) || !addrs.length || addrs.some(isPrivateAddress)) throw new WebError("blocked_host", "Private and internal addresses are never fetched");
  }
  /** A browser shows a refusal as an ordinary page: the status is what says no. */
  function refuseStatus(status: number, host: string) {
    if (![401, 403, 429, 451, 503].includes(status)) return;
    if ([403, 429, 503].includes(status)) gate.pushedBack(host);
    const error = new WebError(status === 429 || status === 503 ? "transient" : "bot_wall", `The site answered ${status}`);
    error.refused = true;
    throw error;
  }
  /** Asked before every new page address a browser is sent to. */
  async function allow(next: string) {
    await guard(next);
    if (await disallowed(next)) throw new WebError("robots", "The site's robots.txt does not allow this page to be fetched");
  }
  /** Fetches one page. Redirects are followed manually (max 4) and each hop is re-checked, so a redirect cannot reach an internal address. */
  async function fetchPage(url: string, { maxChars = MAX_TEXT_CHARS, strictRobots = false }: { maxChars?: number; strictRobots?: boolean } = {}) {
    let u = await guard(url);
    // `u` is the normalised address (no trailing slash): good for checks and for the result, but a site that redirects "/downloads" to "/downloads/" would loop if it were what we request. Request the address as given, upgraded to https.
    const asked = (raw: string, canonical: string) => {
      const x = new URL(raw);
      return new URL(canonical).origin + x.pathname + x.search;
    };
    let target = asked(url, u);
    for (let hop = 0; hop < 5; hop++) {
      if (strictRobots) await checkRobots(new URL(target));
      else if (await disallowed(target)) throw new WebError("robots", "The site's robots.txt does not allow this page to be fetched");
      await gate.enter(new URL(u).hostname);
      const res = await providerFetch(fetchImpl, target, { headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" }, redirect: "manual" }, 15000, (k, m) => new WebError(k, m));
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { const next = new URL(res.headers.get("location"), target).toString(); u = await guard(next); target = asked(next, u); continue; }
      if (res.status === 403 || res.status === 429 || res.status === 503) { gate.pushedBack(new URL(u).hostname); throw new WebError(res.status === 403 ? "bot_wall" : "transient", `The site answered ${res.status}`); }
      if (!res.ok) throw new WebError("http", `The site answered ${res.status}`);
      const body = String(await res.text()).slice(0, MAX_BODY_BYTES);
      if (looksBlocked(body.replace(/<[^>]+>/g, " "))) { gate.pushedBack(new URL(u).hostname); throw new WebError("bot_wall", "The site showed a verification page; Jarvoss does not bypass these"); }
      const page = parseHtml(body, target, maxChars);
      return { url: u, status: res.status, html: body, ...page, hash: contentHash(page.text) };
    }
    throw new WebError("http", "Too many redirects");
  }
  /** Fetches a machine-readable document (a JSON API, an RSS or Atom feed). The site allow-list, private-address guard, per-host pacing and redirect re-checks are the same as for a page.
   *  `robots: "respect"` (the default) honours robots.txt. `"api"` skips it and is for a documented public API that is meant to be called by programs; the caller chooses it only for a fixed list of such hosts. */
  async function fetchData(url: string, { robots = "respect", headers = {}, maxBytes = MAX_BODY_BYTES, method = "GET", body }: { robots?: "respect" | "api"; headers?: Record<string, string>; maxBytes?: number; method?: "GET" | "POST"; body?: string } = {}) {
    let u = await guard(url);
    let target = new URL(u).origin + new URL(url).pathname + new URL(url).search;
    for (let hop = 0; hop < 5; hop++) {
      if (robots === "respect" && await disallowed(target)) throw new WebError("robots", "The site's robots.txt does not allow this address to be fetched");
      await gate.enter(new URL(u).hostname);
      const res = await providerFetch(fetchImpl, target, { headers: { "user-agent": USER_AGENT, accept: "application/json, application/atom+xml, application/rss+xml, text/xml;q=0.9, */*;q=0.1", ...headers }, redirect: "manual", method, ...(body !== undefined ? { body } : {}) }, 15000, (k, m) => new WebError(k, m));
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { const next = new URL(res.headers.get("location"), target).toString(); u = await guard(next); target = next; continue; }
      if (res.status === 403 || res.status === 429 || res.status === 503) { gate.pushedBack(new URL(u).hostname); throw new WebError(res.status === 403 ? "bot_wall" : "transient", `The site answered ${res.status}`); }
      if (!res.ok) throw new WebError("http", `The site answered ${res.status}`);
      return { url: u, status: res.status as number, body: String(await res.text()).slice(0, maxBytes) };
    }
    throw new WebError("http", "Too many redirects");
  }
  async function render(url: string, opts: { maxChars?: number; screenshot?: boolean } = {}) {
    const u = await guard(url);
    if (await disallowed(u)) throw new WebError("robots", "The site's robots.txt does not allow this page to be fetched");
    if (!renderer) throw new WebError("unavailable", "JavaScript rendering is not available on this server");
    await gate.enter(new URL(u).hostname);
    const r = await gate.render(() => renderer.render(u, { screenshot: opts.screenshot, allow }));
    refuseStatus(r.status, new URL(u).hostname);
    const page = parseHtml(r.html, u, opts.maxChars ?? MAX_TEXT_CHARS);
    const text = (r.text || page.text).replace(/\s+/g, " ").trim().slice(0, opts.maxChars ?? MAX_TEXT_CHARS);
    return { url: u, status: r.status, html: r.html, title: page.title, text, links: page.links, needs_render: false, truncated: false, hash: contentHash(text), screenshot: r.screenshot };
  }
  async function checkRobots(target: URL) {
    const url = target.href;
    const robotsUrl = `${target.origin}/robots.txt`;
    const robots = await providerFetch(fetchImpl, robotsUrl, { headers: { "user-agent": USER_AGENT }, redirect: "manual" },
      8000, (kind) => new WebError(kind, "Could not check the site’s robots.txt"));
    if (robots.ok) {
      const text = await robots.text();
      if (/^\s*<(?:!doctype|html)/i.test(text)) throw new WebError("unavailable", "The site returned HTML instead of robots.txt");
      if (robotsParser(robotsUrl, text).isAllowed(url, ROBOTS_AGENT) === false) {
        throw new WebError("robots", "The site’s robots.txt does not allow this page");
      }
    }
    if (!robots.ok && robots.status !== 404 && robots.status !== 410) {
      if ([401, 403, 429, 503].includes(robots.status)) gate.pushedBack(target.hostname, robots.headers?.get("retry-after"));
      throw new WebError("unavailable", "Could not check the site’s robots.txt");
    }
  }

  type Hit = { url: string; title: string; snippet: string };
  type Parsed = { hits: Hit[]; blocked?: string; empty?: boolean };
  const textOf = (result: { text: string }) => String(result.text ?? "");
  const decodeBing = (href: string, base: string): string => {
    try {
      const u = new URL(href, base);
      if (hostOf(u.href) === "bing.com" && u.pathname.startsWith("/ck/")) {
        const token = u.searchParams.get("u") ?? "";
        if (token.startsWith("a1")) return Buffer.from(token.slice(2).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      }
      return u.href;
    } catch { return ""; }
  };
  /** The keyless Chromium engines, in the order they are tried. Each reads one static results page; a verification, consent or rate-limit page is reported as blocked and the engine rests (the gate's cooldown). Nothing is solved or clicked through. */
  const BROWSER_ENGINES: { name: string; endpoint: string; params: (q: string) => Record<string, string>; parse: (result: { html: string; text: string; status: number }, url: string) => Parsed }[] = [
    { name: "google", endpoint: "https://www.google.com/search", params: () => ({ hl: "en-AU", gl: "au", num: "10" }), parse(result, url) {
      const $ = cheerio.load(result.html);
      if ([403, 429, 503].includes(result.status) || /\/sorry\/|unusual traffic|before you continue|consent\.google|are you a robot/i.test(`${url} ${textOf(result).slice(0, 400)}`) || $("form[action*='consent'], #captcha-form").length) return { hits: [], blocked: "Google showed a consent or verification page" };
      const hits = $("a:has(h3)").toArray().flatMap((a) => { const href = $(a).attr("href") ?? ""; let target = href; try { const u = new URL(href, url); if (u.pathname === "/url") target = u.searchParams.get("q") ?? ""; else target = u.href; } catch { return []; } return /^https?:/.test(target) && hostOf(target) !== "google.com" ? [{ url: target, title: $(a).find("h3").first().text(), snippet: $(a).closest("div.g, div[data-hveid]").find("div[style*='-webkit-line-clamp'], .VwiC3b").first().text() }] : []; });
      return { hits, empty: !hits.length && /did not match any documents|No results found/i.test(textOf(result)) };
    } },
    { name: "duckduckgo", endpoint: SEARCH_URL, params: () => ({ kl: "au-en" }), parse(result, url) {
      const $ = cheerio.load(result.html), links = $("a.result__a");
      if ([202, 403, 429, 503].includes(result.status) || $(".anomaly-modal, #challenge-form").length || (!links.length && looksBlocked(result.text))) return { hits: [], blocked: "DuckDuckGo limited or challenged automated search" };
      if (result.status !== 200) throw new WebError("http", `DuckDuckGo search returned HTTP ${result.status}`);
      if (!links.length && !$(".no-results, .result--no-result").length) throw new WebError("unavailable", "DuckDuckGo returned an unrecognised search page");
      const hits = links.toArray().flatMap((link) => { try { const d = new URL($(link).attr("href") ?? "", url); return [{ url: hostOf(d.href) === "duckduckgo.com" && d.pathname === "/l/" ? d.searchParams.get("uddg") ?? "" : d.href, title: $(link).text(), snippet: $(link).closest(".result").find(".result__snippet").first().text() }]; } catch { return []; } });
      return { hits, empty: !hits.length };
    } },
    { name: "bing", endpoint: "https://www.bing.com/search", params: () => ({ setlang: "en-AU", cc: "AU" }), parse(result, url) {
      const $ = cheerio.load(result.html);
      if ([403, 429, 503].includes(result.status) || /unusual traffic|verify you are|captcha|are you a robot/i.test(textOf(result).slice(0, 600))) return { hits: [], blocked: "Bing showed a verification page" };
      const hits = $("li.b_algo").toArray().flatMap((li) => { const a = $(li).find("h2 a").first(); const target = decodeBing(a.attr("href") ?? "", url); return target ? [{ url: target, title: a.text(), snippet: $(li).find(".b_caption p, .b_algoSlug, p").first().text() }] : []; });
      return { hits, empty: !hits.length && /there are no results for/i.test(textOf(result)) };
    } },
  ];
  async function browserSearch(engine: (typeof BROWSER_ENGINES)[number], target: URL, requested: () => void): Promise<{ hits: Hit[]; empty: boolean }> {
    requested();
    const result = await gate.render(() => renderer!.render(target.href, { search: true }));
    const parsed = engine.parse(result, target.href);
    if (parsed.blocked) { gate.pushedBack(target.hostname); throw new WebError("bot_wall", `${parsed.blocked}. Jarvoss does not get past this.`); }
    if (result.status !== 200 && !parsed.hits.length) throw new WebError("http", `${engine.name} search returned HTTP ${result.status}`);
    if (!parsed.hits.length && !parsed.empty) throw new WebError("unavailable", `${engine.name} returned a page Jarvoss could not read as search results`);
    return { hits: parsed.hits, empty: Boolean(parsed.empty) };
  }

  async function searxngSearch(target: URL, requested: () => void): Promise<Hit[]> {
    const transport = searxngPrivate ? (url: string, init: any = {}) => operatorFetch(url, signal ? { ...init, signal: AbortSignal.any([init.signal, signal].filter(Boolean)) } : init) : fetchImpl;
    requested();
    const res = await providerFetch(transport, target.href, { redirect: "manual", headers: { accept: "application/json", "user-agent": USER_AGENT } },
      10000, (kind) => new WebError(kind, "Could not reach SearXNG"));
    if ([401, 403, 429, 503].includes(res.status)) {
      gate.pushedBack(target.hostname, res.headers.get("retry-after"));
      throw new WebError(res.status === 429 ? "transient" : "http", `SearXNG returned HTTP ${res.status}`);
    }
    if (!res.ok) throw new WebError("http", `SearXNG returned HTTP ${res.status}`);
    const body = await res.json().catch(() => null);
    if (!Array.isArray(body?.results) || (!body.results.length && body.unresponsive_engines?.length)) {
      throw new WebError("unavailable", "SearXNG returned no usable response");
    }
    return body.results.slice(0, 200).map((row: any) => ({ url: row?.url, title: row?.title, snippet: row?.content }));
  }

  /** Search with checked answers. Order: the operator's SearXNG, the same question once more in simpler words, then (only if a browser is configured) Chromium on Google, DuckDuckGo and Bing, one at a time.
   *  An answer is used only when it is about the query. A provider that is blocked, rate limited, down, not permitted by robots.txt or that answers off-topic is set aside, and each attempt records its query,
   *  outcome and reason. Only a provider that answered and found nothing counts as "no results"; when none could give a usable answer the search fails honestly. */
  async function search(query: string, max = 20) {
    const asked = String(query ?? "").trim();
    if (!asked) throw new WebError("invalid_url", "Enter a search query");
    const simple = simplifyQuery(asked);
    type Step = { provider: string; endpoint: string; query: string; retry: boolean; params: Record<string, string>; fetch: (target: URL, requested: () => void) => Promise<{ hits: Hit[]; empty: boolean }> };
    const steps: Step[] = [];
    if (searxngUrl) {
      const run = async (target: URL, requested: () => void) => ({ hits: await searxngSearch(target, requested), empty: true });
      steps.push({ provider: "searxng", endpoint: searxngUrl, query: asked, retry: false, params: { format: "json" }, fetch: run });
      if (simple) steps.push({ provider: "searxng", endpoint: searxngUrl, query: simple, retry: true, params: { format: "json" }, fetch: run });
    }
    if (renderer) for (const engine of BROWSER_ENGINES) {
      const q = simple ?? asked;                                  // keyless engines answer operator syntax poorly
      steps.push({ provider: engine.name, endpoint: engine.endpoint, query: q, retry: Boolean(simple), params: engine.params(q), fetch: (target, requested) => browserSearch(engine, target, requested) });
    }
    const attempts: { provider: string; query: string; retry?: "simplified"; requested: boolean; outcome: string; reason?: string; results?: number; relevant?: number; duration_ms: number }[] = [];
    const setAside = new Set<string>();
    let emptyAnswer: { provider: string; url: string } | null = null;
    for (const [index, step] of steps.entries()) {
      if (setAside.has(step.provider)) continue;
      const attempt: (typeof attempts)[number] = { provider: step.provider, query: step.query, ...(step.provider === "searxng" && step.retry ? { retry: "simplified" as const } : {}), requested: false, outcome: "unavailable", duration_ms: 0 };
      attempts.push(attempt);
      const start = Date.now();
      try {
        const target = new URL(step.endpoint);
        // The operator's OWN SearXNG (JARVOSS_SEARXNG_ALLOW_PRIVATE=1) may be plain HTTP on a private address, as a self-hosted one normally is. This applies only to the endpoint the operator configured: pages people ask Jarvoss to read are always held to the public-address rules, and result links that point at private addresses are dropped.
        const operatorEndpoint = step.provider === "searxng" && searxngPrivate;
        if ((target.protocol !== "https:" && !(operatorEndpoint && target.protocol === "http:")) || target.username || target.password || target.hash || target.search) {
          throw new WebError("invalid_url", operatorEndpoint ? "The search endpoint must be an http(s) URL without credentials or query parameters" : "The search endpoint must be an HTTPS URL without credentials or query parameters");
        }
        target.searchParams.set("q", step.query);
        for (const [key, val] of Object.entries(step.params)) target.searchParams.set(key, val);
        if (!operatorEndpoint) await guard(target.href);
        await gate.enter(target.hostname);
        if (!operatorEndpoint) await checkRobots(target);       // robots.txt governs crawling other people's sites, not the operator's own search API
        const { hits } = await step.fetch(target, () => { attempt.requested = true; });
        const seen = new Set<string>();
        const results: Hit[] = [];
        for (const hit of hits) {
          if (results.length >= max) break;
          try {
            const url = new URL(hit.url);
            const host = url.hostname;
            const source = normaliseUrl(url.href);
            const title = String(hit.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
            if (!source || source.length > 1000 || !title || url.username || url.password || url.origin === target.origin ||
              !host.includes(".") || /(?:^|\.)(?:localhost|local|internal)$/.test(host) || isPrivateAddress(host) || !hostAllowed(source) || seen.has(source)) continue;
            seen.add(source);
            results.push({ url: source, title, snippet: String(hit.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, 500) });
          } catch { continue; }
        }
        attempt.results = results.length;
        if (!results.length) {
          attempt.outcome = "no_results"; attempt.reason = "The search answered and found nothing";
          emptyAnswer ??= { provider: step.provider, url: target.href };
          // A healthy SearXNG that finds nothing for the question and for its simpler form has given the honest answer: no browser is started for it.
          if (step.provider === "searxng" && !steps.slice(index + 1).some((later) => later.provider === "searxng")) return { provider: step.provider, url: target.href, results, count: 0, attempts, no_results: true };
          continue;
        }
        attempt.relevant = relevantCount(results, step.query);
        if (!isUsableAnswer(results, step.query)) {
          attempt.outcome = "irrelevant"; attempt.reason = `${attempt.relevant} of ${results.length} results were about the query`;
          continue;
        }
        attempt.outcome = "succeeded";
        return { provider: step.provider, url: target.href, results, count: results.length, attempts };
      } catch (error) {
        attempt.outcome = error instanceof WebError ? error.kind : "unavailable";
        attempt.reason = String((error as Error)?.message ?? "").slice(0, 200);
        setAside.add(step.provider);
      } finally { attempt.duration_ms = Date.now() - start; }
    }
    if (emptyAnswer && !attempts.some((a) => a.outcome === "irrelevant")) return { provider: emptyAnswer.provider, url: emptyAnswer.url, results: [] as Hit[], count: 0, attempts, no_results: true };
    throw Object.assign(new WebError("unavailable", `Search unavailable (${attempts.map((a) => `${a.provider}: ${a.outcome}`).join(", ") || "no configured provider"})`), { searchAttempts: attempts, permanent: true });
  }
  type Read = Awaited<ReturnType<typeof fetchPage>> & Extracted & { method: Method; retrieved_at: string };
  const stamp = () => new Date(state.now()).toISOString();

  async function renderWith(tool: Renderer, method: Method, u: string): Promise<Read> {
    await allow(u);
    await gate.enter(new URL(u).hostname);
    const r = await state.timed(method, () => gate.render(() => tool.render(u, { allow })));
    refuseStatus(r.status, new URL(u).hostname);
    const page = parseHtml(r.html, u);
    const text = (r.text || page.text).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
    if (looksBlocked(text)) { gate.pushedBack(new URL(u).hostname); throw new WebError("bot_wall", "The site showed a verification page; Jarvoss does not bypass these"); }
    return { url: u, status: r.status, html: r.html, ...page, text, needs_render: false, hash: contentHash(text), method, retrieved_at: stamp(), ...extractContent(r.html, u) };
  }

  /** The browsers in order of cost. Lightpanda is skipped when the workflow limits sites, because it follows redirects without asking about each one. */
  const browsers = (): [Renderer, Method][] => [
    ...(lightRenderer && !hosts?.length ? [[lightRenderer, "lightpanda"] as [Renderer, Method]] : []),
    ...(renderer ? [[renderer, "chromium"] as [Renderer, Method]] : []),
  ];

  /** The first browser that gets more than plain HTTP did. A refusal (robots.txt, a verification page, a disallowed address) is final: no other method is tried against it. */
  async function browse(u: string, staticText: string): Promise<Read | null> {
    const host = new URL(u).hostname;
    const tools = browsers();
    // A site where Lightpanda keeps adding nothing goes to Chromium first. Every browser stays available as the fallback.
    if (tools.length > 1 && state.prefersChromium(host)) tools.reverse();
    for (const [tool, method] of tools) {
      try {
        const got = await renderWith(tool, method, u);
        if (got.text.length > staticText.length) { state.learn(host, method); return got; }
      } catch (e: any) { if (e instanceof WebError && (e.refused || ["robots", "bot_wall", "blocked_host", "invalid_url"].includes(e.kind))) throw e; }
    }
    return null;
  }

  /** Always HTTP first, whatever was learned about the site: its current answer, a refusal included, decides whether any browser starts. */
  async function acquire(url: string, mayRender: boolean, strictRobots: boolean): Promise<Read> {
    const http = () => state.timed("http", () => fetchPage(url, { strictRobots }));
    // One retry, only for a request that never got an answer. A site that answered "slow down" is left alone.
    const page = await http().catch((e) => { if (e?.kind === "transient" && /^Network error/.test(e.message)) return http(); throw e; });
    if (mayRender && page.needs_render) {
      const got = await browse(page.url, page.text);
      if (got) return got;
    } else state.learn(new URL(page.url).hostname, "http");
    return { ...page, method: "http", retrieved_at: stamp(), ...extractContent(page.html, page.url) };
  }

  /** The one entry point for reading a page: cache, then HTTP, then a browser only when the page is an empty shell without its scripts.
   *  Concurrent requests for the same page share one fetch. `fresh` skips the cache; `render: false` keeps to HTTP. */
  async function read(url: string, { maxChars = MAX_TEXT_CHARS, render: wantsRender = true, fresh = false, strictRobots = false }: { maxChars?: number; render?: boolean; fresh?: boolean; strictRobots?: boolean } = {}) {
    const u = await guard(url);
    const mayRender = wantsRender && browsers().length > 0;
    const key = JSON.stringify([u, mayRender, strictRobots]);
    const shape = (got: Read, cached: boolean) => ({ ...got, text: got.text.slice(0, maxChars), content: got.content.slice(0, maxChars), truncated: got.truncated || got.text.length > maxChars, cached });
    const hit = fresh ? null : state.get(key);
    if (hit && hostAllowed(hit.url)) return shape(hit, true);
    // A client with its own cancel signal never shares a flight: one caller's timeout must not fail another's read.
    const flight = JSON.stringify([key, hosts ?? []]);
    let pending: Promise<Read> | undefined = signal ? undefined : state.inflight.get(flight);
    if (pending) state.shared++;
    else {
      pending = acquire(url, mayRender, strictRobots).then((got) => { if (!got.needs_render) state.put(key, got); return got; });
      if (!signal) { state.inflight.set(flight, pending); pending.finally(() => state.inflight.delete(flight)).catch(() => undefined); }
    }
    return shape(await pending, false);
  }

  return { fetchPage, fetchData, render, read, search, guard };
}
export type WebClient = ReturnType<typeof webClient>;

/** Compares fresh text with the stored checkpoint. A change is "meaningful" only when the folded content differs by at least `minChangedChars` characters. */
export function detectChange(previous: { hash: string; text: string } | null, current: { hash: string; text: string }, minChangedChars = 20) {
  if (!previous) return { changed: false, first_check: true, hash: current.hash, previous_hash: null as string | null, summary: "First check: baseline stored" };
  if (previous.hash === current.hash) return { changed: false, first_check: false, hash: current.hash, previous_hash: previous.hash, summary: "No change" };
  const words = (t: string) => new Set(t.toLowerCase().split(/\s+/).filter(Boolean));
  const a = words(previous.text), b = words(current.text);
  const added = [...b].filter((w) => !a.has(w)), removed = [...a].filter((w) => !b.has(w));
  const delta = added.join(" ").length + removed.join(" ").length;
  const meaningful = delta >= minChangedChars;
  return { changed: meaningful, first_check: false, hash: current.hash, previous_hash: previous.hash,
    summary: meaningful ? `Added: ${added.slice(0, 25).join(" ").slice(0, 300) || "(none)"} | Removed: ${removed.slice(0, 25).join(" ").slice(0, 300) || "(none)"}` : "Only trivial differences" };
}
