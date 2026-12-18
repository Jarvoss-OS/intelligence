// Completion evidence: has the work really been done? The capability catalogue and what counts as a write stay with the caller.
export type Criterion = { step_id: string; output_key?: string; equals?: string | number | boolean | null; min_items?: number };
export type TaskGoal = { outcome: string; criteria: Criterion[] };

export const verifiedRun = (status: string, outcome?: string | null) => status === "succeeded" && (!outcome || outcome === "completed");

type Step = { id: string; use?: string; each?: unknown; when?: unknown };
type Hooks = { capability: (id: string) => any; isWrite: (cap: any) => boolean };

/** Evaluates the goal's criteria against the recorded steps. */
export function evaluateGoal(goal: TaskGoal, def: { steps: Step[] }, rows: { step_id: string; status: string; output: any; verified: boolean }[], { capability, isWrite }: Hooks) {
  const byId = new Map(rows.map((step) => [step.step_id, step]));
  return goal.criteria.map((check) => {
    const recorded = byId.get(check.step_id);
    const step = def.steps.find((s) => s.id === check.step_id)!;
    const cap = capability(step.use!);
    const actual = recorded?.output;
    const value = check.output_key ? actual?.[check.output_key] : actual;
    const outputPresent = value !== undefined && value !== null && value !== "" &&
      (Array.isArray(value) ? value.length > 0 : typeof value === "object" ? Object.keys(value).length > 0 : true);
    // A per-item criterion on a repeated step: at least `min_items` results must have the named true/false output set to true (for example "qualified"). Candidates that were checked
    // but did not qualify are a valid finding (none_qualified), not a failure and not a success.
    const items: any[] = check.min_items !== undefined && Array.isArray(actual?.results) ? actual.results : [];
    const matching = check.min_items !== undefined ? items.filter((r) => r?.[check.output_key!] === true).length : undefined;
    const observed = matching !== undefined ? matching >= check.min_items! : "equals" in check ? !!actual && Object.hasOwn(actual, check.output_key!) && Object.is(value, check.equals) : outputPresent;
    const matched = recorded?.status === "succeeded" && recorded.verified && observed &&
      (!step.each || (actual?.count > 0)) && (!isWrite(cap) || cap?.provider !== "jarvoss" || actual?.ok !== false) &&
      !(cap?.provider === "jarvoss" && actual?.created === false && !actual?.record_id);   // a step that reports it created nothing cannot satisfy a request to create something; one that points at the identical record it already saved did produce it
    // A step the author made conditional (`when`) that did not run because its condition was not met is not applicable: not satisfied, not credited, and not a missing-evidence failure.
    // A step skipped for any other reason (a draft-only run, a refused source) is not covered by this: its evidence is genuinely missing.
    const notApplicable = !matched && recorded?.status === "skipped" && Boolean(step.when) && recorded.output?.skipped === true && !recorded.output?.reason?.toString().startsWith("Draft-only");
    // Candidates that could not be examined (a page that stayed unreachable) are unresolved, not "checked and none qualified": the run is partial, never an empty finding.
    const unresolved = items.filter((r) => r?.skipped === true).length, examined = items.length - unresolved;
    return { ...check, satisfied: !!matched, ...(notApplicable ? { not_applicable: true } : {}),
      ...(matching !== undefined ? { matching, examined, ...(unresolved ? { unresolved } : {}), none_qualified: !matched && recorded?.status === "succeeded" && recorded.verified && examined > 0 && unresolved === 0 && matching === 0 } : {}) };
  });
}
