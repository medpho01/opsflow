/**
 * The baseline SOPs (FR-5.4): v1 of each desk, written from the ops rules,
 * the current standard message set (provider-rules/standard-set.ts) and the
 * decisions in DESIGN.md. Seeded once; after that the SOP library and the
 * Brain's proposals own them. Nothing a lab sees changes when the Lab desk
 * moves from today's message rules to this SOP: same asks, same slots.
 */
import prisma from "@/lib/db/client";
import { parseSop, type SopBody } from "./schema";

export const LAB_SOP_V1: SopBody = parseSop({
  desk: "LAB",
  title: "Lab desk — collection and reports at every lab",
  description: "Chase each checkpoint once it is late, up the ladder, with one numbered ask per slot. Update the console when the evidence bar is met.",
  params: {
    rungGapMin: 30, brokenPromisesSkip: 2, answerHoldMin: 120, defaultPromiseMin: 120, promiseGraceMin: 15,
    workingHours: { start: "08:30", end: "20:00" },
    nightFloor: { start: "22:00", end: "05:00" },
    ladder: ["ask", "reminder", "manager_whatsapp", "task", "stuck"],
    // dueOffsetMin: minutes from the checkpoint's anchor (order placed / the slot / the collection).
    asks: {
      confirmed: { intent: "UNCONFIRMED", dueOffsetMin: 120, leadMin: 0, graceMin: 600, urgentWithinMin: 90, nightBefore: true },
      phlebo_assigned: { intent: "PHLEBO", dueOffsetMin: -120, leadMin: 0, graceMin: 180, urgentWithinMin: 90, nightBefore: true },
      phlebo_reached: { intent: "ETA", dueOffsetMin: 15, leadMin: 0, graceMin: 90, urgentWithinMin: 90, nightBefore: false },
      sample_collected: { intent: "STATUS", dueOffsetMin: 30, leadMin: 0, graceMin: 480, urgentWithinMin: 0, nightBefore: false },
      sample_at_lab: { intent: "OVERDUE", dueOffsetMin: 240, leadMin: 0, graceMin: 720, urgentWithinMin: 0, nightBefore: false },
      report_delivered: { intent: "REPORT", dueOffsetMin: 1440, leadMin: 0, graceMin: 2880, urgentWithinMin: 0, nightBefore: false },
      visit_confirmed: { intent: "UNCONFIRMED", dueOffsetMin: 120, leadMin: 0, graceMin: 600, urgentWithinMin: 90, nightBefore: true },
      patient_visited: { intent: "STATUS", dueOffsetMin: 45, leadMin: 0, graceMin: 480, urgentWithinMin: 0, nightBefore: false },
      samples_received: { intent: "OVERDUE", dueOffsetMin: 360, leadMin: 0, graceMin: 720, urgentWithinMin: 0, nightBefore: false },
    },
    evidenceBar: {
      SAMPLE_COLLECTED: { sources: ["console", "portal", "action_page", "lab_reply"], minConfidence: 0.85, needsOrderNamed: true },
      SAMPLE_DELIVERED: { sources: ["console", "portal", "action_page", "lab_reply"], minConfidence: 0.9, needsOrderNamed: true },
      PHLEBO_STARTED: { sources: ["console", "portal", "action_page", "lab_reply"], minConfidence: 0.85, needsOrderNamed: true },
      PATIENT_MISSED: { sources: ["console", "portal", "action_page", "lab_reply"], minConfidence: 0.9, needsOrderNamed: true, alwaysSuggest: true },
      PHLEBO_NO_SHOW: { sources: ["console", "lab_reply", "store_msg"], minConfidence: 0.9, needsOrderNamed: true, alwaysSuggest: true },
    },
    handoffs: [
      { onFact: "patient_unavailable", do: "store_alert", template: "STORE_PATIENT_UNREACHABLE" },
      { onFact: "cannot_fulfil", do: "create_task", taskType: "AGENT_LAB_CANNOT_FULFIL" },
      { onFact: "sample_collected", do: "status_write", transition: "SAMPLE_COLLECTED" },
      { onFact: "sample_delivered", do: "status_write", transition: "SAMPLE_DELIVERED" },
      { onFact: "phlebo_started", do: "status_write", transition: "PHLEBO_STARTED" },
      { onFact: "report_shared", do: "create_task", taskType: "AGENT_REPORT_UPLOAD" },
    ],
    menu: ["ask", "reminder", "manager_whatsapp", "call", "create_task", "stuck", "portal_read", "status_write", "store_alert", "store_warning", "ack", "wait"],
    riskWeights: {
      unconfirmed_slot_soon: 3, placeholder_lab: 5, no_phlebo_by_usual_time: 3, lab_silent_today: 2, slot_overloaded: 2,
      poor_pincode: 1, earlier_patient_missed: 1, earlier_reschedule: 1, kit_not_delivered: 3, report_likely_late: 2, lab_holiday: 5,
    },
    riskThresholds: { medium: 3, high: 5 },
    warnStoreBeforeMin: 120,
    consoleQuietMin: 90, reportRungGapMin: 1440, urgentAfterVisitMin: 240, lateAfterMin: 30, likelyLate: { noPhleboAtMin: 0, notCollectedAfterMin: 30 }, reaskEveryMin: 1440,
    briefings: { newOrder: { enabled: true }, eveningList: { enabled: true, at: "19:00" } },
    batching: { gatherMin: 15, perHourCap: 3, perDayCap: 10, minGapMin: 20, reportMaxAgeDays: 5 },
    storeRelay: { consoleChanges: "digest" },
    reportChase: { apiLabs: false },
  },
  overrides: [
    // Report TAT by order type: a centre visit 36 h, a kit or camp 48 h.
    { when: { orderType: "CENTER_VISIT" }, set: { asks: { report_delivered: { dueOffsetMin: 2160 } } } },
    { when: { orderType: "KIT_BASED" }, set: { asks: { report_delivered: { dueOffsetMin: 2880 } } } },
    { when: { orderType: "CAMP" }, set: { asks: { report_delivered: { dueOffsetMin: 2880 } } } },
    { when: { orderType: "SAMPLE_DROP_OFF" }, set: { asks: { report_delivered: { dueOffsetMin: 2880 } } } },
    // Labs that assign phlebos about 30 min before the slot: asking at slot − 2 h was noise (FR-2.5).
    { when: { labId: 4 }, set: { asks: { phlebo_assigned: { dueOffsetMin: -30 } } } },
    { when: { labId: 5 }, set: { asks: { phlebo_assigned: { dueOffsetMin: -30 } } } },
    { when: { labId: 6 }, set: { asks: { phlebo_assigned: { dueOffsetMin: -30 } } } },
    { when: { labId: 7 }, set: { asks: { phlebo_assigned: { dueOffsetMin: -30 } } } },
    // "Collected?" at each API lab's own pace (30 Oct 2026, 31,000 visits from LabStack's history):
    // 80–90% of Orange visits show collected by +20, Thyrocare by +35–65, Redcliffe by +76–111.
    // Past these, a visit still open fails 26% (Orange), 55% (Thyrocare), 39% (Redcliffe) of the time.
    { when: { labId: 4 }, set: { asks: { sample_collected: { dueOffsetMin: 20 } } } },
    { when: { labId: 5 }, set: { asks: { sample_collected: { dueOffsetMin: 20 } } } },
    { when: { labId: 6 }, set: { asks: { sample_collected: { dueOffsetMin: 20 } } } },
    { when: { labId: 7 }, set: { asks: { sample_collected: { dueOffsetMin: 20 } } } },
    { when: { labId: 14 }, set: { asks: { sample_collected: { dueOffsetMin: 45 } } } },
    { when: { labId: 2 }, set: { asks: { sample_collected: { dueOffsetMin: 90 } } } },
    // API labs: the portal is the first rung when an order runs late (FR-17.2).
    { when: { labTier: "A" }, set: { ladder: ["portal_read", "ask", "reminder", "manager_whatsapp", "task", "stuck"] } },
    // API labs have tomorrow's orders in their own systems: no evening list; an end-of-day summary instead (28 Nov 2026).
    { when: { labTier: "A" }, set: { briefings: { eveningList: { enabled: false }, endOfDay: { enabled: true } } } },
    { when: { labTier: "B" }, set: { ladder: ["portal_read", "ask", "reminder", "manager_whatsapp", "task", "stuck"] } },
    // Manual labs: no portal; chase early and the night before (FR-2.5).
    { when: { labTier: "C" }, set: { asks: { phlebo_assigned: { intent: "PHLEBO", dueOffsetMin: -120, leadMin: 0, graceMin: 180, urgentWithinMin: 90, nightBefore: true } } } },
    // Manual labs: one unanswered ask, then a person phones the lab — a reminder in the same group goes unread too.
    { when: { labTier: "C" }, set: { ladder: ["ask", "task", "manager_whatsapp", "stuck"] } },
  ],
  bounds: {
    "params.rungGapMin": { min: 20, max: 60 },
    "params.answerHoldMin": { min: 60, max: 240 },
    "params.defaultPromiseMin": { min: 60, max: 240 },
    "params.promiseGraceMin": { min: 5, max: 30 },
    "params.warnStoreBeforeMin": { min: 60, max: 240 },
    "params.consoleQuietMin": { min: 30, max: 240 },
    "params.reportRungGapMin": { min: 240, max: 2880 },
    "params.urgentAfterVisitMin": { min: 60, max: 480 },
    "params.lateAfterMin": { min: 10, max: 120 },
    "params.likelyLate.noPhleboAtMin": { min: -30, max: 30 },
    "params.likelyLate.notCollectedAfterMin": { min: 15, max: 90 },
    "params.reaskEveryMin": { min: 240, max: 2880 },
    "params.batching.gatherMin": { min: 5, max: 45 },
    "params.batching.perHourCap": { min: 1, max: 6 },
    "params.batching.perDayCap": { min: 4, max: 20 },
    "params.batching.minGapMin": { min: 0, max: 60 },
    "params.batching.reportMaxAgeDays": { min: 2, max: 30 },
    "params.asks.phlebo_assigned.dueOffsetMin": { min: -180, max: -30 },
    "params.asks.sample_collected.dueOffsetMin": { min: 15, max: 120 },
    "params.asks.report_delivered.dueOffsetMin": { min: 720, max: 4320 },
  },
  provenance: {
    ladder: "Ops rules; FR-8.7; CHAT-REVIEW-OCT-2026 (hourly @mention asks are what gets answered). 2 Nov 2026: manual labs answered 39–50% of asks (Vision, Advaith, Star; median 1.6–2.4 h) — after one unanswered ask the order goes to a person to call the lab",
    "asks.confirmed": "Standard message set: reminders 1 h / 3 h, final reminder 5 h, 2 h before",
    "asks.sample_collected": "Standard message set: status check 30 min after the appointment",
    "asks.*.dueOffsetMin": "27 Oct 2026: checkpoint timings were code; now SOP, per order type and lab, so the Brain can move them",
    "asks.phlebo_assigned": "Standard message set: assign a phlebo 2 h before; Lab A assigns at slot − 30 min (FR-2.5)",
    "asks.report_delivered": "Standard message set: report chase every 3 h, 08:00–20:00",
    evidenceBar: "Decision 21 Oct: one bar per transition, 0.85; patient missed and no-show always suggest",
    handoffs: "FR-8.9, FR-11.1: patient unreachable → alert the store in its group",
    consoleQuietMin: "27 Oct 2026: an Orange order updated at 7:50 was never asked about at 10:00 — live means updated in the last 90 min",
    reportRungGapMin: "27 Oct 2026: a 20-day report backlog must climb its ladder a day at a time",
    storeExceptionPhrases: "27 Oct 2026: '94669 - phlebo no show' (Plum) — the lab is asked at once, whatever the console shows",
    likelyLate: "28 Nov 2026, head of ops: 'for a 7 AM appointment it asks at 8 and tells the store at 8:30 — this is a post mortem'. LabStack history (Oct 2025–Apr 2026, 25,600 API-lab visits): with no phlebo assigned at the slot, 42% of Orange and 70% of Thyrocare and Redcliffe visits ended over an hour late or failed (7%, 36%, 40% with one assigned); with nothing collected 30 min after the slot, 56% at Orange and 65% at Thyrocare. Labs mark a failed visit a median 65 min (Thyrocare) and 104 min (Redcliffe) after the slot, up to 4.5 h — so the store is told from the console, not from the lab",
    lateAfterMin: "10 Nov 2026: 36 of 39 late Orange visits and 45 of 54 at Redcliffe were never asked about — the console had moved ('phlebo started') so it counted as answering; and no store heard a visit was late until it asked. Late is the lab's usual collected-by time plus this; then the lab is asked and the store told",
    urgentAfterVisitMin: "27 Oct 2026: Redcliffe's phlebo started 7:09 for an 8:00 visit and went quiet; 'on time?' waited for the 10:30 slot",
    reaskEveryMin: "27 Oct 2026: after one task the agent never asked Advaith again; a manual lab's reply is the only source, so ask daily until the console moves",
    reportChase: "29 Oct 2026: report-pending lists to Orange, Thyrocare and Redcliffe paused by the head of ops — no replies, and they buried same-day threads; relayed only when a store asks. Manual labs are always chased",
    storeRelay: "29 Oct 2026: reschedules and cancellations one message each were most of the bot's Plum traffic and read as noise; they go in the summary, failures the customer must act on (RNR, sample owed, lab cannot) still go at once",
    batching: "29 Oct 2026: status asks waited for 11:00, 13:30, 16:00 and 18:30 slots — a hangover from hand-sent batches; the agent notices a late order the minute it is late, gathers 15 min so a morning's lateness is one message, and is capped per hour and per day instead",
    briefings: "28 Nov 2026, head of ops: API labs need no evening list of tomorrow's orders (it is in their system); they get an end-of-day summary of the day's numbers instead. 27 Oct 2026: the new-order message and the evening list are SOP policy, not per-lab rules — the list stopped for Advaith and Star when their desks went LIVE",
  },
});

export const STORE_SOP_V1: SopBody = parseSop({
  desk: "STORE",
  title: "Store desk — every store question closed from its group",
  description: "Answer from the journey and the console within 5 minutes; otherwise chase the lab and relay; change requests become tasks with the exact change.",
  params: {
    workingHours: { start: "07:00", end: "21:00" },
    nightFloor: { start: "22:00", end: "06:00" },
    ladder: ["ask", "reminder", "task"],
    menu: ["store_reply", "store_alert", "store_warning", "create_task", "ask", "ack", "wait"],
    intents: {
      status: { do: "answer" },
      report: { do: "answer" },
      slot: { do: "answer" },
      reschedule: { do: "task", taskType: "AGENT_RESCHEDULE", template: "STORE_NOTED" },
      cancel: { do: "task", taskType: "AGENT_CANCEL", template: "STORE_NOTED" },
      change_tests: { do: "task", taskType: "AGENT_ORDER_CHANGE", template: "STORE_NOTED" },
      new_booking: { do: "task", taskType: "AGENT_NEW_BOOKING" },
      serviceability: { do: "network_task", taskType: "AGENT_SERVICEABILITY" },
      complaint: { do: "escalation", taskType: "AGENT_COMPLAINT" },
      noise: { do: "ignore" },
    },
    warnStoreBeforeMin: 120,
  },
  overrides: [],
  bounds: { "params.warnStoreBeforeMin": { min: 60, max: 240 } },
  provenance: { intents: "FR-9.1 to 9.6; store-bot analysis Jun–Aug (status checks 2,612 of 12,427 messages)" },
});

export const INTAKE_SOP_V1: SopBody = parseSop({
  desk: "INTAKE",
  title: "Intake desk — from created to scheduled",
  description: "Placement errors, placeholder labs and unconfirmed orders become the right task or ask at once.",
  params: {
    ladder: ["task"],
    menu: ["create_task", "ask", "wait"],
    asks: { confirmed: { intent: "UNCONFIRMED", leadMin: 0, graceMin: 600, urgentWithinMin: 90, nightBefore: true } },
    handoffs: [
      { onFact: "placement_error", do: "create_task", taskType: "AGENT_PLACEMENT_RETRY" },
      { onFact: "placeholder_lab", do: "create_task", taskType: "AGENT_FIND_LAB" },
    ],
  },
  overrides: [],
  bounds: {},
  provenance: { handoffs: "Flow 7: placement error → retry task; placeholder lab 72 h before the slot → network-team task" },
});

export const BASELINE: Record<string, SopBody> = { LAB: LAB_SOP_V1, STORE: STORE_SOP_V1, INTAKE: INTAKE_SOP_V1 };

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => v != null && typeof v === "object" && !Array.isArray(v);

/**
 * What the baseline says that a live SOP does not say yet: keys the live body lacks
 * (new params, new bounds, provenance) and baseline overrides it has no counterpart for.
 * Nothing the live SOP already says is touched — the Brain's and the team's edits win.
 */
export function carryForward(live: SopBody, base: SopBody): { body: SopBody; added: string[] } {
  const added: string[] = [];
  const fill = (into: Json, from: Json, path: string): Json => {
    const out: Json = { ...into };
    for (const [k, v] of Object.entries(from)) {
      const at = path ? `${path}.${k}` : k;
      if (!(k in out)) { out[k] = v; added.push(at); continue; }
      if (isObj(out[k]) && isObj(v)) out[k] = fill(out[k] as Json, v, at);
    }
    return out;
  };
  const body = JSON.parse(JSON.stringify(live)) as SopBody;
  body.params = fill(body.params as unknown as Json, base.params as unknown as Json, "params") as unknown as SopBody["params"];
  body.bounds = fill(body.bounds, base.bounds, "bounds") as SopBody["bounds"];
  body.provenance = fill(body.provenance, base.provenance, "provenance") as SopBody["provenance"];
  // An override counts as present when the live SOP has one for the same `when` touching the same leaf paths.
  const leaves = (o: unknown, prefix = ""): string[] => (isObj(o) ? Object.entries(o).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k)) : [prefix]);
  for (const o of base.overrides) {
    const when = JSON.stringify(o.when);
    const wanted = leaves(o.set);
    const covered = body.overrides.some((l) => JSON.stringify(l.when) === when && wanted.every((leaf) => leaves(l.set).includes(leaf)));
    if (covered) continue;
    body.overrides.push(o);
    added.push(`override ${when} → ${wanted.join(", ")}`);
  }
  return { body: parseSop(body), added };
}

/**
 * Seed the baseline SOPs where a desk has none, and carry forward anything the
 * baseline has gained since the live version was written (policy that used to be
 * code, 27 Oct 2026). Safe on every boot.
 */
export async function ensureBaselineSops(): Promise<string[]> {
  const seeded: string[] = [];
  for (const [desk, body] of Object.entries(BASELINE)) {
    const existing = await prisma.agentSop.findUnique({ where: { desk }, include: { versions: { orderBy: { version: "desc" }, take: 1 } } });
    if (existing?.currentVersionId) {
      const current = await prisma.agentSopVersion.findUnique({ where: { id: existing.currentVersionId } });
      if (!current) continue;
      let live: SopBody;
      try { live = parseSop(current.body); } catch { continue; }
      const { body: merged, added } = carryForward(live, body);
      if (added.length === 0) continue;
      const version = await prisma.agentSopVersion.create({
        data: { sopId: existing.id, version: (existing.versions[0]?.version ?? current.version) + 1, body: merged as object, author: "SYSTEM", status: "LIVE", approvedAt: new Date(), summary: `Carried forward from the baseline: ${added.slice(0, 6).join("; ")}${added.length > 6 ? ` (+${added.length - 6})` : ""}` },
      });
      await prisma.agentSopVersion.updateMany({ where: { sopId: existing.id, status: "LIVE", id: { not: version.id } }, data: { status: "RETIRED" } });
      await prisma.agentSop.update({ where: { id: existing.id }, data: { currentVersionId: version.id } });
      seeded.push(`${desk} v${version.version}`);
      continue;
    }
    const sop = existing ?? await prisma.agentSop.create({ data: { desk } });
    const version = await prisma.agentSopVersion.create({
      data: { sopId: sop.id, version: 1, body: body as object, author: "SYSTEM", status: "LIVE", approvedAt: new Date(), summary: "Baseline from the ops rules and the current message set" },
    });
    await prisma.agentSop.update({ where: { id: sop.id }, data: { currentVersionId: version.id } });
    seeded.push(desk);
  }
  return seeded;
}
