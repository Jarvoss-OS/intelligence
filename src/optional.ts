// Loads an optional dependency (pdf-parse, playwright) from the project's node_modules, or returns null when it is not installed.
// A bare dynamic import() resolves relative to the importing bundle and misses these packages, so resolve from the project root instead.
// The factory is looked up by name so the bundler does not try to analyse (and warn about) the call.
import * as nodeModule from "node:module";
import path from "node:path";

export function optionalRequire<T = any>(name: string): T | null {
  try {
    const make = (nodeModule as any)["create" + "Require"] as (p: string) => (n: string) => unknown;
    return make(path.join(process.cwd(), "package.json"))(name) as T;
  } catch { return null; }
}
