// Template resolution and structured conditions. Nothing is evaluated as code: `{{a.b.c}}` is a path lookup and a condition is {left, op, right}.
export type Scope = Record<string, any>;
const PATH = /^\{\{\s*([A-Za-z0-9_.\[\]-]+)\s*\}\}$/;
const INLINE = /\{\{\s*([A-Za-z0-9_.\[\]-]+)\s*\}\}/g;

export function lookup(scope: Scope, path: string): any {
  let cur: any = scope;
  for (const part of path.replace(/\[(\d+)\]/g, ".$1").split(".")) {
    if (cur === null || cur === undefined || part === "__proto__" || part === "constructor" || part === "prototype") return undefined;
    cur = cur[part];
  }
  return cur;
}
/** A string that is exactly one `{{path}}` keeps its type; otherwise paths are interpolated as text. Recurses through arrays and objects. */
export function resolve(value: any, scope: Scope): any {
  if (typeof value === "string") {
    const m = PATH.exec(value);
    if (m) return lookup(scope, m[1]);
    return value.replace(INLINE, (_, p) => { const v = lookup(scope, p); return v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v); });
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, scope));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, scope)]));
  return value;
}
export const exactReference = (value: unknown) => typeof value === "string" ? PATH.exec(value)?.[1] : undefined;

/** Every `{{root.…}}` root referenced anywhere in a value (used to validate that steps only reference earlier steps). */
export function references(value: any, out = new Set<string>(), fullPath = false): Set<string> {
  if (typeof value === "string") for (const m of value.matchAll(INLINE)) out.add(fullPath ? m[1] : m[1].split(/[.\[]/)[0]);
  else if (Array.isArray(value)) value.forEach((v) => references(v, out, fullPath));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => references(v, out, fullPath));
  return out;
}
export const OPS = ["==", "!=", ">", ">=", "<", "<=", "contains", "exists", "not_exists"] as const;
export type Condition = { left: any; op: (typeof OPS)[number]; right?: any };
export function test(c: Condition, scope: Scope): boolean {
  const l = resolve(c.left, scope), r = resolve(c.right, scope);
  switch (c.op) {
    case "exists": return l !== undefined && l !== null && l !== "" && !(Array.isArray(l) && !l.length);
    case "not_exists": return !test({ ...c, op: "exists" }, scope);
    case "==": return l == r;                                   // eslint-disable-line eqeqeq
    case "!=": return l != r;                                   // eslint-disable-line eqeqeq
    case ">": return Number(l) > Number(r);
    case ">=": return Number(l) >= Number(r);
    case "<": return Number(l) < Number(r);
    case "<=": return Number(l) <= Number(r);
    case "contains": return Array.isArray(l) ? l.includes(r) : String(l ?? "").toLowerCase().includes(String(r ?? "").toLowerCase());
    default: return false;
  }
}
