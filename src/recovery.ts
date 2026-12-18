// Failure recovery: what kind of failure a step hit, and whether it may be retried in place. Which capabilities are writes, and which writes are safe to repeat, is the caller's knowledge.
export const failureCategories = ["blocked", "verification", "transient", "uncertain_write", "invalid_input", "terminal"] as const;

const transient = (e: any) => e?.transient === true || ["transient", "rate_limit"].includes(e?.kind) || ["ECONNRESET", "ETIMEDOUT"].includes(e?.code) || ["TimeoutError", "AbortError"].includes(e?.name);

export type Failure = { blocked: boolean; invalidInput: boolean; retryableNetwork: boolean; uncertain: boolean; sourceUnavailable: boolean; category: string };

/** `write`: the step changes something outside. `safeToRepeat`: repeating that write is harmless. `webSource`: the step reads a public web page. */
export function classifyFailure(e: any, ctx: { write: boolean; safeToRepeat: boolean; webSource: boolean }): Failure {
  const blocked = e?.category === "blocked" || ["auth", "forbidden", "permission"].includes(e?.kind) || [401, 403].includes(e?.status) || e?.code === "not_connected";
  const invalidInput = [400, 422].includes(e?.status) || e?.kind === "invalid";
  const retryableNetwork = transient(e);
  const uncertain = ctx.write && !ctx.safeToRepeat && (retryableNetwork || ["timeout", "transport"].includes(e?.kind));
  // A public page that refuses (robots.txt, a verification wall, a blocked host) or is gone is a property of THAT source, not a fault in the workflow.
  const sourceUnavailable = ctx.webSource && ["robots", "blocked_host", "bot_wall", "http"].includes(e?.kind);
  const category = e?.category ?? (blocked ? "blocked" : invalidInput ? "invalid_input" : sourceUnavailable ? "source_unavailable" : uncertain ? "uncertain_write" : retryableNetwork ? "transient" : "terminal");
  return { blocked, invalidInput, retryableNetwork, uncertain, sourceUnavailable, category };
}

/** A step may run at least twice when it is an unsafe write (so the first outcome can be checked), otherwise once plus the author's or the capability's retries. */
export const attemptLimit = (o: { unsafeWrite: boolean; retryOnFailure: boolean; capabilityRetries: number }) =>
  Math.max(o.unsafeWrite ? 2 : 1, 1 + (o.retryOnFailure ? 3 : o.capabilityRetries));

/** Retry the same step now: never a blocked or invalid one, never an unsafe write, never a failure already final or marked permanent, and only for a network fault or an author's explicit retry. */
export const shouldRetryInPlace = (f: Failure, o: { unsafeWrite: boolean; final: boolean; permanent?: boolean; authorRetries: boolean; attempt: number; maxAttempts: number }) =>
  !f.blocked && !f.invalidInput && !o.unsafeWrite && !o.final && !o.permanent && (f.retryableNetwork || o.authorRetries) && o.attempt < o.maxAttempts;

export const backoffMs = (seconds: number, attempt: number) => seconds * 1000 * attempt;
