// Bounded batching for a plan that needs more steps of one capability than a single run allows (for example starting nine AI employees when one run may assign five).
// The person asked once; Jarvoss continues on its own, one batch after another, each a normal run with the engine's own limits, approvals and budgets. Nothing here widens authority.
export const MAX_BATCHES = 4;   // at most this many runs from one request, so an enormous plan can never become an unbounded loop

/** Splits `steps` into runs of at most the capability's own per-run limit. Returns null when no split is needed or splitting would be unsafe: the plan then runs as one run, exactly as before. */
export function batchSteps(steps: any[], perRunOf: (use: string) => number | undefined): { batches: any[][]; deferred: any[] } | null {
  if (!Array.isArray(steps) || steps.length < 2) return null;
  const use = steps[0]?.use;
  if (typeof use !== "string" || !steps.every((s) => s && s.use === use)) return null;                       // one capability only
  if (steps.some((s) => s.each !== undefined || s.if !== undefined || s.type !== undefined || JSON.stringify(s).includes("{{"))) return null;   // independent steps only: nothing refers to another step
  const limit = perRunOf(use);
  if (!limit || limit < 1 || steps.length <= limit) return null;
  const batches: any[][] = [];
  for (let i = 0; i < steps.length && batches.length < MAX_BATCHES; i += limit) batches.push(steps.slice(i, i + limit));
  return { batches, deferred: steps.slice(batches.length * limit) };
}
