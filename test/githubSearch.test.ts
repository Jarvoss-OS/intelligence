import { discover } from "../src/discovery";
import { githubRequest, githubTermLadder } from "../src/discoverySources";

const now = new Date("2026-12-23T00:00:00Z");
const issue = (n: number) => ({ html_url: `https://github.com/acme/app/issues/${n}`, title: "Repeated approval prompts interrupt autonomous workflows", repository_url: "https://api.github.com/repos/acme/app", created_at: now.toISOString() });
const run = (answer: (terms: string, call: number) => unknown[], calls: string[] = []) => discover({
  objective: "Find open GitHub issues where repeated approval prompts interrupt autonomous workflows", sources: ["github"], config: { github: { kinds: ["issues"] } }, now,
  fetch: (async (url: string) => { const terms = new URL(url).searchParams.get("q")!.split(" is:issue")[0]; calls.push(terms); return { body: JSON.stringify({ items: answer(terms, calls.length) }) }; }) as any,
});

describe("GitHub issue search", () => {
  it("drops request wording and tries four words, then three", () => {
    expect(githubTermLadder("open developers unattended infrastructure monitoring automation can helpfully")).toEqual(["unattended infrastructure monitoring automation", "unattended infrastructure monitoring"]);
    expect(githubTermLadder("vllm oom")).toEqual(["vllm oom"]);
  });
  it("asks only for open issues and pull requests, best match first, without bot digests", () => {
    for (const kind of ["issues", "pull_requests"] as const) {
      const url = githubRequest(kind, "vllm", now, 30, 10).url, query = decodeURIComponent(url);
      expect(query).toContain("is:open");
      expect(query).toContain("-author:app/github-actions");
      expect(url).not.toContain("sort=");
    }
  });
  it("widens a search that finds too little, without repeating results", async () => {
    const calls: string[] = [];
    const out = await run((_, n) => (n === 1 ? [issue(1)] : [issue(1), issue(2)]), calls);
    expect(calls).toEqual(["repeated approval prompts interrupt", "repeated approval prompts"]);
    expect(out.results).toHaveLength(2);
  });
  it("does not widen when the first search has enough", async () => {
    const calls: string[] = [];
    await run(() => [1, 2, 3, 4, 5].map(issue), calls);
    expect(calls).toHaveLength(1);
  });
  it("keeps the first results when the wider search is refused, and fails when there are none", async () => {
    const refused = () => { throw Object.assign(new Error("rate limit"), { kind: "rate_limited" }); };
    expect((await run((_, n) => (n === 1 ? [issue(1)] : refused()))).results).toHaveLength(1);
    expect((await run((_, n) => (n === 1 ? [] : refused()))).methods[0].status).toBe("failed");
  });
});
