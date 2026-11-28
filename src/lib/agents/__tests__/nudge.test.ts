import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveChain, resolveSenderLast, type Hop } from "../store/nudge";

const hop = (h: Partial<Hop>): Hop => ({ ids: [], threadOrder: null, deskOrder: null, ourOrders: [], ...h });

describe("a follow-up with no order id finds its order (28 Nov 2026)", () => {
  it("'Is this done?' → 'Reschedule tomorrow' → our alert on #101958 is #101958", () => {
    const r = resolveChain([hop({}), hop({ ourOrders: [101958] })]);
    assert.equal(r.orderId, 101958);
    assert.equal(r.via, "QUOTE_CHAIN_2:OURS");
  });
  it("the nearest message that says wins: the store's own id before an older alert", () => {
    assert.equal(resolveChain([hop({ ids: [100845] }), hop({ ourOrders: [101958] })]).orderId, 100845);
  });
  it("a request thread or a desk reading of the quoted message settles it", () => {
    assert.equal(resolveChain([hop({ threadOrder: 100312 })]).orderId, 100312);
    assert.equal(resolveChain([hop({ deskOrder: 100728 })]).orderId, 100728);
  });
  it("a quote naming several orders, or our batch about several, gives candidates, not a guess", () => {
    const a = resolveChain([hop({ ids: [102121, 102123, 102124, 102126] })]);
    assert.equal(a.orderId, null);
    assert.deepEqual(a.candidates, [102121, 102123, 102124]);
    const b = resolveChain([hop({ ourOrders: [101564, 101824, 0] })]);
    assert.equal(b.orderId, null);
    assert.deepEqual(b.candidates, [101564, 101824]);
  });
  it("a chain that says nothing resolves nothing", () => {
    assert.deepEqual(resolveChain([hop({}), hop({ ourOrders: [0] })]), { orderId: null, candidates: [], via: null });
  });
  it("with no quote, the sender's latest message that named an order", () => {
    assert.equal(resolveSenderLast([{ ids: [] }, { ids: [101389] }, { ids: [100728] }]).orderId, 101389);
    assert.deepEqual(resolveSenderLast([{ ids: [101121, 101123] }]).candidates, [101121, 101123]);
    assert.equal(resolveSenderLast([{ ids: [] }]).orderId, null);
  });
});

import { settle, type DeskPlan } from "../store/understand";
import { makeTeamMatcher } from "@/lib/wa/team";

describe("a guessed order is not the order (28 Nov 2026, #101535)", () => {
  const plan = (p: Partial<DeskPlan>): DeskPlan => ({ orderId: 101535, action: "ask_lab", reply: "#101535: asking the lab.", labQuestion: "Is urine pending?", basis: ["x"], reason: "", confidence: 0.6, ...p });
  it("asking the lab on a guess needs the model to name the order and be sure", () => {
    assert.equal(settle(plan({}), { forPerson: false }, { labReachable: true, orderId: 101535, inferred: true }).action, "handoff");
    assert.equal(settle(plan({ orderId: null }), { forPerson: false }, { labReachable: true, orderId: null, inferred: true }).action, "handoff");
    assert.equal(settle(plan({ confidence: 0.85 }), { forPerson: false }, { labReachable: true, orderId: 101535, inferred: true }).action, "ask_lab");
  });
  it("on a named order the old rule stands", () => {
    assert.equal(settle(plan({}), { forPerson: false }, { labReachable: true, orderId: 101535 }).action, "ask_lab");
  });
  it("'Aryan Labstack' is our team, 'Labstack Operations' is the bot", () => {
    const isTeam = makeTeamMatcher([]);
    assert.ok(isTeam("Aryan Labstack", null));
    assert.ok(isTeam("Labstack Veena", null));
    assert.equal(isTeam("Labstack Operations", null), null);
    assert.equal(isTeam("Varshini", null), null);
  });
});
