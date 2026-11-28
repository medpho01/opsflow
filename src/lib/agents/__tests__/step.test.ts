import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { step, fingerprint, classifyChange, sendWindow, curateStoreAlerts, requestedTime, requestedDay, aheadOfConsole, storeBound, consoleIsLive, type ProposedAction, type StepInput, type StepOutput } from "../journey/step";
import { checkpointDefs, type OrderSnapshot } from "../journey/policy";
import { LAB_SOP_V1 } from "../sop/baseline";
import { resolveParams } from "../sop/schema";

const at = (iso: string) => new Date(iso);
const H = 3_600_000;
const IST = "Asia/Kolkata";
const SOP_C = resolveParams(LAB_SOP_V1, { labTier: "C", labId: 2229 });
const SOP_A = resolveParams(LAB_SOP_V1, { labTier: "A", labId: 4 });
/** The relay of LabStack's changes one message each, as before 29 Oct 2026 (now an SOP choice; the default is the summary). */
const SOP_IMMEDIATE = { ...SOP_C, storeRelay: { consoleChanges: "immediate" as const } };

const order = (o: Partial<OrderSnapshot> = {}): OrderSnapshot => ({
  id: 92288, orderType: "HOME_SAMPLE", orderStatus: "ORDER_SCHEDULED",
  appointmentTime: at("2026-10-21T02:00:00Z"), // 7:30 am IST
  labId: 2229, storeId: 6, createdAt: at("2026-10-20T10:00:00Z"), statusUpdatedAt: at("2026-10-20T10:05:00Z"),
  phleboName: "", patientName: "P", labName: "Lab", storeName: "Store", ...o,
});

type Opts = Partial<Pick<StepInput, "events" | "sop" | "labTier" | "labSilentHours">>;
function wake(order: OrderSnapshot, now: Date, prev?: StepOutput, opts: Opts = {}): StepOutput {
  return step({ now, order, journey: prev?.journey ?? null, checkpoints: prev?.checkpoints ?? [], events: [], sop: SOP_C, labTier: "C", timeZone: IST, ...opts });
}
const acts = (o: StepOutput) => o.actions.map((a) => a.action);

describe("checkpoint policy", () => {
  it("home sample: 6 checkpoints; phlebo at slot − 2 h by default and slot − 30 min where the SOP says so (27 Oct 2026: timings are SOP, not code)", () => {
    const defs = checkpointDefs("HOME_SAMPLE");
    assert.deepEqual(defs.map((d) => d.name), ["confirmed", "phlebo_assigned", "phlebo_reached", "sample_collected", "sample_at_lab", "report_delivered"]);
    const o = order();
    const phlebo = defs.find((d) => d.name === "phlebo_assigned")!;
    assert.equal(phlebo.dueAt(o)!.getTime(), o.appointmentTime!.getTime() - 2 * H);
    assert.equal(phlebo.dueAt(o, SOP_C.asks.phlebo_assigned.dueOffsetMin)!.getTime(), o.appointmentTime!.getTime() - 2 * H);
    assert.equal(phlebo.dueAt(o, SOP_A.asks.phlebo_assigned.dueOffsetMin)!.getTime(), o.appointmentTime!.getTime() - 0.5 * H);
    // The report is due by order type: 24 h at home, 36 h at a centre, 48 h for a kit.
    const centre = resolveParams(LAB_SOP_V1, { labTier: "C", labId: 2229, orderType: "CENTER_VISIT" });
    assert.equal(centre.asks.report_delivered.dueOffsetMin, 2160);
    assert.equal(resolveParams(LAB_SOP_V1, { labTier: "C", labId: 2229, orderType: "KIT_BASED" }).asks.report_delivered.dueOffsetMin, 2880);
  });
  it("other order types get their own sets", () => {
    assert.equal(checkpointDefs("CENTER_VISIT")[1].name, "patient_visited");
    assert.equal(checkpointDefs("KIT_BASED").length, 6);
    assert.deepEqual(checkpointDefs("CAMP").map((d) => d.name), ["samples_received", "report_delivered"]);
  });
});

describe("opening a journey", () => {
  it("sets checkpoints, waits on the lab, records the console change, builds the plan", () => {
    const out = wake(order(), at("2026-10-20T12:00:00Z"));
    assert.equal(out.journey.health, "ON_TRACK");
    assert.deepEqual(out.journey.waitingFor, { what: "phlebo_assigned", from: "LAB" });
    assert.equal(out.checkpoints.find((c) => c.name === "confirmed")?.status, "MET");
    assert.deepEqual(out.newEvents[0].payload.changes, ["OPENED"]);
    assert.equal(out.journey.plan.find((p) => p.state === "NOW")?.id, "phlebo_assigned");
    assert.equal(out.actions.length, 0);
  });
  it("placeholder lab waits on ops and gets a find-a-lab task within 72 h of the slot", () => {
    const out = wake(order({ orderStatus: "CREATED", labId: 1 }), at("2026-10-20T10:30:00Z"));
    assert.deepEqual(out.journey.waitingFor, { what: "confirmed", from: "OPS" });
    assert.equal(out.actions[0]?.desk, "INTAKE");
    assert.equal(out.actions[0]?.params.taskType, "AGENT_FIND_LAB");
  });
});

describe("the ladder", () => {
  it("rungs run in SOP order, one per rung gap, with the ask's intent and a send window", () => {
    const o = order();
    const t0 = at("2026-10-21T00:10:00Z"); // phlebo due 00:00Z
    const r1 = wake(o, t0);
    assert.deepEqual(acts(r1), ["ask"]);
    assert.equal(r1.actions[0].params.intent, "PHLEBO");
    assert.equal(r1.actions[0].params.counterparty, "LAB:2229");
    assert.equal(r1.journey.attempts.phlebo_assigned.n, 1);
    const tooSoon = wake(o, at("2026-10-21T00:20:00Z"), r1);
    assert.equal(tooSoon.actions.length, 0, "rung gap not reached");
    // A manual lab: one unanswered ask, then a person calls (2 Nov 2026) — no reminder in the same group.
    const r2 = wake(o, at("2026-10-21T00:41:00Z"), tooSoon);
    assert.deepEqual(acts(r2), ["create_task"]);
    assert.equal(r2.actions[0].params.taskType, "AGENT_COLLECTION_STUCK");
    const r3 = wake(o, at("2026-10-21T01:12:00Z"), r2);
    assert.deepEqual(acts(r3), ["manager_whatsapp"]);
    assert.equal(r3.actions[0].params.counterparty, "MANAGER:2229");
    const r4 = wake(o, at("2026-10-21T01:43:00Z"), r3);
    assert.deepEqual(acts(r4), ["stuck"]);
    const r5 = wake(o, at("2026-10-21T02:14:00Z"), r4);
    assert.equal(r5.actions.length, 0, "ladder exhausted");
  });
  it("API labs read the portal first — when a portal session is set up; otherwise they are asked in the group", () => {
    const o = order({ labId: 4, appointmentTime: at("2026-10-21T04:00:00Z") }); // 9:30 am IST; Orange assigns at slot − 30, so due 9:00
    const r1 = step({ now: at("2026-10-21T03:35:00Z"), order: o, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", portalReady: true, timeZone: IST });
    assert.deepEqual(acts(r1), ["portal_read"]);
    const r2 = step({ now: at("2026-10-21T03:35:00Z"), order: o, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    assert.deepEqual(acts(r2), ["ask"]);
    // Ten minutes before the visit an API lab is not asked for a phlebo: LabStack has not caught up.
    const r3 = step({ now: at("2026-10-21T03:50:00Z"), order: o, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    assert.deepEqual(acts(r3), []);
  });
  it("an API lab is never asked to confirm: the order is already in its system", () => {
    const o = order({ labId: 4, orderStatus: "PENDING" });
    const r = step({ now: at("2026-10-20T10:00:00Z"), order: o, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    assert.equal(r.checkpoints.find((c) => c.name === "confirmed")?.status, "WAIVED");
    assert.ok(!r.actions.some((a) => a.params.checkpoint === "confirmed"));
  });
  it("what the lab says is relayed to the store at once: collected, cannot do, rescheduled", () => {
    const o = order();
    // Two lab messages (one alert per message): collected, then not responding.
    const fact = (kind: string, value: string, id: string, iso: string) => ({ kind: "fact", at: at(iso), actor: "LAB", payload: { kind, value, confidence: 0.9, source: "lab_reply", attributedBy: "REPLY_TO", factId: id } });
    const events = [fact("sample_collected", "collected", "f1", "2026-10-21T02:20:00Z"), fact("patient_unavailable", "customer not responding", "f2", "2026-10-21T02:30:00Z")] as never;
    const r = wake(o, at("2026-10-21T02:31:00Z"), undefined, { events, sop: { ...SOP_C, storeRelay: { consoleChanges: "digest", collected: "immediate" } } } as never);
    const alerts = r.actions.filter((a) => a.action === "store_alert").map((a) => a.params.template);
    assert.ok(alerts.includes("STORE_COLLECTED")); assert.ok(alerts.includes("STORE_PATIENT_UNREACHABLE"));
    // By default "collected" waits for the summary; a failure the customer must act on still goes at once (29 Oct 2026).
    const quiet = wake(o, at("2026-10-21T02:31:00Z"), undefined, { events }).actions.filter((a) => a.action === "store_alert").map((a) => a.params.template);
    assert.ok(!quiet.includes("STORE_COLLECTED") && quiet.includes("STORE_PATIENT_UNREACHABLE"));
    assert.equal(alerts.filter((t) => t === "STORE_PATIENT_UNREACHABLE").length, 1); // the SOP's own hand-off, not twice
  });
  it("'urine not collected, slots?' asks the lab for a re-collection slot, naming the sample, and answers the store", () => {
    const o = order({ labRef: "BLR6365554", mobile: "98xxxxxx01", area: "Bengaluru" });
    const msg = { kind: "store_message", at: at("2026-10-20T10:00:00Z"), actor: "STORE", payload: { intent: "slot", text: "94103 - urine samples not collected\nlet us know the slots available", messageId: "m-re", waMsgId: "w8" } };
    const r = wake(o, at("2026-10-20T10:01:00Z"), undefined, { events: [msg] as never, slotSummary: "Lab usually collects between 6 am and 11 am" } as never);
    const ask = r.actions.find((a) => a.action === "ask");
    assert.equal((ask?.params.line as { note: string }).note, "urine pending");
    assert.equal(ask?.params.intent, "RECOLLECT"); // a STATUS ask was dropped as settled once the blood was collected (29 Oct 2026)
    assert.ok(r.actions.some((a) => a.action === "store_reply"));
  });
  it("a request tagging a team member is still the desk's, after a three-minute hold for that person (2 Nov 2026, #96025)", () => {
    const o = order({ orderStatus: "SAMPLE_COLLECTED", labRef: "BLR6390001" });
    const msg = { kind: "store_message", at: at("2026-11-02T11:06:00Z"), actor: "STORE", payload: { intent: "slot", text: "96025 - Urine samples not collected\nlet us know the slots available @225012345678901", messageId: "m-tag", waMsgId: "w-tag", tagged: ["Labstack Deepali"] } };
    const r = wake(o, at("2026-11-02T11:06:30Z"), undefined, { events: [msg] } as never);
    const ask = r.actions.find((a) => a.action === "ask" && a.idemKey.endsWith(":recollect"));
    assert.equal(ask?.params.intent, "RECOLLECT");
    assert.ok(new Date(String(ask?.params.windowFrom)).getTime() >= at("2026-11-02T11:09:00Z").getTime(), String(ask?.params.windowFrom));
    assert.equal(ask?.params.storeRequest, undefined); // dropped at send time if the person asked the lab first
    assert.ok(r.actions.some((a) => a.action === "store_reply"));
  });
  it("a report past its due time is answered as overdue and the lab is chased, whatever the question was called (28 Oct 2026)", () => {
    const o = order({ orderStatus: "SAMPLE_COLLECTED", appointmentTime: at("2026-10-26T02:00:00Z"), statusUpdatedAt: at("2026-10-26T02:08:00Z"), labName: "Redcliffe" });
    const msg = { kind: "store_message", at: at("2026-10-28T10:42:00Z"), actor: "STORE", payload: { intent: "status", text: "exactly!! The TAT is breached already", messageId: "m-od", waMsgId: "w-od" } };
    const r = wake(o, at("2026-10-28T10:42:30Z"), undefined, { events: [msg] as never });
    const reply = r.actions.find((a) => a.action === "store_reply");
    assert.equal(reply?.idemKey, "store:92288:overdue:2026-10-28", "once per order per day, not per message");
    assert.match(String(reply?.params.text), /report was due .* and is overdue — chasing Redcliffe now/);
    assert.doesNotMatch(String(reply?.params.text), /expected by/);
    const ask = r.actions.find((a) => a.action === "ask" && a.idemKey.endsWith(":chase"));
    assert.equal(ask?.params.checkpoint, "report_delivered");
    assert.equal(ask?.params.urgent, true);
    // A lab the desk cannot chase (an API lab with no WhatsApp desk, Thyrocare): no "chasing now";
    // a person is tagged with the overdue and a task is opened (28 Oct 2026, #94284).
    const t = wake(order({ ...o, labName: "Thyrocare India" }), at("2026-10-28T10:42:30Z"), undefined, { events: [msg] as never, labChaseable: false } as never);
    assert.ok(!t.actions.some((a) => a.action === "store_reply" || (a.action === "ask" && a.idemKey.endsWith(":chase"))), acts(t).join(","));
    const handoff = t.actions.find((a) => a.action === "store_handoff");
    assert.match(String(handoff?.params.note), /^report overdue \(was due .*\) — please chase Thyrocare India and update the store$/);
    assert.equal(t.actions.find((a) => a.action === "create_task")?.params.taskType, "AGENT_REPORT_UPLOAD");
  });
  it("a sample left behind at a lab the desk cannot chase goes to a person — never 'asking the lab now' (Orange Mumbai, 29 Oct 2026)", () => {
    const o = order({ orderStatus: "SAMPLE_COLLECTED", labName: "Orange Health - Mumbai", appointmentTime: at("2026-10-29T01:30:00Z"), statusUpdatedAt: at("2026-10-29T02:46:00Z") });
    const msg = { kind: "store_message", at: at("2026-10-29T03:05:00Z"), actor: "STORE", payload: { intent: "slot", text: "95226 - Urine samples are not collected\nPlease xheck for slots", messageId: "m-ur", waMsgId: "w-ur", samples: { blood: "collected", urine: "missed" } } };
    const r = wake(o, at("2026-10-29T03:05:30Z"), undefined, { events: [msg] as never, labChaseable: false } as never);
    assert.ok(!r.actions.some((a) => a.action === "store_reply" || (a.action === "ask" && a.idemKey.endsWith(":recollect"))), acts(r).join(","));
    const h = r.actions.find((a) => a.action === "store_handoff");
    assert.match(String(h?.params.note), /^urine sample not collected — get re-collection slots from Orange Health - Mumbai, share them here, then book/);
    assert.equal(r.actions.find((a) => a.action === "create_task")?.params.cause, "SAMPLE_RECOLLECTION");
    // Chaseable: the lab is asked — as a re-collection, which the console's "collected" cannot settle — and the store hears it.
    const c = wake(o, at("2026-10-29T03:05:30Z"), undefined, { events: [msg] as never, labChaseable: true } as never);
    assert.equal(c.actions.find((a) => a.action === "ask" && a.idemKey.endsWith(":recollect"))?.params.intent, "RECOLLECT");
    assert.match(String(c.actions.find((a) => a.action === "store_reply")?.params.text), /urine sample pending — asking the lab/);
  });
  it("a complaint tags a person in the group as well as opening the task", () => {
    const msg = { kind: "store_message", at: at("2026-10-28T09:45:00Z"), actor: "STORE", payload: { intent: "complaint", text: "90130 - doctor consultation was not done", messageId: "m-cp", waMsgId: "w-cp" } };
    const r = wake(order(), at("2026-10-28T09:45:30Z"), undefined, { events: [msg] as never });
    assert.deepEqual(acts(r).filter((a) => a === "store_handoff" || a === "create_task"), ["store_handoff", "create_task"]);
  });
  it("a store's reschedule with a time is noted, becomes a task, and the lab is told the time", () => {
    const o = order({ labRef: "BLR6365554", appointmentTime: at("2026-10-25T05:15:00Z") }); // 10:45 am IST today
    const msg = { kind: "store_message", at: at("2026-10-25T04:01:00Z"), actor: "STORE", payload: { intent: "reschedule", text: "94103 - Please schedule urine sample collection at 10:45 am", messageId: "m-rs", waMsgId: "w7" } };
    const r = wake(o, at("2026-10-25T04:02:00Z"), undefined, { events: [msg] as never });
    assert.ok(acts(r).includes("ack") && acts(r).includes("create_task"));
    const headsUp = r.actions.find((a) => a.action === "ask" && a.idemKey.endsWith(":lab-heads-up"));
    const note = String((headsUp?.params.line as { note: string } | undefined)?.note);
    assert.ok(note.startsWith("urine re-collection requested at 10:45"), note);
    // Never dropped at send time as "settled" or "already discussed" (30 Oct 2026, #95448).
    assert.equal(headsUp?.params.storeRequest, true);
    const plain = wake(o, at("2026-10-25T04:02:00Z"), undefined, { events: [{ ...msg, payload: { ...msg.payload, text: "94103 - reschedule to tomorrow same slot", messageId: "m-rs2" } }] as never });
    assert.equal(plain.actions.find((a) => a.idemKey.endsWith(":lab-heads-up"))?.params.intent, "RESCHEDULE");
  });
  it("a lab's answer to our re-collection ask reaches the store even when it quotes someone else, and a slot screenshot's times are read (30 Oct 2026, #95568)", () => {
    const o = order({ id: 95568, labId: 4, orderStatus: "SAMPLE_COLLECTED", appointmentTime: at("2026-10-30T01:00:00Z") });
    const now = at("2026-10-30T02:56:00Z");
    const ev = (iso: string, kind: string, value: string, fullText: string, context = "") => ({ kind: "fact", at: at(iso), actor: "LAB", payload: { kind, value, confidence: 0.5, source: "lab_reply", attributedBy: "ORDER_ID", factId: iso, fullText, context } });
    const run = (events: StepInput["events"], openRecollect: string | null) => step({ now, order: o, journey: null, checkpoints: [], events, sop: SOP_A, labTier: "A", timeZone: IST, openRecollect });
    const alert = (r: StepOutput) => r.actions.find((a) => a.action === "store_alert")?.params.detail as string | undefined;
    // "Time: 10:15 am" quoting a team member's message: no re-collection context on the line itself.
    const booked = [ev("2026-10-30T02:55:00Z", "note", "Day: Today, 30th October 2026", "BLR6386734 Day: Today, 30th October 2026 Time: 10:15 am\n[screenshot] Booking confirmed for 10:15 am. Booked: 10:15 am.")];
    assert.equal(alert(run(booked, "urine")), "urine re-collection scheduled for 10:15 am");
    assert.equal(alert(run(booked, null)), undefined); // no open ask: a note, as before
    // A slot screenshot quoting our ask: the slots it shows, for the store to pick from.
    const slots = [ev("2026-10-30T02:48:00Z", "note", "slot booking screen", "BLR6386734\n[screenshot] Slot booking screen. Slots: 10:15 am, 11:45 am, 1:15 pm.", "1. BLR6386734 · #95568 · urine pending")];
    assert.match(alert(run(slots, "urine")) ?? "", /^urine re-collection slots: 10:15 am, 11:45 am, 1:15 pm — reply with the customer's pick/);
  });

  it("a re-collection runs end to end: slots to the store, its pick to the lab, the lab's ok or counter-offer back (30 Oct 2026 dry run)", () => {
    const o = order({ id: 95568, labId: 4, orderStatus: "SAMPLE_COLLECTED", appointmentTime: at("2026-10-30T01:00:00Z"), labName: "Orange Health" });
    const run = (iso: string, events: unknown[], prev?: StepOutput) => step({ now: at(iso), order: o, journey: prev?.journey ?? null, checkpoints: prev?.checkpoints ?? [], events: events as never, sop: SOP_A, labTier: "A", timeZone: IST, openRecollect: "urine" });
    const lab = (iso: string, kind: string, text: string) => ({ kind: "fact", at: at(iso), actor: "LAB", payload: { kind, value: text, confidence: 0.6, source: "lab_reply", attributedBy: "ORDER_ID", factId: iso, fullText: text, context: "" } });
    const detail = (r: StepOutput) => String(r.actions.find((a) => a.action === "store_alert")?.params.detail);
    const slots = run("2026-10-30T02:49:00Z", [lab("2026-10-30T02:48:00Z", "note", "BLR6386734\n[screenshot] Slot screen. Slots: 10:15 am, 11:45 am, 1:15 pm.")]);
    assert.match(detail(slots), /^urine re-collection slots: 10:15 am, 11:45 am, 1:15 pm — reply with the customer's pick/);
    const pick = run("2026-10-30T03:00:30Z", [{ kind: "store_message", at: at("2026-10-30T03:00:00Z"), actor: "STORE", payload: { intent: "other", text: "95568 - customer prefers 11:45 am", messageId: "m-pick", waMsgId: "w-pick" } }], slots);
    assert.equal((pick.actions.find((a) => a.action === "ask")?.params.line as { note: string }).note, "urine re-collection: customer picks 11:45 am — please book and confirm");
    assert.match(String(pick.actions.find((a) => a.action === "store_reply")?.params.text), /asking Orange Health to book the urine re-collection at 11:45 am/);
    assert.ok(!pick.actions.some((a) => a.action === "create_task"), "the lab books it; no console task");
    assert.equal(detail(run("2026-10-30T03:10:30Z", [lab("2026-10-30T03:10:00Z", "note", "Ok done")], pick)), "urine re-collection booked for 11:45 am");
    assert.match(detail(run("2026-10-30T03:10:30Z", [lab("2026-10-30T03:10:00Z", "patient_unavailable", "11:45 not available, can do 1:15 pm")], pick)), /the time asked isn't possible; the lab offers 1:15 pm/);
    // "11:45 works" with no id, linked to the open slot request: still a pick, not "your request is with the lab".
    const bare = run("2026-10-30T03:00:30Z", [{ kind: "store_message", at: at("2026-10-30T03:00:00Z"), actor: "STORE", payload: { intent: "other", text: "11:45 works", messageId: "m-b", waMsgId: "w-b", thread: { kind: "slot", waitingOn: "LAB", openedAt: "2026-10-30T02:45:00.000Z" } } }], slots);
    assert.ok(bare.actions.some((a) => a.idemKey.endsWith(":recollect-pick")), bare.actions.map((a) => a.idemKey).join(","));
    // A report delivered without the urine: the loop still runs, the order is not closed.
    const delivered = step({ now: at("2026-10-30T02:49:00Z"), order: { ...o, orderStatus: "REPORT_DELIVERED" }, journey: null, checkpoints: [], events: [lab("2026-10-30T02:48:00Z", "note", "Slots: 10:15 am, 11:45 am.")] as never, sop: SOP_A, labTier: "A", timeZone: IST, openRecollect: "urine" });
    assert.equal(delivered.journey.closedAt, null);
    assert.match(detail(delivered), /^urine re-collection slots: 10:15 am, 11:45 am/);
    assert.notEqual(step({ now: at("2026-10-30T02:49:00Z"), order: { ...o, orderStatus: "REPORT_DELIVERED" }, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST }).journey.closedAt, null);
    // #94834: "scheduled at 10:45 as 10:45 slot has been moved off. Hence scheduled at 11:45" — 11:45, never the screenshot's 10:45.
    const moved = run("2026-10-30T04:26:00Z", [lab("2026-10-30T04:25:00Z", "new_appointment_time", "11:45 am")].map((e) => ({ ...e, payload: { ...e.payload, fullText: "The appointment has been scheduled at 10:45 as 10:45 slot has been moved off. Hence scheduled at 11:45 kindly inform\n[screenshot] Recollection scheduled. Slots: 10:45 am." } })), pick);
    assert.equal(detail(moved), "urine re-collection scheduled for 11:45 am");
    // #94545: "The sample has been collected … Time: 10:45 am" in answer to our team's ask — the store hears it now.
    assert.equal(detail(run("2026-10-30T05:20:00Z", [lab("2026-10-30T05:19:00Z", "sample_collected", "BLR6372852 The sample has been collected. Day: Today, 30th October 2026 Time: 10:45 am")], pick)), "Urine sample collected (10:45 am)");
    // "MUM6367190-Blood sample collected here" is the morning's blood, not the urine.
    assert.ok(!run("2026-10-30T05:20:00Z", [lab("2026-10-30T05:19:00Z", "sample_collected", "MUM6367190-Blood sample collected here.")], pick).actions.some((a) => a.action === "store_alert"));
    // A report question with a time is not a pick.
    const rep = run("2026-10-30T03:00:30Z", [{ kind: "store_message", at: at("2026-10-30T03:00:00Z"), actor: "STORE", payload: { intent: "status", text: "95568 report by 5 pm?", messageId: "m-r", waMsgId: "w-r" } }], slots);
    assert.ok(!rep.actions.some((a) => a.idemKey.endsWith(":recollect-pick")));
  });

  it("'urine samples not collected' read as a status question is still a re-collection, never 'sample collected'", () => {
    const o = order({ orderStatus: "SAMPLE_COLLECTED", labRef: "BLR6366831", appointmentTime: at("2026-10-25T04:45:00Z") });
    const msg = { kind: "store_message", at: at("2026-10-25T05:00:00Z"), actor: "STORE", payload: { intent: "status", text: "94178 - urine samples not collected\nlet us know the slots available today", messageId: "m-u", waMsgId: "w6" } };
    const r = wake(o, at("2026-10-25T05:01:00Z"), undefined, { events: [msg] as never });
    const reply = String(r.actions.find((a) => a.action === "store_reply")?.params.text);
    assert.ok(reply.includes("urine sample pending"), reply);
    assert.ok(!/Report expected/.test(reply));
    assert.ok(r.actions.some((a) => a.action === "ask" && String((a.params.line as { note: string }).note) === "urine pending"));
  });
  it("a store asking for slots gets the lab's usual hours when known", () => {
    const o = order();
    const msg = { kind: "store_message", at: at("2026-10-20T10:00:00Z"), actor: "STORE", payload: { intent: "slot", text: "slots please", messageId: "m-slot", waMsgId: "w9" } };
    const r = wake(o, at("2026-10-20T10:01:00Z"), undefined, { events: [msg] as never, slotSummary: "Lab usually collects between 6 am and 11 am (most bookings 7 am–8 am)" } as never);
    const reply = r.actions.find((a) => a.action === "store_reply");
    assert.ok(String(reply?.params.text).includes("usually collects between 6 am and 11 am"));
  });
  it("at 20:30 the evening before an early visit with no phlebo named, the store is warned once", () => {
    const o = order({ appointmentTime: at("2026-10-21T00:30:00Z") }); // 6:00 am IST
    const r1 = wake(o, at("2026-10-20T15:05:00Z")); // 20:35 IST
    assert.ok(r1.actions.some((a) => a.action === "store_warning"));
    const r2 = wake(o, at("2026-10-20T15:20:00Z"), r1);
    const key = (r: StepOutput) => r.actions.find((a) => a.action === "store_warning")?.idemKey;
    assert.equal(key(r2), key(r1)); // the same key every evening wake: the guard records it once
    assert.ok(!wake(o, at("2026-10-20T16:10:00Z"), r2).actions.some((a) => a.action === "store_warning")); // not after 21:00
  });
  it("API lab: the console moved around the visit — no WhatsApp ask; quiet console — ask", () => {
    const slotAt = at("2026-10-26T00:30:00Z"); // 6:00 am IST
    const live = order({ labId: 4, appointmentTime: slotAt, orderStatus: "PATIENT_VISITED", statusUpdatedAt: at("2026-10-26T00:35:00Z") });
    const r1 = step({ now: at("2026-10-26T01:40:00Z"), order: live, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    assert.ok(!r1.actions.some((a) => a.desk === "LAB" && a.action === "ask"), JSON.stringify(acts(r1)));
    const quiet = order({ labId: 4, appointmentTime: at("2026-10-26T04:30:00Z"), orderStatus: "ORDER_SCHEDULED", statusUpdatedAt: at("2026-10-24T10:00:00Z") }); // 10:00 am IST
    const r2 = step({ now: at("2026-10-26T04:05:00Z"), order: quiet, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    assert.ok(r2.actions.some((a) => a.desk === "LAB" && a.action === "ask"), JSON.stringify(acts(r2)));
  });
  it("the console says patient missed: the store is told, with LabStack's reason, and asks are withdrawn", () => {
    const slotAt = at("2026-10-26T00:30:00Z");
    const o1 = order({ labId: 4, appointmentTime: slotAt, orderStatus: "ORDER_SCHEDULED", statusUpdatedAt: at("2026-10-25T10:00:00Z") });
    const r1 = step({ now: at("2026-10-26T00:00:00Z"), order: o1, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    const o2 = { ...o1, orderStatus: "PATIENT_MISSED", statusUpdatedAt: at("2026-10-26T01:37:00Z"), statusNote: "RNR - customer did not respond" };
    const r2 = step({ now: at("2026-10-26T01:38:00Z"), order: o2, journey: r1.journey, checkpoints: r1.checkpoints, events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    const alert = r2.actions.find((a) => a.action === "store_alert");
    assert.match(String(alert?.params.detail), /patient missed — RNR - customer did not respond/);
  });
  it("a pre-visit checkpoint still open long after the visit: the lab is asked in its group, then a person is told (28 Oct 2026)", () => {
    const o = order({ appointmentTime: at("2026-10-19T02:30:00Z"), orderStatus: "ORDER_SCHEDULED" });
    const r1 = wake(o, at("2026-10-24T13:45:00Z"));
    assert.deepEqual(acts(r1), ["ask"]);
    const r3 = wake(o, at("2026-10-24T14:20:00Z"), r1);
    assert.deepEqual(acts(r3), ["create_task"]);
    assert.equal(r3.actions[0].params.cause, "VISIT_PASSED_NO_UPDATE");
    assert.match(String(r3.actions[0].params.action), /^Call .* about #/);
    const r4 = wake(o, at("2026-10-24T15:45:00Z"), r3);
    assert.deepEqual(acts(r4), []);
  });
  it("a visit within 90 min makes the ask urgent", () => {
    const o = order();
    const r = wake(o, at("2026-10-21T01:00:00Z"));
    assert.equal(r.actions[0].params.urgent, true);
  });
  it("a lab's answer holds the ladder; a promise with a time moves the due time, and a broken promise counts", () => {
    const o = order();
    const r1 = wake(o, at("2026-10-21T00:10:00Z"));
    // Lab replies "phlebo reaching by 7:45" → promise on phlebo_reached; and "assigned Ramesh" answers phlebo_assigned.
    const r2 = wake(o, at("2026-10-21T00:15:00Z"), r1, { events: [
      { kind: "fact", at: at("2026-10-21T00:14:00Z"), actor: "LAB", payload: { kind: "phlebo_name", value: "Ramesh", confidence: 0.8, source: "lab_reply", attributedBy: "REPLY_TO", factId: "f1" } },
    ] });
    assert.equal(r2.actions.length, 0, "answered: no reminder while the hold lasts");
    assert.ok(r2.journey.attempts.phlebo_assigned.answeredAt);
    // Later the console shows the phlebo; now the lab promises the ETA.
    const assigned = order({ orderStatus: "PHLEBO_ASSIGNED", phleboName: "Ramesh", statusUpdatedAt: at("2026-10-21T00:30:00Z") });
    const r3 = wake(assigned, at("2026-10-21T02:20:00Z"), r2, { events: [
      { kind: "fact", at: at("2026-10-21T02:18:00Z"), actor: "LAB", payload: { kind: "eta", value: "reaching by 8:15 am", confidence: 0.9, source: "lab_reply", attributedBy: "REPLY_TO", factId: "f2" } },
    ] });
    const reached = r3.checkpoints.find((c) => c.name === "phlebo_reached")!;
    assert.equal(reached.dueSource, "PROMISE");
    assert.equal(reached.dueAt.toISOString(), "2026-10-21T03:00:00.000Z"); // 8:15 IST + 15 min grace
    assert.equal(r3.newEvents.find((e) => e.kind === "promise")?.payload.kind, "eta");
    assert.equal(r3.journey.health, "ON_TRACK");
    // 8:31 IST: nothing collected, promise broken.
    const r4 = wake(assigned, at("2026-10-21T03:01:00Z"), r3);
    assert.equal(r4.journey.brokenPromises, 1);
    assert.equal(r4.newEvents.find((e) => e.kind === "promise_broken")?.payload.checkpoint, "phlebo_reached");
    assert.equal(r4.journey.health, "BREACHED");
  });
});

describe("evidence and hand-offs", () => {
  it("a confident 'collected' reply proposes a status write; a weak one goes to review", () => {
    const o = order({ orderStatus: "PHLEBO_ASSIGNED", phleboName: "R" });
    const r1 = wake(o, at("2026-10-21T02:00:00Z"));
    const strong = wake(o, at("2026-10-21T02:30:00Z"), r1, { events: [{ kind: "fact", at: at("2026-10-21T02:29:00Z"), actor: "LAB", payload: { kind: "sample_collected", value: "1 collected", confidence: 0.9, source: "lab_reply", attributedBy: "REPLY_TO", factId: "f3" } }] });
    const write = strong.actions.find((a) => a.action === "status_write")!;
    assert.equal(write.params.to, "SAMPLE_COLLECTED");
    assert.equal(write.params.meetsBar, true);
    const weak = wake(o, at("2026-10-21T02:30:00Z"), r1, { events: [{ kind: "fact", at: at("2026-10-21T02:29:00Z"), actor: "LAB", payload: { kind: "sample_collected", value: "done", confidence: 0.6, source: "lab_reply", attributedBy: "ONLY_OPEN", factId: "f4" } }] });
    assert.equal(weak.actions.find((a) => a.action === "status_write")!.params.meetsBar, false);
  });
  it("patient unreachable alerts the store; a report-shared reply creates an upload task", () => {
    const o = order({ orderStatus: "PHLEBO_ASSIGNED", phleboName: "R" });
    const r1 = wake(o, at("2026-10-21T02:00:00Z"));
    const out = wake(o, at("2026-10-21T02:30:00Z"), r1, { events: [
      { kind: "fact", at: at("2026-10-21T02:29:00Z"), actor: "LAB", payload: { kind: "patient_unavailable", value: "phone switched off", confidence: 0.9, source: "lab_reply", attributedBy: "REPLY_TO", factId: "f5" } },
      { kind: "fact", at: at("2026-10-21T02:29:30Z"), actor: "LAB", payload: { kind: "report_shared", value: "report shared on portal", confidence: 0.8, source: "lab_reply", attributedBy: "REPLY_TO", factId: "f6" } },
    ] });
    assert.ok(out.actions.some((a) => a.action === "store_alert" && a.desk === "STORE"));
    assert.ok(out.actions.some((a) => a.action === "create_task" && a.params.taskType === "AGENT_REPORT_UPLOAD"));
  });
});

describe("the store desk", () => {
  const msg = (intent: string, text: string, at_: string) => ({ kind: "store_message", at: at(at_), actor: "STORE", payload: { intent, text, messageId: `m-${intent}`, waMsgId: "w1" } });
  it("answers a status question from the console when it knows", () => {
    const o = order({ orderStatus: "SAMPLE_COLLECTED", statusUpdatedAt: at("2026-10-21T02:20:00Z") });
    const r1 = wake(o, at("2026-10-21T02:21:00Z"));
    const out = wake(o, at("2026-10-21T04:00:00Z"), r1, { events: [msg("status", "92288 status?", "2026-10-21T03:59:00Z")] });
    const reply = out.actions.find((a) => a.action === "store_reply")!;
    assert.equal(reply.params.template, "STORE_STATUS_ANSWER");
    assert.match(String(reply.params.statusLine), /sample collected/);
  });
  it("says 'checking' and chases the lab when it does not know", () => {
    const o = order({ orderStatus: "PHLEBO_ASSIGNED", phleboName: "R" });
    const r1 = wake(o, at("2026-10-21T01:00:00Z"));
    const out = wake(o, at("2026-10-21T03:00:00Z"), r1, { events: [msg("status", "92288 collected?", "2026-10-21T02:59:00Z")] });
    assert.ok(out.actions.some((a) => a.action === "store_reply" && a.params.template === "STORE_CHECKING"));
    assert.ok(out.actions.some((a) => a.action === "ask" && a.params.forStore === true && a.params.urgent === true));
  });
  it("a reschedule request is acknowledged and becomes a task with the slot to verify", () => {
    const o = order();
    const r1 = wake(o, at("2026-10-20T12:00:00Z"));
    const out = wake(o, at("2026-10-20T12:10:00Z"), r1, { events: [msg("reschedule", "91031 kindly reschedule for tomorrow 8 am and confirm", "2026-10-20T12:09:00Z")] });
    assert.ok(out.actions.some((a) => a.action === "ack"));
    const task = out.actions.find((a) => a.action === "create_task")!;
    assert.equal(task.params.taskType, "AGENT_RESCHEDULE");
    assert.equal((task.params.verify as { kind: string }).kind, "slot_equals");
    assert.ok(out.journey.subStates.includes("change_pending"));
  });
});

describe("the console moving", () => {
  it("a move the store asked for is never echoed back; a lab's move waits for the summary unless the SOP says immediate (29 Oct 2026)", () => {
    const o = order({ appointmentTime: at("2026-10-28T04:30:00Z") });
    const msg = [{ kind: "store_message", at: at("2026-10-28T09:46:00Z"), actor: "STORE", payload: { intent: "reschedule", text: "94301 - Kindly reschedule for tomorrow 9am", messageId: "m-mv", waMsgId: "w-mv" } }];
    const asked = wake(o, at("2026-10-28T09:46:00Z"), undefined, { events: msg as never, sop: SOP_IMMEDIATE } as never);
    assert.ok(asked.journey.subStates.includes("change_pending"));
    const moved = order({ orderStatus: "RESCHEDULED", appointmentTime: at("2026-10-29T03:30:00Z"), statusUpdatedAt: at("2026-10-28T09:50:00Z"), statusNote: "Patient unavailable" });
    // Store asked: nothing to the store, whatever the SOP — the team confirms (Plum #95010, #94849).
    const out = wake(moved, at("2026-10-28T09:51:00Z"), asked, { sop: SOP_IMMEDIATE } as never);
    assert.ok(!out.actions.some((a) => a.desk === "STORE" && a.idemKey.startsWith("console-moved:")), out.actions.map((a) => a.idemKey).join(","));
    assert.ok(!out.journey.subStates.includes("change_pending"));
    // Unasked, with the SOP on "immediate": the lab's news, one message.
    const lab = wake(moved, at("2026-10-28T09:51:00Z"), wake(o, at("2026-10-28T09:46:00Z"), undefined, { sop: SOP_IMMEDIATE } as never), { sop: SOP_IMMEDIATE } as never);
    assert.equal(lab.actions.find((a) => a.idemKey.startsWith("console-moved:"))?.params.template, "STORE_LAB_RESCHEDULED");
    // Default SOP ("digest"): nothing now — it is in the next 9 / 12 / 4 summary.
    const quiet = wake(moved, at("2026-10-28T09:51:00Z"), wake(o, at("2026-10-28T09:46:00Z")));
    assert.ok(!quiet.actions.some((a) => a.desk === "STORE"));
  });
  it("after the visit time the lab is asked 'collected?', not 'phlebo on the way?' — which the dispatcher drops (29 Oct 2026)", () => {
    const o = order({ orderStatus: "PHLEBO_ASSIGNED", phleboName: "Ravi", appointmentTime: at("2026-10-21T02:00:00Z") }); // 7:30 am IST
    const r = wake(o, at("2026-10-21T02:50:00Z")); // 8:20 am: phlebo_reached (due 7:45) is the open milestone
    const ask = r.actions.find((a) => a.action === "ask");
    assert.ok(ask, acts(r).join(","));
    assert.equal(ask?.params.intent, "STATUS");
    // Before the visit the pre-visit ask keeps its own intent.
    const early = wake(order({ appointmentTime: at("2026-10-21T02:00:00Z") }), at("2026-10-21T00:10:00Z"));
    assert.equal(early.actions.find((a) => a.action === "ask")?.params.intent, "PHLEBO");
  });
  it("a lab reply saying RNR is never relayed as 'phlebo reaches by' a default time (Orange #95010, 29 Oct 2026)", () => {
    const o = order({ orderStatus: "PHLEBO_STARTED", phleboName: "R", appointmentTime: at("2026-10-29T03:00:00Z") });
    const rnr = { kind: "fact", at: at("2026-10-29T04:03:00Z"), actor: "LAB", payload: { kind: "eta", value: "slots available for today", confidence: 0.7, source: "lab_reply", fullText: "As checked, the order has been marked as RNR (Ring No Response), as the CX did not respond to the call. Additionally, the following slots are available for today. [screenshot] 10:45 am 11:45 am 12:15 pm 01:30 pm" } };
    const r = wake(o, at("2026-10-29T04:04:00Z"), undefined, { events: [rnr] as never });
    assert.ok(!r.actions.some((a) => a.params.template === "STORE_LAB_PROMISE"), r.actions.map((a) => `${a.action}:${a.params.template ?? ""}`).join(","));
    // A lab that does state a time is still relayed.
    const eta = { kind: "fact", at: at("2026-10-29T04:03:00Z"), actor: "LAB", payload: { kind: "eta", value: "phlebo will reach by 10:30 am", confidence: 0.9, source: "lab_reply", fullText: "phlebo will reach by 10:30 am" } };
    const r2 = wake(o, at("2026-10-29T04:04:00Z"), undefined, { events: [eta] as never });
    assert.ok(r2.actions.some((a) => a.params.template === "STORE_LAB_PROMISE"));
    // No time stated: the agent waits on its own timer, the store hears nothing.
    const vague = { kind: "fact", at: at("2026-10-29T04:03:00Z"), actor: "LAB", payload: { kind: "eta", value: "on the way", confidence: 0.8, source: "lab_reply", fullText: "on the way" } };
    assert.ok(!wake(o, at("2026-10-29T04:04:00Z"), undefined, { events: [vague] as never }).actions.some((a) => a.params.template === "STORE_LAB_PROMISE"));
  });
  it("a reschedule recomputes pre-collection checkpoints, resets attempts, withdraws asks and logs due times", () => {
    const o = order();
    const breached = wake(o, at("2026-10-21T00:10:00Z"));
    assert.equal(breached.journey.attempts.phlebo_assigned.n, 1);
    const moved = order({ orderStatus: "RESCHEDULED", appointmentTime: at("2026-10-22T02:00:00Z"), statusUpdatedAt: at("2026-10-21T00:30:00Z") });
    const out = wake(moved, at("2026-10-21T00:31:00Z"), breached);
    assert.ok((out.newEvents[0].payload.changes as string[]).includes("RESCHEDULED"));
    assert.deepEqual(out.journey.attempts, {});
    assert.equal(out.journey.rescheduleCount, 1);
    assert.equal(out.withdraw.length, 1);
    assert.equal(out.withdraw[0].keepForStore, true, "a lab ask the store's question started stays (29 Oct 2026, #93413)");
    assert.equal(out.checkpoints.find((c) => c.name === "phlebo_assigned")?.dueSource, "RESET");
    assert.equal(out.journey.health, "ON_TRACK");
  });
  it("cancelled closes the journey and withdraws everything", () => {
    const o = order();
    const before = wake(o, at("2026-10-21T00:10:00Z"));
    const out = wake(order({ orderStatus: "CANCELED" }), at("2026-10-21T00:40:00Z"), before);
    assert.ok(out.journey.closedAt);
    // The ops group hears a lab's cancellation at once; the store in the next summary (29 Oct 2026); the lab is asked nothing.
    assert.deepEqual(out.actions.map((a) => a.action).sort(), ["ops_post"]);
    const immediate = wake(order({ orderStatus: "CANCELED" }), at("2026-10-21T00:40:00Z"), wake(o, at("2026-10-21T00:10:00Z"), undefined, { sop: SOP_IMMEDIATE } as never), { sop: SOP_IMMEDIATE } as never);
    assert.deepEqual(immediate.actions.map((a) => a.action).sort(), ["ops_post", "store_alert"]);
    assert.equal(out.withdraw[0].reason, "cancelled");
  });
  it("patient missed keeps the journey open, waiting on ops", () => {
    const o = order();
    const before = wake(o, at("2026-10-21T00:10:00Z"));
    const out = wake(order({ orderStatus: "PATIENT_MISSED" }), at("2026-10-21T03:00:00Z"), before);
    assert.equal(out.journey.closedAt, null);
    assert.equal(out.journey.waitingFor?.from, "OPS");
  });
});

describe("risk and warnings", () => {
  it("an unconfirmed order with a silent lab the evening before is high risk and warns the store", () => {
    const o = order({ orderStatus: "CREATED", appointmentTime: at("2026-10-21T02:30:00Z") }); // 8:00 am tomorrow
    const out = wake(o, at("2026-10-20T13:30:00Z"), undefined, { labSilentHours: 5 }); // 7 pm IST
    assert.equal(out.risk?.level, "HIGH");
    assert.ok(out.actions.some((a) => a.action === "store_warning" && a.desk === "STORE"));
  });
  it("no 'at risk' warning at night: it would only wait for morning (26 Oct 2026)", () => {
    const o = order({ orderStatus: "CREATED", appointmentTime: at("2026-10-21T04:30:00Z") }); // 10:00 am tomorrow
    const out = wake(o, at("2026-10-20T17:30:00Z"), undefined, { labSilentHours: 5 }); // 11 pm IST
    assert.equal(out.risk?.level, "HIGH");
    assert.ok(!out.actions.some((a) => a.action === "store_warning"));
  });
});

describe("people", () => {
  it("a take-over pauses the agent for 2 h, then it resumes", () => {
    const o = order();
    const before = wake(o, at("2026-10-20T23:00:00Z"));
    const taken = wake(o, at("2026-10-21T00:10:00Z"), before, { events: [{ kind: "takeover", at: at("2026-10-21T00:05:00Z"), actor: "PERSON:7", payload: { userId: 7 } }] });
    assert.equal(taken.journey.ownerUserId, 7);
    assert.equal(taken.actions.length, 0);
    const resumed = wake(o, at("2026-10-21T02:10:00Z"), taken);
    assert.equal(resumed.journey.ownerUserId, null);
    assert.equal(resumed.actions.length, 1);
  });
});

describe("send windows (§4.15)", () => {
  const ask = SOP_C.asks.phlebo_assigned;
  it("an ask for an early visit goes the evening before, else at 07:00 — never in the night, urgent or not", () => {
    const due = at("2026-10-20T23:00:00Z"); // 4:30 am IST on 21 Oct
    // Known the afternoon before: asked at 20:00 the evening before.
    const e = sendWindow(at("2026-10-20T10:00:00Z"), due, SOP_C, ask, true, false, IST);
    assert.equal(e.from.toISOString(), "2026-10-20T14:30:00.000Z"); // 20:00 IST, 20 Oct
    // Known only at 01:30 IST: waits for 07:00 (the visit at 04:30 is then past; the step turns it into a task).
    const w = sendWindow(at("2026-10-20T20:00:00Z"), due, SOP_C, ask, true, false, IST);
    assert.equal(w.from.toISOString(), "2026-10-21T01:30:00.000Z"); // 07:00 IST
    const u = sendWindow(at("2026-10-20T22:50:00Z"), due, SOP_C, ask, true, true, IST);
    assert.equal(u.from.toISOString(), "2026-10-21T01:30:00.000Z"); // urgent at 04:20 IST still waits for 07:00
  });
  it("an ask not tied to a slot waits for working hours", () => {
    const w = sendWindow(at("2026-10-20T16:00:00Z"), at("2026-10-20T16:00:00Z"), SOP_C, SOP_C.asks.report_delivered, false, false, IST); // 21:30 IST
    assert.equal(w.from.toISOString(), "2026-10-21T03:00:00.000Z"); // 08:30 IST next day
  });
});

describe("fingerprints", () => {
  it("change only on the fields that matter", () => {
    const o = order();
    assert.equal(fingerprint(o), fingerprint({ ...o, patientName: "Someone else" }));
    assert.notEqual(fingerprint(o), fingerprint({ ...o, phleboName: "R" }));
    assert.deepEqual(classifyChange(o, { ...o, labId: 2, orderStatus: "CREATED" }), ["REROUTED", "STATUS_PROGRESS"]);
  });
});

describe("what the store is told unprompted (Plum readiness, 26 Oct 2026)", () => {
  const alert = (template: string, params: Record<string, unknown> = {}): ProposedAction =>
    ({ desk: "STORE", action: "store_alert", params: { template, orderId: 90001, storeId: 6, at: "2026-10-25T05:00:00.000Z", ...params }, reason: "r", idemKey: `${template}:${JSON.stringify(params)}` }) as ProposedAction;
  const templates = (xs: ProposedAction[]) => xs.filter((a) => a.action === "store_alert").map((a) => a.params.template);

  it("one lab message, one alert: the strongest of what it said", () => {
    const out = curateStoreAlerts([alert("STORE_LAB_PROMISE", { fact: "promise", text: "sample collected by 2:38 pm" }), alert("STORE_LAB_RESCHEDULED", { fact: "new_appointment_time", detail: "28th Oct 9 am" })]);
    assert.deepEqual(templates(out), ["STORE_LAB_RESCHEDULED"]);
    const report = curateStoreAlerts([alert("STORE_LAB_PROMISE", { fact: "promise", text: "report delivered by 1:51 pm" }), alert("STORE_REPORT_SHARED", { fact: "report_shared", detail: "shared" })]);
    assert.deepEqual(templates(report), ["STORE_REPORT_SHARED"]);
  });
  it("the same alert twice from one message is sent once", () => {
    const out = curateStoreAlerts([alert("STORE_PATIENT_UNREACHABLE", { fact: "patient_unavailable", detail: "RNR" }), alert("STORE_PATIENT_UNREACHABLE", { fact: "patient_unavailable", detail: "no response" })]);
    assert.equal(out.length, 1);
  });
  it("alerts from different lab messages all go", () => {
    const out = curateStoreAlerts([alert("STORE_COLLECTED", { fact: "sample_collected" }), alert("STORE_PATIENT_UNREACHABLE", { fact: "patient_unavailable", detail: "RNR", at: "2026-10-25T06:00:00.000Z" })]);
    assert.equal(out.length, 2);
  });
  it("a sample left behind is not 'customer not reachable'", () => {
    const [a] = curateStoreAlerts([alert("STORE_PATIENT_UNREACHABLE", { fact: "patient_unavailable", detail: "urine sample not collected" })]);
    assert.equal(a.params.template, "STORE_SAMPLE_OWED");
    assert.equal(a.params.detail, "urine sample not collected");
  });
  it("an age mismatch is a detail to check, not 'the lab cannot do this one'", () => {
    const [a] = curateStoreAlerts([alert("STORE_LAB_CANNOT", { fact: "cannot_fulfil", detail: "Age mismatch in report (expected: 46, found: 26)" })]);
    assert.equal(a.params.template, "STORE_LAB_DATA_CHECK");
    const [b] = curateStoreAlerts([alert("STORE_LAB_CANNOT", { fact: "cannot_fulfil", detail: "home collection not possible due to long distance" })]);
    assert.equal(b.params.template, "STORE_LAB_CANNOT");
  });
  it("a customer's request is not 'the lab has rescheduled'", () => {
    assert.equal(curateStoreAlerts([alert("STORE_LAB_RESCHEDULED", { fact: "new_appointment_time", detail: "please reschedule after 8 am" })]).length, 0);
    assert.equal(curateStoreAlerts([alert("STORE_LAB_RESCHEDULED", { fact: "new_appointment_time", detail: "rescheduled" })]).length, 0); // no time
    assert.equal(curateStoreAlerts([alert("STORE_LAB_RESCHEDULED", { fact: "new_appointment_time", detail: "Tomorrow, 27th October, 11:45 am" })]).length, 1);
  });
  it("a change the customer made through the store's API is not news to the store", () => {
    assert.equal(curateStoreAlerts([alert("STORE_LAB_RESCHEDULED", { fact: "console_rescheduled", detail: "now Thu, 29 Oct, 9:00 am — Customer requested cancellation through API" })]).length, 0);
    assert.equal(curateStoreAlerts([alert("STORE_PATIENT_UNREACHABLE", { fact: "console_patient_missed", detail: "the lab marked the patient missed — Customer requested reschedule through API" })]).length, 0);
    assert.equal(curateStoreAlerts([alert("STORE_LAB_RESCHEDULED", { fact: "console_rescheduled", detail: "now Tue, 27 Oct, 9:00 am" })]).length, 1);
  });
  it("other actions pass through untouched", () => {
    const reply = { desk: "STORE", action: "store_reply", params: { text: "x" }, reason: "r", idemKey: "k" } as ProposedAction;
    assert.deepEqual(curateStoreAlerts([reply]), [reply]);
  });
});

describe("the time a store asked for (26 Oct 2026)", () => {
  const at = new Date("2026-10-26T02:48:00Z"); // 8:18 am IST
  const appt = new Date("2026-10-26T00:30:00Z"); // 6:00 am IST today
  const ist = (d: Date | null) => d && d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", hour: "numeric", minute: "2-digit" });
  it("'tomorrow same slot' is the current visit time, tomorrow — not 10 am", () => {
    assert.equal(ist(requestedTime("94188 - reschedule to tomorrow same slot", at, appt, "Asia/Kolkata")), ist(new Date("2026-10-27T00:30:00Z")));
  });
  it("a day without a time is no time", () => {
    assert.equal(requestedTime("94188 - please reschedule to tomorrow", at, appt, "Asia/Kolkata"), null);
  });
  it("a written time is read", () => {
    assert.equal(ist(requestedTime("93312 - please reschedule to tomorrow at 8 am", at, appt, "Asia/Kolkata")), ist(new Date("2026-10-27T02:30:00Z")));
    assert.equal(ist(requestedTime("94103 - Please schedule urine sample collection at 10:45 am", at, appt, "Asia/Kolkata")), ist(new Date("2026-10-26T05:15:00Z")));
  });
});

describe("the lab cancelled (27 Oct 2026)", () => {
  const before = order({ orderStatus: "ORDER_SCHEDULED", appointmentTime: at("2026-10-27T02:30:00Z") });
  it("the store hears it with the reason (immediate SOP); the ops group hears it when the area is non-serviceable", () => {
    const r1 = wake(before, at("2026-10-26T04:00:00Z"), undefined, { sop: SOP_IMMEDIATE } as never);
    const cancelled = { ...before, orderStatus: "CANCELLED", statusNote: "NSA (Non-Serviceable Area)", statusUpdatedAt: at("2026-10-26T05:00:00Z") };
    const r2 = wake(cancelled, at("2026-10-26T05:01:00Z"), r1, { sop: SOP_IMMEDIATE } as never);
    const alert = r2.actions.find((a) => a.action === "store_alert");
    assert.equal(alert?.params.template, "STORE_LAB_CANCELLED");
    assert.match(String(alert?.params.detail), /Non-Serviceable/);
    const ops = r2.actions.find((a) => a.action === "ops_post");
    assert.ok(ops, "ops post expected");
    assert.match(String(ops?.params.text), /non-serviceable/);
  });
  it("cancelled after the sample was taken: ops hears it needs a new order id", () => {
    const collected = { ...before, orderStatus: "SAMPLE_COLLECTED" };
    const r1 = wake(collected, at("2026-10-26T04:00:00Z"));
    const r2 = wake({ ...collected, orderStatus: "CANCELLED", statusNote: "cancellation requested via chat", statusUpdatedAt: at("2026-10-26T05:00:00Z") }, at("2026-10-26T05:01:00Z"), r1);
    assert.match(String(r2.actions.find((a) => a.action === "ops_post")?.params.text), /already collected/);
  });
  it("a cancellation the customer made through the store's API reaches neither", () => {
    const r1 = wake(before, at("2026-10-26T04:00:00Z"));
    const r2 = wake({ ...before, orderStatus: "CANCELLED", statusNote: "Customer requested cancellation through API", statusUpdatedAt: at("2026-10-26T05:00:00Z") }, at("2026-10-26T05:01:00Z"), r1);
    assert.ok(!r2.actions.some((a) => a.action === "store_alert" || a.action === "ops_post"));
  });
});

describe("the console answers only while it keeps updating (27 Oct 2026)", () => {
  it("an API lab's update around the visit counts for 90 minutes, then the lab is asked again", () => {
    const o = order({ orderStatus: "PHLEBO_ASSIGNED", appointmentTime: at("2026-10-27T02:30:00Z"), statusUpdatedAt: at("2026-10-27T02:20:00Z") }); // visit 8:00, updated 7:50
    assert.equal(consoleIsLive(o, "A", at("2026-10-27T03:00:00Z")), true);  // 8:30
    assert.equal(consoleIsLive(o, "A", at("2026-10-27T04:30:00Z")), false); // 10:00: quiet for over 90 min
    assert.equal(consoleIsLive(o, "C", at("2026-10-27T03:00:00Z")), false); // manual labs never
  });
  it("each API lab is asked 'collected?' at its own pace: Orange +20, Thyrocare +45, Redcliffe +90 (30 Oct 2026)", () => {
    const visit = at("2026-10-30T02:30:00Z"); // 8:00
    const asked = (labId: number, minutesAfter: number) => {
      const o = order({ labId, orderStatus: "PHLEBO_ASSIGNED", appointmentTime: visit, statusUpdatedAt: at("2026-10-30T02:00:00Z"), phleboName: "R" });
      const sop = resolveParams(LAB_SOP_V1, { labTier: "A", labId });
      const r0 = step({ now: at("2026-10-30T02:00:00Z"), order: o, journey: null, checkpoints: [], events: [], sop, labTier: "A", timeZone: IST });
      const r = step({ now: new Date(visit.getTime() + minutesAfter * 60_000), order: o, journey: r0.journey, checkpoints: r0.checkpoints, events: [], sop, labTier: "A", timeZone: IST });
      return r.actions.some((a) => a.desk === "LAB" && (a.action === "ask" || a.action === "reminder"));
    };
    assert.equal(asked(4, 15), false); assert.equal(asked(4, 21), true);   // Orange Bangalore
    // From 28 Nov 2026 nothing collected 30 min after the slot is "likely late" (SOP likelyLate) at every
    // lab: Thyrocare and Redcliffe are asked then, not at +45 and +90.
    assert.equal(asked(14, 25), false); assert.equal(asked(14, 31), true); // Thyrocare
    assert.equal(asked(2, 25), false); assert.equal(asked(2, 31), true);   // Redcliffe
  });
  it("half an hour after the visit, only an update since the visit counts (30 Oct 2026, Orange #94868: asked at 9:25 for an 8:00 visit)", () => {
    const o = order({ orderStatus: "PHLEBO_STARTED", appointmentTime: at("2026-10-30T02:30:00Z"), statusUpdatedAt: at("2026-10-30T02:20:00Z") }); // visit 8:00, "phlebo started" 7:50
    assert.equal(consoleIsLive(o, "A", at("2026-10-30T02:55:00Z")), true);  // 8:25
    assert.equal(consoleIsLive(o, "A", at("2026-10-30T03:01:00Z")), false); // 8:31: nothing since the visit — ask
    assert.equal(consoleIsLive({ ...o, orderStatus: "PATIENT_MISSED", statusUpdatedAt: at("2026-10-30T02:45:00Z") }, "A", at("2026-10-30T03:01:00Z")), true); // 8:15 update answers it
    // The order is woken at 8:31 rather than at the end of the 90 minutes, and the lab is asked then.
    const r = step({ now: at("2026-10-30T02:40:00Z"), order: o, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    assert.ok(r.journey.nextCheckAt && r.journey.nextCheckAt.getTime() <= at("2026-10-30T03:01:00Z").getTime(), String(r.journey.nextCheckAt));
    const later = step({ now: at("2026-10-30T03:02:00Z"), order: o, journey: r.journey, checkpoints: r.checkpoints, events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    assert.ok(later.actions.some((a) => a.desk === "LAB" && a.action === "ask"), later.actions.map((a) => `${a.action}:${a.reason}`).join(" | "));
  });
  it("a store reporting a no-show gets the lab asked at once, whatever the console shows", () => {
    const o = order({ orderStatus: "PHLEBO_ASSIGNED", appointmentTime: at("2026-10-27T01:30:00Z"), statusUpdatedAt: at("2026-10-27T01:55:00Z"), phleboName: "Ramesh" }); // visit 7:00, updated 7:25
    const msg = { kind: "store_message", at: at("2026-10-27T02:09:00Z"), actor: "STORE", payload: { intent: "status", text: "94669 - phlebo no show", messageId: "m-ns", waMsgId: "w-ns" } };
    const r = wake(o, at("2026-10-27T02:10:00Z"), undefined, { events: [msg], labTier: "A" } as never);
    const ask = r.actions.find((a) => a.action === "ask");
    assert.ok(ask, "the lab is asked");
    assert.match(String((ask?.params.line as { note: string }).note), /phlebo no show/);
    assert.equal(ask?.params.urgent, true);
    assert.equal(r.actions.find((a) => a.action === "store_reply")?.params.template, "STORE_CHECKING");
  });
  it("when the console already says the patient was missed, that is the answer — no ask", () => {
    const o = order({ orderStatus: "PATIENT_MISSED", appointmentTime: at("2026-10-27T01:30:00Z"), statusUpdatedAt: at("2026-10-27T01:55:00Z"), statusNote: "RNR" });
    const msg = { kind: "store_message", at: at("2026-10-27T02:09:00Z"), actor: "STORE", payload: { intent: "status", text: "94669 - phlebo no show", messageId: "m-ns2", waMsgId: "w-ns2" } };
    const r = wake(o, at("2026-10-27T02:10:00Z"), undefined, { events: [msg], labTier: "A" } as never);
    assert.ok(!r.actions.some((a) => a.action === "ask"));
    assert.match(String(r.actions.find((a) => a.action === "store_reply")?.params.statusLine ?? ""), /missed/);
  });
});

describe("the console settles queued asks (27 Oct 2026)", () => {
  it("a checkpoint met since the last wake withdraws its ask and any escalation", () => {
    const o = order({ orderStatus: "ORDER_SCHEDULED", appointmentTime: at("2026-10-27T01:15:00Z") }); // 6:45 am
    const r1 = wake(o, at("2026-10-26T14:30:00Z"), undefined, { labTier: "A" } as never);
    const r2 = wake({ ...o, orderStatus: "PHLEBO_STARTED", phleboName: "Chandra", statusUpdatedAt: at("2026-10-26T23:37:00Z") }, at("2026-10-26T23:40:00Z"), r1, { labTier: "A" } as never);
    const w = r2.withdraw.find((x) => x.reason.includes("met (console)"));
    assert.ok(w, "a withdraw for the met checkpoint");
    assert.ok(w!.asks?.includes("ESCALATION"));
  });
  it("an API lab's pre-visit ladder stops at the reminder — no manager escalation before the visit", () => {
    const o = order({ orderStatus: "ORDER_SCHEDULED", appointmentTime: at("2026-10-27T02:30:00Z") }); // 8:00 am
    let prev = wake(o, at("2026-10-26T14:30:00Z"), undefined, { labTier: "A", labSilentHours: 0 } as never);
    const rungs: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const t = new Date(Date.parse("2026-10-27T00:00:00Z") + i * 40 * 60_000); // 5:30 am onwards, every 40 min
      const r = wake({ ...o, statusUpdatedAt: null }, t, prev, { labTier: "A", labSilentHours: 0 } as never);
      rungs.push(...r.actions.filter((a) => ["ask", "reminder", "manager_whatsapp", "create_task", "stuck"].includes(a.action)).map((a) => a.action));
      prev = r;
    }
    assert.ok(!rungs.includes("manager_whatsapp") && !rungs.includes("stuck"), `rungs before the visit: ${rungs.join(",")}`);
  });
});

describe("a visit that passed with the console quiet is asked about now (27 Oct 2026)", () => {
  it("after the visit, the ask is 'collected?' and urgent, not slot-bound — an ETA ask would be dropped at send time", () => {
    const o = order({ orderStatus: "PHLEBO_STARTED", phleboName: "Nakul", appointmentTime: at("2026-10-27T02:30:00Z"), statusUpdatedAt: at("2026-10-27T01:39:00Z") }); // 8:00 visit, started 7:09
    const r = wake(o, at("2026-10-27T04:21:00Z"), undefined, { labTier: "A" } as never); // 9:51
    const ask = r.actions.find((a) => a.action === "ask" && a.params.intent === "STATUS");
    assert.ok(ask, "a status ask");
    assert.equal(ask?.params.urgent, true);
  });
  it("a report chase stays on its slots", () => {
    const o = order({ orderStatus: "SAMPLE_DELIVERED", appointmentTime: at("2026-10-25T02:30:00Z"), statusUpdatedAt: at("2026-10-25T03:00:00Z") });
    const r = wake(o, at("2026-10-27T04:21:00Z"), undefined, { labTier: "C" } as never);
    const ask = r.actions.find((a) => a.action === "ask" && a.params.intent === "REPORT");
    assert.ok(ask, "a report ask");
    assert.equal(ask?.params.urgent, false);
  });
});

describe("a manual lab is asked again every day until the console moves (27 Oct 2026)", () => {
  it("after the visit-passed task, a daily STATUS re-ask; not twice in a day", () => {
    const o = order({ orderStatus: "ORDER_SCHEDULED", appointmentTime: at("2026-10-24T02:30:00Z") }); // visit Sat 24 Oct 8:00
    const r0 = wake(o, at("2026-10-24T05:00:00Z"), undefined, { labTier: "C" } as never); // 10:30, visit 2.5 h past → asked (urgent)
    assert.deepEqual(acts(r0), ["ask"]);
    assert.equal(r0.actions[0].params.urgent, true);
    const r1 = wake(o, at("2026-10-24T05:35:00Z"), r0, { labTier: "C" } as never); // no answer → a person
    assert.ok(r1.actions.some((a) => a.action === "create_task"));
    const r2 = wake(o, at("2026-10-25T06:30:00Z"), r1, { labTier: "C" } as never); // next day, a day after the task
    const reask = r2.actions.find((a) => a.action === "ask" && String(a.idemKey).startsWith("reask:"));
    assert.ok(reask, "a daily re-ask");
    assert.equal(reask?.params.intent, "STATUS");
    assert.equal(reask?.params.urgent, false);
    const r3 = wake(o, at("2026-10-25T09:00:00Z"), r2, { labTier: "C" } as never); // same day, later
    assert.ok(!r3.actions.some((a) => a.action === "ask"), "not twice in a day");
  });

  it("'are the samples collected?' on an order still 'rescheduled' to a time gone by asks the lab, never answers 'rescheduled' (29 Oct 2026, #93413)", () => {
    const o = order({ orderStatus: "RESCHEDULED", appointmentTime: at("2026-10-27T02:30:00Z"), statusUpdatedAt: at("2026-10-26T09:00:00Z"), labName: "Advaith" });
    const msg = { kind: "store_message", at: at("2026-10-29T03:33:00Z"), actor: "STORE", payload: { intent: "status", text: "93413 please check if samples are collected", messageId: "m-st", waMsgId: "w-st" } };
    const r = wake(o, at("2026-10-29T03:33:30Z"), undefined, { events: [msg] as never });
    const reply = r.actions.find((a) => a.action === "store_reply");
    assert.equal(reply?.params.template, "STORE_CHECKING");
    assert.ok(r.actions.some((a) => a.action === "ask" && a.params.forStore === true), "the lab is asked");
    // A move to a time still ahead is the answer.
    const ahead = order({ orderStatus: "RESCHEDULED", appointmentTime: at("2026-10-30T02:30:00Z"), statusUpdatedAt: at("2026-10-29T02:00:00Z") });
    const r2 = wake(ahead, at("2026-10-29T03:33:30Z"), undefined, { events: [msg] as never });
    assert.equal(r2.actions.find((a) => a.action === "store_reply")?.params.template, "STORE_STATUS_ANSWER");
  });
  it("a lab's time is not relayed to the store once the visit moved to another day (29 Oct 2026, #95010)", () => {
    const moved = order({ orderStatus: "RESCHEDULED", appointmentTime: at("2026-10-30T03:30:00Z"), statusUpdatedAt: at("2026-10-29T03:00:00Z") });
    const eta = { kind: "fact", at: at("2026-10-29T04:00:00Z"), actor: "LAB", payload: { kind: "eta", value: "phlebo will reach by 10:45 am", confidence: 0.9, source: "lab_reply", fullText: "phlebo will reach by 10:45 am" } };
    const r = wake(moved, at("2026-10-29T04:01:00Z"), undefined, { events: [eta] as never });
    assert.ok(!r.actions.some((a) => a.params.template === "STORE_LAB_PROMISE"));
    // The same answer on a visit today is relayed.
    const today = order({ appointmentTime: at("2026-10-29T05:00:00Z"), statusUpdatedAt: at("2026-10-28T09:00:00Z") });
    const r2 = wake(today, at("2026-10-29T04:01:00Z"), undefined, { events: [eta] as never });
    assert.ok(r2.actions.some((a) => a.params.template === "STORE_LAB_PROMISE"));
  });

  it("'phlebo on time?' is never asked for a visit hours or a day away, whatever the checkpoint's due time (29 Oct 2026, #95010)", () => {
    const today = order({ phleboName: "B T S", orderStatus: "PHLEBO_ASSIGNED", appointmentTime: at("2026-10-29T03:00:00Z") });
    const r1 = wake(today, at("2026-10-29T03:20:00Z"));
    assert.ok(r1.actions.some((a) => a.action === "ask" && a.params.intent === "STATUS"), "after the visit the question is 'collected?'");
    // The visit is now tomorrow, but the checkpoint kept today's due time (a lab's time from before the move).
    const tomorrow = { ...today, appointmentTime: at("2026-10-30T03:00:00Z") };
    const prev = { ...r1, journey: { ...r1.journey, consoleFingerprint: fingerprint(tomorrow), consoleSnapshot: tomorrow, attempts: {} } };
    const r2 = wake(tomorrow, at("2026-10-29T07:00:00Z"), prev);
    assert.ok(!r2.actions.some((a) => a.action === "ask"), r2.actions.map((a) => `${a.action}:${a.params.intent}`).join(","));
  });

  it("a ladder that ran out before the visit still asks 'collected?' once, half an hour after it (29 Oct 2026, #91771)", () => {
    const o = order({ orderStatus: "RESCHEDULED", appointmentTime: at("2026-10-29T01:30:00Z"), statusUpdatedAt: at("2026-10-28T07:49:00Z") });
    const r0 = wake(o, at("2026-10-28T20:00:00Z"));
    const prev = { ...r0, journey: { ...r0.journey, attempts: { phlebo_assigned: { n: 5, at: "2026-10-28T23:30:00Z" } } } };
    const before = wake(o, at("2026-10-29T01:50:00Z"), prev);
    assert.ok(!before.actions.some((a) => a.action === "ask"), "not before the half hour");
    const r = wake(o, at("2026-10-29T02:05:00Z"), prev);
    const ask = r.actions.find((a) => a.action === "ask");
    assert.equal(ask?.params.intent, "STATUS");
    const again = wake(o, at("2026-10-29T02:20:00Z"), r);
    assert.ok(!again.actions.some((a) => a.action === "ask"), "once");
  });

  it("no ask counted means no gap to wait out (29 Oct 2026, #92602: n 0 with a 9:39 time held a report chase for a day)", () => {
    const o = order({ orderStatus: "SAMPLE_DELIVERED", appointmentTime: at("2026-10-28T02:30:00Z"), statusUpdatedAt: at("2026-10-28T05:15:00Z"), phleboName: "x" });
    const r0 = wake(o, at("2026-10-29T04:09:00Z"));
    const prev = { ...r0, journey: { ...r0.journey, attempts: { report_delivered: { n: 0, at: "2026-10-29T04:09:00.451Z" } } } };
    const r = wake(o, at("2026-10-29T08:40:00Z"), prev);
    assert.ok(r.actions.some((a) => a.action === "ask" && a.params.checkpoint === "report_delivered"));
  });
});

describe("a written date is a day, never an hour (10 Nov 2026, #95454: '18/11' reached Orange as 6 pm)", () => {
  const said = at("2026-11-10T09:39:00Z"); // 3:09 pm IST
  const appt = at("2026-11-11T02:30:00Z"); // 8:00 am IST
  const ist = (d: Date | null) => d?.toLocaleString("en-GB", { timeZone: IST, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }) ?? null;
  it("a date with no time is no time at all; with a time, that time on that day", () => {
    assert.equal(requestedTime("95454 reschedule to 18/11", said, appt, IST), null);
    assert.equal(ist(requestedDay("95454 reschedule to 18/11", said, IST)?.day ?? null), "18/11, 12:00");
    assert.equal(ist(requestedTime("reschedule to 18/11 8 am", said, appt, IST)), "18/11, 08:00");
    assert.equal(ist(requestedTime("please reschedule to 18th at 7:30 am", said, appt, IST)), "18/11, 07:30");
    assert.equal(ist(requestedTime("reschedule to 18 Nov same slot", said, appt, IST)), "18/11, 08:00");
    assert.equal(ist(requestedTime("move to 2/12/26 9 am", said, appt, IST)), "02/12, 09:00");
  });
  it("a time range is not a date, and a day already past is not a request", () => {
    assert.equal(requestedDay("between 10-11 am tomorrow", said, IST), null);
    assert.equal(requestedTime("collected on 05/11 please check", said, appt, IST), null);
  });
  it("the lab is asked for a slot on the day named, not for an invented time", () => {
    const o = order({ labId: 4, appointmentTime: appt, orderStatus: "ORDER_SCHEDULED", statusUpdatedAt: at("2026-11-10T05:00:00Z") });
    const r = step({ now: at("2026-11-10T09:40:00Z"), order: o, journey: null, checkpoints: [], sop: SOP_A, labTier: "A", timeZone: IST,
      events: [{ kind: "store_message", at: said, actor: "STORE", payload: { intent: "reschedule", text: "95454 reschedule to 18/11", messageId: "m1", waMsgId: "w1" } }] });
    const ask = r.actions.find((a) => a.desk === "LAB" && a.params.intent === "RESCHEDULE");
    assert.ok(ask, JSON.stringify(acts(r)));
    assert.match(JSON.stringify(ask!.params), /requested for Wed,? 18 Nov — which slot\?/);
    assert.doesNotMatch(JSON.stringify(ask!.params), /6:00 pm/);
  });
});

describe("the store is never told what the console cannot support (10 Nov 2026, #97795)", () => {
  const now = at("2026-11-10T09:45:00Z");
  const alert = (template: string, fact = "report_shared"): ProposedAction => ({ desk: "STORE", action: "store_alert", params: { template, orderId: 1, storeId: 6, fact, detail: "x", at: now.toISOString() }, reason: "r", idemKey: `k:${template}` });
  it("a report for an order not yet collected is held; after collection it goes", () => {
    const upcoming = { orderStatus: "PHLEBO_ASSIGNED", appointmentTime: at("2026-11-10T10:20:00Z") };
    assert.equal(aheadOfConsole("STORE_REPORT_SHARED", "report_shared", upcoming, now), true);
    assert.equal(storeBound([alert("STORE_REPORT_SHARED")], SOP_A, upcoming, now).length, 0);
    assert.equal(storeBound([alert("STORE_REPORT_SHARED")], SOP_A, { orderStatus: "SAMPLE_COLLECTED", appointmentTime: at("2026-11-09T03:00:00Z") }, now).length, 1);
  });
  it("'collected' for a visit over an hour away is held; LabStack's own changes always go", () => {
    assert.equal(aheadOfConsole("STORE_COLLECTED", "sample_collected", { orderStatus: "ORDER_SCHEDULED", appointmentTime: at("2026-11-10T12:00:00Z") }, now), true);
    assert.equal(aheadOfConsole("STORE_COLLECTED", "sample_collected", { orderStatus: "PHLEBO_STARTED", appointmentTime: at("2026-11-10T09:30:00Z") }, now), false);
    assert.equal(aheadOfConsole("STORE_REPORT_SHARED", "console_report", { orderStatus: "ORDER_SCHEDULED", appointmentTime: at("2026-11-10T12:00:00Z") }, now), false);
  });
});

describe("a plainly late visit is asked about whatever the console shows (10 Nov 2026)", () => {
  it("Orange: 'phlebo started' after the slot holds the ask until slot + 30 min (SOP likelyLate), then the lab is asked", () => {
    const slotAt = at("2026-11-10T03:30:00Z"); // 9:00 am IST
    const o = order({ labId: 4, appointmentTime: slotAt, orderStatus: "PHLEBO_STARTED", phleboName: "Ravi", statusUpdatedAt: at("2026-11-10T03:40:00Z") });
    const early = step({ now: at("2026-11-10T03:55:00Z"), order: o, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST }); // +25
    assert.ok(!early.actions.some((a) => a.desk === "LAB" && a.action === "ask"), JSON.stringify(acts(early)));
    const late = step({ now: at("2026-11-10T04:01:00Z"), order: o, journey: early.journey, checkpoints: early.checkpoints, events: [], sop: SOP_A, labTier: "A", timeZone: IST }); // +31
    const ask = late.actions.find((a) => a.desk === "LAB" && a.action === "ask");
    assert.ok(ask, JSON.stringify(acts(late)));
    assert.equal(ask!.params.intent, "STATUS");
  });
});

describe("a lab's 'confirmed' in its group counts, though LabStack cannot be written (10 Nov 2026, Aster #97826)", () => {
  it("the confirmation checkpoint is met, the 'please confirm' ask is withdrawn, and a person is asked to mark LabStack", () => {
    const o = order({ orderStatus: "CREATED", appointmentTime: at("2026-11-11T03:30:00Z"), createdAt: at("2026-11-10T08:40:00Z"), statusUpdatedAt: at("2026-11-10T08:40:00Z") });
    const r1 = wake(o, at("2026-11-10T09:00:00Z"));
    assert.notEqual(r1.checkpoints.find((c) => c.name === "confirmed")?.status, "MET");
    const r2 = wake(o, at("2026-11-10T09:35:00Z"), r1, { events: [{ kind: "fact", at: at("2026-11-10T09:33:00Z"), actor: "LAB", payload: { kind: "confirmed", value: "Confirmed", confidence: 0.9, source: "lab_reply", attributedBy: "REPLY_TO", factId: "f1" } }] });
    assert.equal(r2.checkpoints.find((c) => c.name === "confirmed")?.status, "MET");
    // LabStack is told: a status write to ORDER_SCHEDULED, which the agent makes itself or hands to a person (28 Nov 2026).
    const write = r2.actions.find((a) => a.action === "status_write" && a.params.cause === "CONFIRMED_IN_CHAT");
    assert.ok(write, JSON.stringify(acts(r2)));
    assert.equal(write!.params.to, "ORDER_SCHEDULED");
    assert.equal(write!.params.meetsBar, true);
    // A "confirmed" tied to the order only because it was the one open conversation does not meet the bar.
    const loose = wake(o, at("2026-11-10T09:35:00Z"), r1, { events: [{ kind: "fact", at: at("2026-11-10T09:33:00Z"), actor: "LAB", payload: { kind: "confirmed", value: "Confirmed", confidence: 0.9, source: "lab_reply", attributedBy: "ONLY_OPEN", factId: "f2" } }] });
    assert.equal(loose.actions.find((a) => a.action === "status_write")?.params.meetsBar, false);
    assert.ok(r2.withdraw.some((w) => w.asks?.includes("UNCONFIRMED")));
    // Next wake: still confirmed for the agent, no second task, and the order moves on to the phlebo.
    const r3 = wake(o, at("2026-11-10T10:30:00Z"), r2);
    assert.equal(r3.checkpoints.find((c) => c.name === "confirmed")?.status, "MET");
    assert.ok(!r3.actions.some((a) => a.params.cause === "CONFIRMED_IN_CHAT"));
    assert.notEqual(r3.journey.waitingFor?.what, "confirmed");
  });
});

describe("likely late from the console alone (28 Nov 2026)", () => {
  it("no phlebo assigned at the slot: the API lab is asked at the slot, not an hour later", () => {
    const slotAt = at("2026-11-28T01:30:00Z"); // 7:00 am IST
    const o = order({ labId: 14, appointmentTime: slotAt, orderStatus: "ORDER_SCHEDULED", phleboName: "", statusUpdatedAt: at("2026-11-27T10:00:00Z") });
    const sop = resolveParams(LAB_SOP_V1, { labTier: "A", labId: 14 });
    const r0 = step({ now: at("2026-11-28T01:00:00Z"), order: o, journey: null, checkpoints: [], events: [], sop, labTier: "A", timeZone: IST });
    const r = step({ now: at("2026-11-28T01:31:00Z"), order: o, journey: r0.journey, checkpoints: r0.checkpoints, events: [], sop, labTier: "A", timeZone: IST }); // 7:01
    assert.ok(r.actions.some((a) => a.desk === "LAB" && (a.action === "ask" || a.action === "reminder")), JSON.stringify(acts(r)));
  });
});

describe("the lab's own words reach the store, and 'after 12pm' is no deadline (28 Nov 2026, #102128)", () => {
  it("cleans a lab message for the store", async () => {
    const { labWords } = await import("../journey/step");
    assert.equal(labWords("Phlebo is on the way, call arranged, cx asked to come after 12pm, 19909451"), "Phlebo is on the way, call arranged, customer asked to come after 12pm");
    assert.equal(labWords("@919876543210 BLR6412777 reports shared again"), "Reports shared again");
  });
  it("'customer asked to come after 12pm' at 12:43 tells the store nothing about a time and does not move the chase to tomorrow", () => {
    const slotAt = at("2026-11-28T05:30:00Z"); // 11:00 am IST
    const o = order({ labId: 2, appointmentTime: slotAt, orderStatus: "PHLEBO_STARTED", phleboName: "R", statusUpdatedAt: at("2026-11-28T05:00:00Z") });
    const r0 = step({ now: at("2026-11-28T07:10:00Z"), order: o, journey: null, checkpoints: [], events: [], sop: SOP_A, labTier: "A", timeZone: IST });
    const r = step({ now: at("2026-11-28T07:14:00Z"), order: o, journey: r0.journey, checkpoints: r0.checkpoints, sop: SOP_A, labTier: "A", timeZone: IST,
      events: [{ kind: "fact", at: at("2026-11-28T07:13:00Z"), actor: "LAB", payload: { kind: "eta", value: "after 12pm", confidence: 0.8, source: "lab_reply", attributedBy: "ORDER_ID", factId: "f1", fullText: "Phlebo is on the way, call arranged, cx asked to come after 12pm, 19909451" } }] });
    assert.ok(!r.actions.some((a) => a.params.template === "STORE_LAB_PROMISE"), JSON.stringify(acts(r)));
    const reached = r.checkpoints.find((c) => c.name === "phlebo_reached");
    assert.ok(!reached || reached.dueAt.getTime() < at("2026-11-28T18:30:00Z").getTime(), String(reached?.dueAt));
  });
});
