import { createFetchGate, webClient } from "../src/web";

// A self-hosted SearXNG is normally plain HTTP on a private address. That is allowed ONLY when the operator opts in for their own configured endpoint;
// it never loosens what people can make Jarvoss read, and private result links are still dropped.
const ENDPOINT = "http://10.0.0.5:8080/search";
const seen = [];
const fetchImpl = async (u) => {
  seen.push(String(u));
  if (/robots\.txt/.test(String(u))) return new Response("User-agent: *\nDisallow: /", { status: 200 });                 // would refuse everything if robots were consulted for the operator's own API
  if (String(u).startsWith(ENDPOINT)) return Response.json({ results: [
    { url: "https://builder-one.example/about/", title: "Builder One", content: "Residential builder, Brisbane" },
    { url: "http://192.168.1.20/admin", title: "Internal admin", content: "private host" },
    { url: "http://localhost:3000/x", title: "Localhost", content: "private host" },
    { url: "https://builder-two.example/", title: "Builder Two", content: "Cladding and Hebel" }] });
  return new Response("<title>Page</title><body>Brisbane builder page. " + "text ".repeat(40) + "</body>");
};
const client = (extra = {}) => webClient({ fetchImpl, searxngUrl: ENDPOINT, gate: createFetchGate({ minIntervalMs: 0 }), resolve: async (h) => (/^(10\.|192\.168\.)/.test(h) ? [h] : ["93.184.216.34"]), ...extra });
beforeEach(() => { seen.length = 0; });

test("by default a private http search endpoint is refused and nothing is requested", async () => {
  await expect(client().search("builders Brisbane")).rejects.toMatchObject({ message: expect.stringContaining("Search unavailable (searxng: invalid_url)") });
  expect(seen).toHaveLength(0);
});

test("with the operator opt-in the private http SearXNG answers; robots.txt is not applied to it and private result links are dropped", async () => {
  const r = await client({ searxngPrivate: true }).search("builders Brisbane");
  expect(r.provider).toBe("searxng");
  expect(r.results.map((x) => x.url)).toEqual(["https://builder-one.example/about", "https://builder-two.example/"]);
  expect(seen.some((u) => /10\.0\.0\.5.*robots\.txt/.test(u))).toBe(false);
});

test("credentials, fragments and query strings in the endpoint are still refused, with or without the opt-in", async () => {
  for (const bad of ["http://user:pw@10.0.0.5:8080/search", "http://10.0.0.5:8080/search?x=1", "http://10.0.0.5:8080/search#f"]) {
    await expect(client({ searxngUrl: bad, searxngPrivate: true }).search("q")).rejects.toMatchObject({ message: expect.stringContaining("invalid_url") });
  }
});

test("the opt-in does not let people make Jarvoss read private addresses", async () => {
  await expect(client({ searxngPrivate: true }).fetchPage("http://192.168.1.20/admin")).rejects.toMatchObject({ kind: "blocked_host" });
  await expect(client({ searxngPrivate: true }).fetchPage("https://10.0.0.5/anything")).rejects.toMatchObject({ kind: "blocked_host" });
});

test("a public HTTPS endpoint still works as before without any opt-in", async () => {
  const pub = "https://search.example/search";
  const f = async (u) => (String(u).startsWith(pub) ? Response.json({ results: [{ url: "https://builder-one.example/", title: "Builder One", content: "x" }] }) : new Response("User-agent: *\nAllow: /"));
  const r = await webClient({ fetchImpl: f, searxngUrl: pub, gate: createFetchGate({ minIntervalMs: 0 }), resolve: async () => ["93.184.216.34"] }).search("builders");
  expect(r.results).toHaveLength(1);
});
