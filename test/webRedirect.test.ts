import { createFetchGate, webClient } from "../src/web";

// A site that canonicalises "/downloads" to "http://host/downloads/" (python.org does) must be fetched, not looped on: the page is requested as given, only the recorded address is normalised.
const html = "<html><head><title>Downloads</title></head><body><p>" + "Python release text ".repeat(30) + "</p></body></html>";
const res = (status, headers = {}, body = "") => ({ ok: status < 400, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => body });
const resolve = async () => ["93.184.216.34"];
const gate = createFetchGate({ minIntervalMs: 0 });

test("a trailing-slash redirect is followed to the page instead of looping", async () => {
  const seen = [];
  const fetchImpl = async (u) => {
    seen.push(u);
    if (/robots\.txt/.test(u)) return res(404);
    if (u === "https://www.example.org/downloads") return res(301, { location: "http://www.example.org/downloads/" });
    if (u === "https://www.example.org/downloads/") return res(200, {}, html);
    return res(500);
  };
  const page = await webClient({ fetchImpl, resolve, gate }).fetchPage("https://www.example.org/downloads");
  expect(page.status).toBe(200);
  expect(page.title).toBe("Downloads");
  expect(page.url).toBe("https://www.example.org/downloads");        // recorded address stays normalised
  expect(seen.filter((u) => !/robots/.test(u))).toEqual(["https://www.example.org/downloads", "https://www.example.org/downloads/"]);
});

test("a page given WITH its trailing slash is requested with it", async () => {
  const seen = [];
  const fetchImpl = async (u) => { seen.push(u); return /robots\.txt/.test(u) ? res(404) : res(200, {}, html); };
  await webClient({ fetchImpl, resolve, gate }).fetchPage("https://www.example.org/downloads/");
  expect(seen.filter((u) => !/robots/.test(u))).toEqual(["https://www.example.org/downloads/"]);
});

test("a real redirect loop still stops, with an explicit error", async () => {
  const fetchImpl = async (u) => (/robots\.txt/.test(u) ? res(404) : res(302, { location: "https://www.example.org/again" }));
  await expect(webClient({ fetchImpl, resolve, gate }).fetchPage("https://www.example.org/start")).rejects.toMatchObject({ message: "Too many redirects" });
});

test("relative links use the redirected directory and the canonical page URL stays stable", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/robots.txt")) return res(404);
    if (url.endsWith("/downloads")) return res(308, { location: "/downloads/" });
    return res(200, {}, html.replace("</body>", '<a href="release.html">Release</a></body>'));
  };
  const page = await webClient({ fetchImpl, resolve, gate }).fetchPage("https://www.example.org/downloads");
  expect(page.url).toBe("https://www.example.org/downloads");
  expect(page.links).toContainEqual({ url: "https://www.example.org/downloads/release.html", text: "Release" });
});

test("redirects respect the destination's robots rules for the trailing-slash path", async () => {
  const fetchImpl = jest.fn(async (url) => {
    if (url.endsWith("/robots.txt")) return res(200, {}, "User-agent: *\nDisallow: /downloads/");
    return res(308, { location: "/downloads/" });
  });
  await expect(webClient({ fetchImpl, resolve, gate }).fetchPage("https://www.example.org/downloads")).rejects.toMatchObject({ kind: "robots" });
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["https://www.example.org/robots.txt", "https://www.example.org/downloads"]);
});
