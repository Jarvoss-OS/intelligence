// A much lighter renderer than Chromium for pages that only need their scripts run: one short-lived Lightpanda process per page. Private networks and robots.txt
// are enforced by Lightpanda itself, after DNS resolution and on every redirect. Optional: it is used only when the platform passes the binary's path.
import { execFile } from "node:child_process";

export function lightpandaRenderer({ binary, timeoutMs = 20000, waitMs = 5000, blockPrivate = true, userAgentSuffix = "JarvossBot/1.0" }: { binary: string; timeoutMs?: number; waitMs?: number; blockPrivate?: boolean; userAgentSuffix?: string }) {
  return {
    async render(url: string): Promise<{ html: string; text: string; status: number }> {
      if (!/^https?:\/\//i.test(url)) throw new Error("Only web addresses are rendered");
      const args = ["fetch", "--dump", "html", "--obey-robots", "--wait-until", "done", "--wait-ms", String(waitMs),
        "--user-agent-suffix", userAgentSuffix, "--http-max-response-size", "3000000", ...(blockPrivate ? ["--block-private-networks"] : []), url];
      const html = await new Promise<string>((resolve, reject) => {
        // No environment is inherited: the process runs untrusted page scripts and needs none of the server's secrets.
        execFile(binary, args, { env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" }, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8_000_000 },
          (error, stdout) => (error ? reject(new Error("Lightpanda could not render the page")) : resolve(stdout)));
      });
      return { html, text: "", status: 200 };
    },
  };
}
