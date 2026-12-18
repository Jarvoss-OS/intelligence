// Deterministic dispatch: when asking an AI employee again would only repeat the spend. Pure rules over values the caller has already read from its own records.
import { sha256 } from "./hash";

/** What a waiting or blocked task depends on. Anything that could make the same question answerable differently is in here, so an unchanged value means asking again would only repeat the spend. */
export function dependencyFingerprint(d: { connections: any[]; publishedVersionId?: string | null; ownerId: string; owner?: any; approvals: any[] }) {
  const { connections, publishedVersionId, ownerId, owner, approvals } = d;
  return sha256(JSON.stringify({ c: connections.map((x: any) => [x.provider, String(x.account).toLowerCase(), [...(x.scopes ?? [])].sort()]), v: publishedVersionId ?? null, o: ownerId,
    e: owner ? [[...(owner.capabilities ?? [])].sort(), [...(owner.delegates ?? [])].sort(), owner.accounts ?? {}, owner.off === true] : null, a: approvals.map((x: any) => [x.status, x.n]) }));
}

const VOLATILE = /(_at$|^at$|duration|elapsed|latency|attempt|timestamp|fetched|observed)/i;
const normalised = (v: any): any => Array.isArray(v) ? v.map(normalised) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => !VOLATILE.test(k)).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, x]) => [k, normalised(x)])) : v;

/** What a run actually produced, as a key: its status and outcome, each step's status, verification and output (timestamps, durations and attempt counters removed), and the evidence identifiers.
 *  Two runs with the same wording but different candidates, records or drafts differ; two runs that did and found the same things are equal. A run with no steps or evidence falls back to its summary. */
export function resultKey(r: any, steps: any[], evidence: any[]) {
  return sha256(JSON.stringify([r.status, r.outcome ?? null, r.failure_category ?? null, steps.map((x: any) => [x.step_id, x.status, Boolean(x.verified), sha256(JSON.stringify(normalised(x.output ?? null)))]), evidence.map((x: any) => [x.step_id, x.kind, x.ref ?? null]), steps.length || evidence.length ? "" : r.summary ?? ""]));
}

/** A stable task id for a scheduler's run (and for the n-th retry after an interruption), shaped as a version 4 UUID. */
export function taskIdFor(runId: string, attempt: number) {
  const hex = sha256(attempt ? `owned:${runId}:${attempt}` : `owned:${runId}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Task outcomes that prove nothing more can be done until something changes: asking again with the same result and the same dependencies would reach the same end at the same cost. */
const NO_PROGRESS = new Set(["blocked", "planning_failed", "no_results", "answer_only"]);

/** Nothing qualified: a valid search with no result leaves no outstanding work for an employee to do. Returns the reason to hold, or null. */
export const holdWhenNothingQualified = (r: { status: string; outcome?: string | null }): string | null =>
  r.status === "succeeded" && r.outcome === "no_results" ? "The scheduler ran and nothing qualified, so no work is outstanding" : null;

/** An earlier task is still waiting and nothing it depends on has changed. `changedSince` is only asked for a task started before fingerprints were recorded. */
export async function holdWhenOpenTaskUnchanged(open: { fingerprint?: string | null } | null | undefined, fingerprint: string, changedSince: () => Promise<boolean>): Promise<string | null> {
  if (open && (open.fingerprint ? open.fingerprint === fingerprint : !(await changedSince()))) return "An earlier task for this scheduler is still waiting and nothing it depends on has changed";
  return null;
}

/** The same recorded result, with the same dependencies, was already given to this employee and it could make no progress: the answer would not differ. */
export const holdWhenNoProgress = (prior: { status?: string; outcome?: string | null } | null | undefined): string | null =>
  prior && (prior.status === "denied" || NO_PROGRESS.has(prior.outcome as string)) ? "The same result was already given to this employee with the same dependencies and no progress was possible" : null;
