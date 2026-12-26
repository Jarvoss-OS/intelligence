// A loopback forward proxy that a browser is pointed at, so EVERY connection it makes (sub-requests, redirects, script-built requests) is resolved and checked
// here, and connected to the address that was checked. Checking only the address text in the browser misses a public hostname that resolves to a private one.
import http from "node:http";
import net from "node:net";

export async function egressProxy({ resolve, blocked }: { resolve: (host: string) => Promise<string[]>; blocked: (ip: string) => boolean }) {
  const sockets = new Set<net.Socket>(), denied = new Set<string>();
  const address = async (host: string) => {
    const name = host.replace(/^\[|\]$/g, "");
    const all = net.isIP(name) ? [name] : await resolve(name);
    if (!all.length || all.some(blocked)) { denied.add(name.toLowerCase()); throw new Error("blocked"); }
    return all[0];
  };
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? "");
      if (u.protocol !== "http:") throw new Error("blocked");
      const ip = await address(u.hostname);
      const headers = { ...req.headers }; delete headers["proxy-connection"];
      const up = http.request({ host: ip, port: u.port || 80, method: req.method, path: u.pathname + u.search, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
      up.on("error", () => res.destroy());
      req.pipe(up);
    } catch { res.writeHead(403); res.end(); }
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  server.on("connect", async (req, client: net.Socket, head) => {
    client.on("error", () => client.destroy());
    try {
      const u = new URL(`http://${req.url}`);
      const up = net.connect(Number(u.port || 80), await address(u.hostname), () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.write(head); up.pipe(client); client.pipe(up);
      });
      sockets.add(up); up.on("close", () => { sockets.delete(up); client.destroy(); }); up.on("error", () => client.destroy()); client.on("close", () => up.destroy());
    } catch { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    /** True once a connection to this host was refused. */
    refused: (host: string) => denied.has(host.replace(/^\[|\]$/g, "").toLowerCase()),
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    close: () => new Promise<void>((r) => { sockets.forEach((s) => s.destroy()); server.close(() => r()); }),
  };
}
