import { createFetchGate, webClient } from "../src/web";

// Bounded scraping: HTTP first, polite pacing per site, cooldown after a site pushes back (never a bypass), and a cap on concurrent browser renders.
const html = (t) => `<html><head><title>${t}</title></head><body><p>${t} ${"text ".repeat(60)}</p></body></html>`;
const ok = (body) => ({ ok: true, status: 200, headers: new Map(), text: async () => body });
const clock = () => { let t = 1_000_000; const waits = []; return { now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; }, waits, tick: (ms) => { t += ms; } }; };
const resolve = async () => ["93.184.216.34"];

describe("polite, bounded fetching", () => {
  test("requests to the same site are spaced; different sites do not wait for each other", async () => {
    const k = clock(), gate = createFetchGate({ minIntervalMs: 1000, now: k.now, sleep: k.sleep });
    await gate.enter("a.example"); await gate.enter("a.example"); await gate.enter("a.example"); await gate.enter("b.example");
    expect(k.waits).toEqual([1000, 1000]);                                                                       // the second and third call to a.example waited; b.example did not
  });
  test("a site that pushes back is left alone for a while, then tried again; the page is never fetched around the block", async () => {
    const k = clock(), gate = createFetchGate({ minIntervalMs: 0, cooldownMs: 30 * 60000, now: k.now, sleep: k.sleep });
    let calls = 0;
    const web = webClient({ resolve, gate, fetchImpl: async (u) => { calls++; if (/robots\.txt/.test(u)) return { ok: false, status: 404, headers: new Map(), text: async () => "" }; return calls < 4 ? { ok: false, status: 429, headers: new Map(), text: async () => "" } : ok(html("Back")); } });
    await expect(web.fetchPage("https://busy.example/page")).rejects.toMatchObject({ message: expect.stringContaining("429") });
    const before = calls;
    await expect(web.fetchPage("https://busy.example/page")).rejects.toMatchObject({ message: expect.stringMatching(/Pausing requests to busy\.example.*does not try to get around/) });
    expect(calls).toBe(before);                                                                                  // no request was made while cooling
    expect(gate.stats().cooling).toEqual(["busy.example"]);
    expect((await web.fetchPage("https://other.example/page")).title).toBe("Back");                                // another site is unaffected by busy.example's cooldown
    k.tick(31 * 60000);
    expect(gate.stats().cooling).toEqual([]);                                                                    // the cooldown ended
    expect((await web.fetchPage("https://busy.example/page")).title).toBe("Back");                               // and busy.example is tried again
  });
  test("a verification page is respected: the host cools down and nothing tries to pass it", async () => {
    const k = clock(), gate = createFetchGate({ minIntervalMs: 0, cooldownMs: 30 * 60000, now: k.now, sleep: k.sleep });
    const web = webClient({ resolve, gate, fetchImpl: async (u) => (/robots\.txt/.test(u) ? { ok: false, status: 404, headers: new Map(), text: async () => "" } : ok("<html><body>Please verify you are human. Checking your browser before accessing</body></html>")) });
    await expect(web.fetchPage("https://wall.example/")).rejects.toMatchObject({ kind: "bot_wall" });
    expect(gate.stats().cooling).toEqual(["wall.example"]);
  });
  test("browser renders are capped: extra renders queue instead of running at once", async () => {
    const gate = createFetchGate({ minIntervalMs: 0, maxRenders: 2 });
    let live = 0, peak = 0; const release = [];
    const job = () => gate.render(async () => { live++; peak = Math.max(peak, live); await new Promise((r) => release.push(r)); live--; });
    const all = [job(), job(), job(), job(), job()];
    await new Promise((r) => setTimeout(r, 20));
    expect(peak).toBe(2); expect(gate.stats()).toMatchObject({ active_renders: 2, queued_renders: 3 });
    while (live || release.length) { release.splice(0).forEach((r) => r()); await new Promise((r) => setTimeout(r, 5)); if (!live && !release.length) break; }
    await Promise.all(all);
    expect(peak).toBe(2); expect(gate.stats().active_renders).toBe(0);
  });
});
