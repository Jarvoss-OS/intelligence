import { acceptDone, budgetStop, clampBudget, parseDecision, observe, imagesIn, promptFor, repeatsWrite, DEFAULT_BUDGET, BUDGET_CEILING, type Entry } from "../src/adaptive";

// Pure decision logic for adaptive execution: no network, no clock, no Core.
const write = (over: Partial<Entry> = {}): Entry => ({ n: 1, id: "w", use: "apps.call_tool", args: { file: "logo.png" }, write: true, status: "succeeded", target: "app", ...over });
const read = (over: Partial<Entry> = {}): Entry => ({ n: 2, id: "r", use: "apps.read_tool", args: {}, write: false, status: "succeeded", target: "app", facts: ["logo.png"], ...over });

describe("budgets", () => {
  test("a request above the ceiling is lowered, and bad values fall back to the default", () => {
    expect(clampBudget({ maxSteps: 9999, maxMillis: -1 })).toEqual({ ...DEFAULT_BUDGET, maxSteps: BUDGET_CEILING.maxSteps });
  });
  test("steps, decisions, tokens and cumulative time each stop the loop", () => {
    const use = { steps: 0, modelCalls: 0, tokens: 0, startedAtMs: 0 };
    expect(budgetStop({ ...use, steps: 12 }, DEFAULT_BUDGET, 0)?.code).toBe("steps");
    expect(budgetStop({ ...use, modelCalls: 16 }, DEFAULT_BUDGET, 0)?.code).toBe("model_calls");
    expect(budgetStop({ ...use, tokens: 60000 }, DEFAULT_BUDGET, 0)?.code).toBe("tokens");
    expect(budgetStop({ ...use, activeMillis: 59999 }, { ...DEFAULT_BUDGET, maxMillis: 60000 }, 1)?.code).toBe("time");
    expect(budgetStop(use, DEFAULT_BUDGET, 0)).toBeNull();
  });
});

describe("decisions", () => {
  test("a reply becomes exactly one decision", () => {
    expect(parseDecision({ next: { id: "a", use: "apps.read_tool", with: { x: 1 } }, reason: "r" })).toMatchObject({ kind: "step", step: { id: "a" } });
    expect(parseDecision({ done: { summary: "ok", verified_by: ["a"], proof: "logo.png" } })).toEqual({ kind: "done", summary: "ok", verifiedBy: ["a"], proof: "logo.png" });
    expect(parseDecision({ blocked: "no" }).kind).toBe("blocked");
    expect(parseDecision({ next: { id: "A", use: "x" } }).kind).toBe("invalid");
    expect(parseDecision({ next: { id: "a", use: "x", with: [] } }).kind).toBe("invalid");
    expect(parseDecision([]).kind).toBe("invalid");
  });
});

describe("repeating and finishing", () => {
  test("a completed write is never repeated; a failed one may be", () => {
    const same = (v: any) => JSON.stringify(Object.entries(v ?? {}).sort());
    expect(repeatsWrite([write()], { id: "x", use: "apps.call_tool", with: { file: "logo.png" } }, same)).toBe(true);
    expect(repeatsWrite([write({ status: "failed" })], { id: "x", use: "apps.call_tool", with: { file: "logo.png" } }, same)).toBe(false);
    expect(repeatsWrite([write({ status: "uncertain" })], { id: "x", use: "apps.call_tool", with: { file: "logo.png" } }, same)).toBe(true);
  });
  test("finishing needs a read after the last change, on the same application, containing a proof that came from the change", () => {
    expect(acceptDone([write(), read()], ["r"], "logo.png").ok).toBe(true);
    expect(acceptDone([write()], ["w"], "logo.png").ok).toBe(false);                                                    // a write the engine did not verify
    expect(acceptDone([write({ verified: true })], ["w"], "logo.png").ok).toBe(true);                                   // the engine verified the last change
    expect(acceptDone([write({ verified: true }), write({ n: 2, id: "w2" })], ["w"], "x").ok).toBe(false);              // verified, then changed again
    expect(acceptDone([write(), read({ target: "other" })], ["r"], "logo.png").ok).toBe(false);                          // another application
    expect(acceptDone([write(), read({ facts: ["export_png"] })], ["r"], "logo.png").ok).toBe(false); // a tool list
    expect(acceptDone([write(), read({ facts: ["export_png"] })], ["r"], "png").ok).toBe(false);                         // png vs export_png
    expect(acceptDone([write(), read()], ["r"], "png").ok).toBe(false);                                                  // a fragment of the value
    expect(acceptDone([read({ n: 0, id: "r0" }), write({ n: 1 })], ["r0"], "logo.png").ok).toBe(false);                 // observed before the change
    expect(acceptDone([write(), read({ facts: [] })], ["r"], "logo.png").ok).toBe(false);                        // nothing returned
    expect(acceptDone([write(), read()], ["r"], "other.png").ok).toBe(false);                                           // proof not in the read
    expect(acceptDone([write(), read({ status: "failed" })], ["r"], "logo.png").ok).toBe(false);
  });
});

describe("what the model is shown", () => {
  test("observations are bounded and carry no image bytes", () => {
    const out = { result: { content: [{ type: "image", data: "A".repeat(100000), mimeType: "image/png" }, { type: "text", text: "x".repeat(5000) }] } };
    const s = observe(out, 600);
    expect(s.length).toBeLessThanOrEqual(601); expect(s).not.toContain("AAAA"); expect(s).toContain("[image image/png");
    expect(imagesIn(out)).toHaveLength(1);
    expect(imagesIn({ result: { content: [{ type: "image", data: "A".repeat(10_000_000), mimeType: "image/png" }, { type: "image", data: "A", mimeType: "image/svg+xml" }] } })).toHaveLength(0);
  });
  test("the prompt always fits and keeps the newest result", () => {
    const history = Array.from({ length: 30 }, (_, i) => ({ n: i + 1, id: `s${i}`, use: "apps.read_tool", args: { i }, write: false, status: "succeeded" as const, observation: `result-${i}-${"y".repeat(3000)}` }));
    const p = promptFor({ objective: "x".repeat(500), history, use: { steps: 30, modelCalls: 30, tokens: 0, startedAtMs: 0 }, budget: DEFAULT_BUDGET, vision: "off" });
    expect(p.length).toBeLessThanOrEqual(7000); expect(p).toContain("result-29-");
  });
});
