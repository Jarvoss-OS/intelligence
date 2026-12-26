// fetch() for public pages. The address is checked at the moment of connecting, and the connection goes to the address that was checked, so a name that
// answers "public" to an earlier check and "private" a moment later cannot reach an internal service. Redirects are never followed here.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

const MAX_BYTES = 8_000_000;

export function publicFetch({ resolve, blocked }: { resolve: (host: string) => Promise<string[]>; blocked: (ip: string) => boolean }) {
  return async (url: string, init: any = {}) => {
    const target = new URL(url);
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const refuse = () => Object.assign(new Error("Private and internal addresses are never fetched"), { code: "BLOCKED_ADDRESS" });
    if (!/^https?:$/.test(target.protocol) || (net.isIP(host) && blocked(host))) throw refuse();
    const lookup = (name: string, options: any, done: any) => {
      resolve(name).then((all) => {
        if (!all.length || all.some(blocked)) return done(refuse());
        const found = all.map((address) => ({ address, family: net.isIP(address) }));
        return options?.all ? done(null, found) : done(null, found[0].address, found[0].family);
      }, done);
    };
    return new Promise<Response>((done, fail) => {
      const headers = { "accept-encoding": "gzip, deflate, br", ...(init.headers ?? {}) };
      const req = (target.protocol === "https:" ? https : http).request(target, { method: init.method ?? "GET", headers, signal: init.signal, lookup, agent: false }, (res) => {
        const encoding = String(res.headers["content-encoding"] ?? "");
        const body = encoding === "gzip" || encoding === "x-gzip" ? res.pipe(zlib.createGunzip()) : encoding === "br" ? res.pipe(zlib.createBrotliDecompress())
          : encoding === "deflate" ? res.pipe(zlib.createInflate()) : res;
        const chunks: Buffer[] = [];
        let size = 0;
        const finish = () => {
          const status = res.statusCode ?? 502;
          const received = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) received.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          try { done(new Response([101, 103, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: received })); }
          catch (error) { fail(error); }
        };
        body.on("data", (chunk: Buffer) => {
          chunks.push(chunk); size += chunk.length;
          if (size > MAX_BYTES) { finish(); req.destroy(); }                // a huge or endless body is cut off
        });
        body.on("end", finish);
        body.on("error", fail);
        res.on("error", fail);
      });
      req.on("error", fail);
      req.end(init.body);
    });
  };
}
