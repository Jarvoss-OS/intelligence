// A much lighter renderer than Chromium for pages that only need their scripts run: one short-lived Lightpanda process per page. All of its traffic goes through
// the same guard as Chromium's, and Lightpanda obeys robots.txt on every redirect. Optional: it is used only when the platform passes the binary's path.
import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import { egressProxy } from "./egress";
import { isPrivateAddress, WebError, type Resolver } from "./web";

const defaultResolver: Resolver = async (host) => (await dns.lookup(host, { all: true })).map((r) => r.address);

export function lightpandaRenderer({ binary, timeoutMs = 20000, waitMs = 5000, blockPrivate = true, userAgentSuffix = "JarvossBot/1.0", resolve = defaultResolver, isBlocked = isPrivateAddress }:
  { binary: string; timeoutMs?: number; waitMs?: number; blockPrivate?: boolean; userAgentSuffix?: string; resolve?: Resolver; isBlocked?: (ip: string) => boolean }) {
  return {
    async render(url: string): Promise<{ html: string; text: string; status: number }> {
      if (!/^https?:\/\//i.test(url)) throw new WebError("invalid_url", "Only web addresses are rendered");
      const egress = blockPrivate ? await egressProxy({ resolve, blocked: isBlocked }) : null;
      try {
        const args = ["fetch", "--json", "--dump", "html", "--obey-robots", "--wait-until", "done", "--wait-ms", String(waitMs),
          "--user-agent-suffix", userAgentSuffix, "--http-max-response-size", "3000000", ...(egress ? ["--http-proxy", egress.url] : []), url];
        const output = await new Promise<string>((done) => {
          // No environment is inherited: the process runs untrusted page scripts and needs none of the server's secrets.
          execFile(binary, args, { env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" }, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8_000_000 }, (_error, stdout) => done(stdout));
        });
        // A failed load still reports why, so a refusal is never mistaken for a browser that could not cope.
        let report: any = null;
        try { report = JSON.parse(output); } catch { /* crashed or timed out */ }
        if (egress && report && egress.refused(new URL(report.url || url).hostname)) throw new WebError("blocked_host", "Private and internal addresses are never fetched");
        if (report?.error === "RobotsBlocked") throw new WebError("robots", "The site's robots.txt does not allow this page to be fetched");
        if (report?.bot_challenge) throw new WebError("bot_wall", "The site showed a verification page; Jarvoss does not bypass these");
        const status = Number(report?.http_status) || 0;
        if (status < 400 && (!report || report.error)) throw new WebError("unavailable", "Lightpanda could not render the page");
        return { html: String(report.content ?? ""), text: "", status };
      } finally { await egress?.close(); }
    },
  };
}
