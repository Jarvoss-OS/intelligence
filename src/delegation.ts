// Delegation between AI employees: what a model may ask for, what is checked before any of it runs, and the bounded repair when it asks for something it may not have.
export const MAX_DELEGATES_PER_TURN = 3;
type Named = { name: string };
const clean = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
const askedOf = (d: any) => String(d?.role ?? "").trim().toLowerCase();

/** The answer schema. `delegate` exists only when the employee has enabled, authorised delegates, and then `role` can only be one of their names: a model is never offered a delegation it could not carry out. */
export const answerSchema = (delegateNames: string[]) => ({ type: "object", properties: { summary: { type: "string" }, data: { type: "object" },
  ...(delegateNames.length ? { delegate: { type: "array", maxItems: MAX_DELEGATES_PER_TURN, items: { type: "object", properties: { role: { type: "string", enum: delegateNames }, task: { type: "string" } }, required: ["role", "task"] } } } : {}),
  steps: { type: "array", items: { type: "object" } } } }) as const;

/** The delegations a model proposed, at most MAX_DELEGATES_PER_TURN. */
export const proposedDelegations = (o: any): any[] => (Array.isArray(o?.delegate) ? o.delegate : []).slice(0, MAX_DELEGATES_PER_TURN);

/** Is the proposed delegation to one of the employee's enabled, authorised delegates? */
export const isEligible = (delegates: Named[], d: any) => delegates.some((r) => r.name.toLowerCase() === askedOf(d));

/** The one repair request: it names what was rejected and the only employees that may be delegated to. */
export const repairInstruction = (task: string, rejected: any[], delegateNames: string[]) =>
  `${task}\n\nThese delegations were rejected before anything ran because you may not delegate to them: ${rejected.map((d) => clean(d?.role, 60)).join(", ")}. You may delegate only to: ${delegateNames.join(", ")}. Return the JSON object again, delegating only to those employees or not at all.`;

/** Valid replacements from the repair answer, leaving out any already asked for. */
export const acceptReplacements = (delegates: Named[], wanted: any[], fixed: any): any[] =>
  proposedDelegations(fixed).filter((d) => isEligible(delegates, d) && !wanted.some((w) => askedOf(w) === askedOf(d) && String(w?.task) === String(d?.task)));

/** Allowed (with its target), refused because the employee is disabled, or refused because this employee may not delegate to it. */
export function judgeDelegation<T extends Named>(delegates: T[], allDelegates: T[], d: any): { target: T } | { denied: "disabled"; name: string } | { denied: "not_authorised" } {
  const asked = askedOf(d);
  const target = delegates.find((r) => r.name.toLowerCase() === asked);
  if (target) return { target };
  const off = allDelegates.find((r) => r.name.toLowerCase() === asked);
  return off ? { denied: "disabled", name: off.name } : { denied: "not_authorised" };
}
