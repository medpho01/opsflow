/**
 * The message-rules engine — the only thing that messages labs. One pass per
 * minute, from the non-API lab tick:
 *
 *   1. read the active rules and the configured labs;
 *   2. read the open orders of those labs from LabStack (bounded window);
 *   3. ORDER rules: for each order, decide each rule (evaluate.ts) against the
 *      order's CURRENT state, the ledger of what was already sent, and what
 *      the lab has told us (reply facts); send at most one message per order;
 *   4. SUMMARY rules: for each lab whose slot is open, send the day's list.
 *
 * Nothing is planned ahead, so a rule added, edited, paused or deleted applies
 * to every open order on the next pass. Every write takes `now`, so the local
 * harness can run the engine through simulated time.
 */
import type { NonApiLabConfig } from "@prisma/client";
import prisma from "@/lib/db/client";
import { labstackWorkerQuery } from "@/lib/db/labstack";
import { hasWhatsAppTarget } from "@/lib/non-api-labs/target";
import { fetchOrderContactDetails } from "@/lib/non-api-labs/order-details";
import { isAwaitingConfirmation } from "@/lib/non-api-labs/source-check";
import { decideRule, inScope, planOrder, summaryDue, summaryMatches, summaryOccurrence, triggerMoment, conditionMatches } from "./evaluate";
import { deliverBatch, deliverOrderMessage, deliverSummary, recordShadowBatch, type BatchItemInput, type FactValues } from "./deliver";
import { formatTime } from "./format";
import { NEW_ORDER_INTENT, batchIntentOf, currentSlot, intentRank, isSlotOpen, nextSlot, releaseAt, slotMissesVisit, startOfLocalDay, type BatchingMode } from "./batching";
import { newOrderReleaseAt } from "./new-order";
import { buildEntries, summaryVariables } from "./summary";
import { loadLiveSops, paramsFor, type LiveSop } from "@/lib/agents/sop/load";
import { loadDirectory, tierOf } from "@/lib/agents/directory";
import { styledBody } from "@/lib/agents/style";
import { ensureMigratedToRules } from "./migrate";
import { TIME_ZONE } from "./format";
import {
  EMPTY_LEDGER, toMessageRule,
  type IntegrationType, type LedgerState, type MessageRule, type RuleConversation, type RuleLab, type RuleOrder,
} from "./types";

/** Bounded LabStack read: orders around now. */
const LOOKBACK_HOURS = 48;
const LOOKAHEAD_HOURS = 72;
/** Reports can stay pending for days; collected orders are read further back. */
const REPORT_LOOKBACK_DAYS = 10;
/** Safety cap per pass; the rest go next minute. */
const MAX_SENDS_PER_PASS = 200;
const DEAD_STATUSES = ["CANCELED", "REPORT_DELIVERED", "PATIENT_MISSED"];
const POST_COLLECTION = ["PATIENT_VISITED", "SAMPLE_COLLECTED", "SAMPLE_DELIVERED", "SAMPLE_PROCESSED"];

type Facts = { kinds: Set<string>; values: FactValues };
const NO_FACTS: Facts = { kinds: new Set<string>(), values: {} };

// ── Reads ────────────────────────────────────────────────────────────────

export async function loadActiveRules(): Promise<MessageRule[]> {
  const rows = await prisma.providerMessageRule.findMany({ where: { isActive: true, sourceKey: "orders" } });
  return rows.map(toMessageRule);
}

export type LiveLab = { lab: RuleLab; config: NonApiLabConfig };

export async function loadLiveLabs(): Promise<Map<number, LiveLab>> {
  const configs = (await prisma.nonApiLabConfig.findMany({ where: { isActive: true } })).filter(hasWhatsAppTarget);
  const map = new Map<number, LiveLab>();
  for (const config of configs) {
    map.set(config.labId, {
      config,
      lab: {
        labId: config.labId,
        labName: config.labName,
        integrationType: config.integrationType as IntegrationType,
        createdAt: config.createdAt,
        quietWindowMinutes: config.quietWindowMinutes,
      },
    });
  }
  return map;
}

type OrderRow = {
  id: number; labId: number; orderType: string; orderStatus: string;
  createdAt: Date; statusUpdatedAt: Date | null; appointmentTime: Date | null;
  patientName: string | null; phleboName: string | null; phleboNumber: string | null;
  metadata: Record<string, unknown> | null;
};

/** `now` is passed in rather than read from the database, so a pass is about one instant. */
export async function fetchOpenOrders(labIds: number[], now = new Date()): Promise<RuleOrder[]> {
  if (labIds.length === 0) return [];
  const rows = await labstackWorkerQuery<OrderRow>(
    `SELECT o.id, o."labId", o."orderType"::text AS "orderType", o."orderStatus"::text AS "orderStatus",
            o."createdAt", o."statusUpdatedAt", o."appointmentTime",
            u.name AS "patientName",
            NULLIF(btrim(o."phleboName"), '') AS "phleboName",
            NULLIF(btrim(o."phleboNumber"), '') AS "phleboNumber",
            to_jsonb(o.*) AS metadata
       FROM public."Order" o
       LEFT JOIN public."User" u ON u.id = o."userId"
      WHERE o."labId" = ANY($1::int[])
        AND o."orderStatus"::text <> ALL($2::text[])
        AND (
              (o."appointmentTime" >= $5::timestamp - make_interval(hours => $3::int)
               AND o."appointmentTime" < $5::timestamp + make_interval(hours => $4::int))
           OR o."createdAt" >= $5::timestamp - make_interval(hours => $3::int)
           OR (o."orderStatus"::text = ANY($6::text[])
               AND o."appointmentTime" >= $5::timestamp - make_interval(days => $7::int))
        )`,
    // LabStack stores naive UTC, so compare against naive UTC.
    [labIds, DEAD_STATUSES, LOOKBACK_HOURS, LOOKAHEAD_HOURS,
      now.toISOString().replace("T", " ").replace("Z", ""), POST_COLLECTION, REPORT_LOOKBACK_DAYS],
  );
  const date = (value: Date | null) => (value ? new Date(value) : null);
  return rows.map((row) => ({
    id: row.id,
    labId: row.labId,
    orderType: row.orderType,
    orderStatus: row.orderStatus,
    createdAt: new Date(row.createdAt),
    statusUpdatedAt: date(row.statusUpdatedAt),
    appointmentTime: date(row.appointmentTime),
    patientName: row.patientName,
    phleboName: row.phleboName,
    phleboNumber: row.phleboNumber,
    metadata: row.metadata ?? {},
  }));
}

export async function loadConversations(orderIds: number[]): Promise<Map<number, RuleConversation>> {
  const workflows = orderIds.length === 0 ? [] : await prisma.labCommunicationWorkflow.findMany({ where: { orderId: { in: orderIds } } });
  const last = workflows.length === 0 ? [] : await prisma.labCommunication.groupBy({
    by: ["workflowId"],
    where: { workflowId: { in: workflows.map((w) => w.id) } },
    _max: { createdAt: true },
  });
  const lastByWorkflow = new Map(last.map((row) => [row.workflowId, row._max.createdAt]));
  const map = new Map<number, RuleConversation>();
  for (const workflow of workflows) {
    const snapshot = (workflow.orderSnapshot ?? {}) as { statusCheckOnly?: boolean };
    map.set(workflow.orderId, {
      id: workflow.id,
      status: workflow.status,
      introduced: !snapshot.statusCheckOnly,
      lastMessageAt: lastByWorkflow.get(workflow.id) ?? null,
    });
  }
  return map;
}

/** Ledger per (rule, order): sends counted from occurrence 1; occurrence 0 = the lab answered. */
export async function loadLedger(ruleIds: string[], orderIds: number[]): Promise<Map<string, LedgerState>> {
  const rows = ruleIds.length === 0 || orderIds.length === 0 ? [] : await prisma.providerMessageLedger.findMany({
    where: { ruleId: { in: ruleIds }, entityType: "ORDER", entityId: { in: orderIds }, shadow: false },
    select: { ruleId: true, entityId: true, occurrence: true, createdAt: true, outcome: true },
  });
  const map = new Map<string, LedgerState>();
  for (const row of rows) {
    const key = `${row.ruleId}:${row.entityId}`;
    const state: LedgerState = map.get(key) ?? { count: 0, lastAt: null, answered: false, lastOutcome: null };
    if (row.occurrence === 0) state.answered = true;
    else {
      state.count += 1;
      if (!state.lastAt || row.createdAt > state.lastAt) { state.lastAt = row.createdAt; state.lastOutcome = row.outcome; }
    }
    map.set(key, state);
  }
  return map;
}

/** What each lab told us about each order (reply understanding): kinds present and latest values. */
export async function loadFacts(orderIds: number[]): Promise<Map<number, Facts>> {
  const rows = orderIds.length === 0 ? [] : await prisma.providerOrderFact.findMany({
    where: { orderId: { in: orderIds } },
    orderBy: { createdAt: "asc" },
    select: { orderId: true, kind: true, value: true },
  });
  const map = new Map<number, Facts>();
  for (const row of rows) {
    const entry = map.get(row.orderId) ?? { kinds: new Set<string>(), values: {} };
    entry.kinds.add(row.kind);
    entry.values[row.kind] = row.value;
    map.set(row.orderId, entry);
  }
  return map;
}

// ── The pass ─────────────────────────────────────────────────────────────

export type RulesPassResult = {
  orders: number; sent: number; summaries: number; missed: number; skipped: number; confirmed: number; failed: number;
  /** Combined messages sent, and items held for the next slot by a lab's per-slot cap. */
  combined: number; held: number;
  /** Why items are held, for the log: "STATUS×6 wait for 16:00 (lab 223)". */
  heldWhy: string[];
};

export async function runMessageRulesPass(now = new Date()): Promise<RulesPassResult> {
  const result: RulesPassResult = { orders: 0, sent: 0, summaries: 0, missed: 0, skipped: 0, confirmed: 0, failed: 0, combined: 0, held: 0, heldWhy: [] };
  await ensureMigratedToRules();
  const [rules, allLabs] = await Promise.all([loadActiveRules(), loadLiveLabs()]);
  // A lab whose Lab desk is LIVE belongs to OpsFlow Agents (DESIGN.md §1 item 6): the
  // follow-up rules step aside for it, so nothing is asked twice. What the agent does not
  // send stays with these rules for every lab, live desk or not: the new-order message
  // (patient details, confirm link) and the summaries — the evening list stopped reaching
  // Advaith and Star Pathology the day their desks went LIVE, and the team built it by hand
  // (27 Oct 2026). No per-lab switch: the rule decides.
  const liveDesks = await prisma.agentDeskState.findMany({ where: { desk: "LAB", scopeKind: "LAB", state: "LIVE" }, select: { scopeId: true } });
  const agentLabs = new Set(liveDesks.map((d) => d.scopeId));
  const labs = allLabs;
  if (rules.length === 0 || labs.size === 0) return result;

  const orders = await fetchOpenOrders([...labs.keys()], now);
  result.orders = orders.length;
  const orderIds = orders.map((order) => order.id);
  const [conversations, ledger, facts] = await Promise.all([
    loadConversations(orderIds),
    loadLedger(rules.map((rule) => rule.id), orderIds),
    loadFacts(orderIds),
  ]);

  await recordConfirmations(orders, conversations, now, result);

  const timeZone = TIME_ZONE();
  const orderRules = rules.filter((rule) => rule.kind === "ORDER");
  const introRules = orderRules.filter((rule) => rule.introduces);
  // The new-order message is SOP policy too (params.briefings.newOrder).
  const sops = await loadLiveSops().catch(() => new Map());
  const newOrderOn = (labId: number) => paramsFor(sops.get("LAB"), { labTier: null, labId, storeId: null, orderType: "HOME_SAMPLE" })?.briefings.newOrder.enabled ?? true;
  const rulesFor = (labId: number) => (agentLabs.has(labId) ? introRules : orderRules).filter((rule) => !rule.introduces || newOrderOn(labId));
  const modeOf = (labId: number) => (labs.get(labId)?.config.batchingMode ?? "OFF") as BatchingMode;
  // New orders gather for a few minutes (new-order.ts): the window starts at the
  // earliest order of the lab still waiting for its message — decided without a
  // release time, so "waiting" means exactly "would go now if released".
  const gatherFrom = new Map<number, Date>();
  for (const order of orders) {
    for (const rule of orderRules.filter((r) => r.introduces)) {
      const decision = decideRule(rule, order, {
        lab: labs.get(order.labId)?.lab, conversation: conversations.get(order.id),
        ledger: ledger.get(`${rule.id}:${order.id}`) ?? EMPTY_LEDGER,
        facts: (facts.get(order.id) ?? NO_FACTS).kinds, now, timeZone,
      });
      const earliest = gatherFrom.get(order.labId);
      if (decision.kind === "SEND" && (!earliest || order.createdAt < earliest)) gatherFrom.set(order.labId, order.createdAt);
    }
  }
  // LIVE labs: a combinable item waits for its intent's next slot — or, when
  // that slot would miss the order's visit, goes before the visit (releaseAt).
  // A new order has no slot: it gathers, and waits for the morning at night.
  const slotted = (order: RuleOrder) => (rule: MessageRule, dueAt: Date) => {
    const intent = batchIntentOf(rule);
    if (intent === NEW_ORDER_INTENT) return newOrderReleaseAt(dueAt, order.appointmentTime, gatherFrom.get(order.labId) ?? null, timeZone);
    return intent ? releaseAt(intent, dueAt, timeZone, order.appointmentTime) : null;
  };
  const sends: Send[] = [];
  for (const order of orders) {
    const live = labs.get(order.labId);
    const plan = planOrder(rulesFor(order.labId), order, {
      lab: live?.lab,
      conversation: conversations.get(order.id),
      facts: (facts.get(order.id) ?? NO_FACTS).kinds,
      now,
      timeZone,
      ledgerFor: (ruleId) => ledger.get(`${ruleId}:${order.id}`) ?? EMPTY_LEDGER,
      releaseAt: modeOf(order.labId) === "LIVE" ? slotted(order) : undefined,
    });
    for (const { rule, decision } of plan.misses) {
      await writeLedger(rule, "ORDER", order.id, order.labId, decision.occurrence, "MISSED", decision.reason, now);
      result.missed += 1;
    }
    for (const { rule, decision } of plan.lapses) {
      await writeLedger(rule, "ORDER", order.id, order.labId, decision.occurrence, "SKIPPED", decision.reason, now);
      result.skipped += 1;
    }
    if (plan.send && live && sends.length < MAX_SENDS_PER_PASS) {
      const rule = plan.send.rule;
      sends.push({ order, rule, occurrence: plan.send.decision.occurrence, moment: plan.send.decision.moment, intent: modeOf(order.labId) === "LIVE" ? batchIntentOf(rule) : null });
    }
  }

  if (sends.length > 0) {
    const details = await fetchOrderContactDetails(sends.map((s) => s.order.id)).catch(() => null);
    // Never send with "not on file" placeholders: an order whose details could
    // not be read waits for the next pass (nothing is recorded, so it stays due).
    const unread = sends.filter((send) => !details?.has(send.order.id));
    if (unread.length) {
      result.held += unread.length;
      result.heldWhy.push(`${unread.length} without order details`);
      console.warn(`[MessageRules] order details unavailable for ${unread.length} order(s) — trying again next pass`);
      sends.splice(0, sends.length, ...sends.filter((send) => details?.has(send.order.id)));
    }
    const itemOf = (send: Send) => ({
      ...send, contact: details?.get(send.order.id) ?? null, facts: (facts.get(send.order.id) ?? NO_FACTS).values,
    });
    await deliverCombined(sends.filter((send) => send.intent), labs, itemOf, now, result);
    for (const send of sends.filter((s) => !s.intent)) {
      try {
        const config = labs.get(send.order.labId)!.config;
        const item = itemOf(send);
        const outcome = await deliverOrderMessage({ ...item, config, now });
        if (outcome.sent) {
          result.sent += 1;
          const shadowIntent = modeOf(send.order.labId) === "SHADOW" ? batchIntentOf(send.rule) : null;
          // A new order has no slot to preview against; shadow records follow-up asks only.
          if (shadowIntent && shadowIntent !== NEW_ORDER_INTENT) {
            await recordShadowBatch(config, shadowIntent, item, outcome.communicationId, now)
              .catch((error) => console.error("[MessageRules] shadow batch:", error instanceof Error ? error.message : error));
          }
        } else {
          await writeLedger(send.rule, "ORDER", send.order.id, send.order.labId, send.occurrence, "SKIPPED", outcome.reason, now);
          result.skipped += 1;
        }
      } catch (error) {
        result.failed += 1;
        console.error(`[MessageRules] "${send.rule.name}" on order ${send.order.id} failed:`, error instanceof Error ? error.message : error);
      }
    }
  }

  result.summaries = await runSummaries(rules.filter((rule) => rule.kind === "SUMMARY"), labs, orders, facts, now, result, sops);
  return result;
}

/** LabStack shows the order past PENDING/CREATED: the lab confirmed. Say so on the conversation. */
async function recordConfirmations(orders: RuleOrder[], conversations: Map<number, RuleConversation>, now: Date, result: RulesPassResult) {
  for (const order of orders) {
    const conversation = conversations.get(order.id);
    if (!conversation || isAwaitingConfirmation(order.orderStatus)) continue;
    if (conversation.status !== "WAITING_FOR_LAB_CONFIRMATION" && conversation.status !== "ESCALATED") continue;
    const moved = await prisma.labCommunicationWorkflow.updateMany({
      where: { id: conversation.id, status: { in: ["WAITING_FOR_LAB_CONFIRMATION", "ESCALATED"] } },
      data: { status: "LAB_ACCEPTED", acceptedAt: now },
    });
    if (moved.count > 0) {
      await prisma.labCommunicationOrderEvent.create({
        data: { workflowId: conversation.id, type: "LAB_ACCEPTED", actorType: "LAB", payload: { source: "LABSTACK", orderStatus: order.orderStatus }, occurredAt: now },
      });
      conversation.status = "LAB_ACCEPTED";
      result.confirmed += 1;
    }
  }
}

async function runSummaries(
  rules: MessageRule[], labs: Map<number, LiveLab>, orders: RuleOrder[], facts: Map<number, Facts>, now: Date, result: RulesPassResult,
  sops: Map<string, LiveSop>,
): Promise<number> {
  if (rules.length === 0) return 0;
  const timeZone = TIME_ZONE();
  const occurrence = summaryOccurrence(now, timeZone);
  const sent = await prisma.providerMessageLedger.findMany({
    where: { ruleId: { in: rules.map((r) => r.id) }, entityType: "LAB_SUMMARY", occurrence },
    select: { ruleId: true, entityId: true },
  });
  const done = new Set(sent.map((row) => `${row.ruleId}:${row.entityId}`));
  const dir = await loadDirectory().catch(() => null);
  // The evening list is SOP policy (params.briefings.eveningList): its time and on/off come from
  // the LAB SOP, resolved per lab, not from the rule row (27 Oct 2026).
  let count = 0;
  for (const rule of rules) {
    for (const { lab, config } of labs.values()) {
      if (inScope(rule, lab.labId, lab)) continue;
      // The morning pending-reports list repeated the SOP's combined report chase (27 Oct 2026): the SOP owns it.
      if (rule.builtInKey === "SUMMARY_PENDING_REPORTS") continue;
      let timed = rule;
      if (rule.builtInKey === "SUMMARY_TOMORROW") {
        // Resolved with the lab's tier: an API lab's evening list is off by SOP (28 Nov 2026).
        const ev = paramsFor(sops.get("LAB"), { labTier: dir ? tierOf(dir, lab.labId) : null, labId: lab.labId, storeId: null, orderType: "HOME_SAMPLE" })?.briefings?.eveningList;
        if (ev) {
          if (!ev.enabled) continue;
          const [h, m] = ev.at.split(":").map(Number);
          timed = { ...rule, summaryHour: h, summaryMinute: m };
        }
      }
      if (!summaryDue(timed, now, timeZone, done.has(`${rule.id}:${lab.labId}`))) continue;
      try {
        const outcome = await sendSummary(rule, config, orders.filter((o) => o.labId === lab.labId), facts, now, occurrence);
        if (outcome === "sent") count += 1;
        else if (outcome === RETRY) { result.held += 1; result.heldWhy.push(`list for lab ${lab.labId} without order details`); }
        else await writeLedger(rule, "LAB_SUMMARY", lab.labId, lab.labId, occurrence, "SKIPPED", outcome, now);
      } catch (error) {
        result.failed += 1;
        console.error(`[MessageRules] summary "${rule.name}" for lab ${lab.labId} failed:`, error instanceof Error ? error.message : error);
      }
    }
  }
  return count;
}

const RETRY = "retry: order details unavailable";

async function summaryText(rule: MessageRule, config: NonApiLabConfig, labOrders: RuleOrder[], facts: Map<number, Facts>, now: Date) {
  const timeZone = TIME_ZONE();
  const matched = labOrders.filter((order) => summaryMatches(rule, order, (facts.get(order.id) ?? NO_FACTS).kinds, now, timeZone));
  const details = matched.length ? await fetchOrderContactDetails(matched.map((o) => o.id)).catch(() => null) : null;
  const unavailable = matched.length > 0 && details === null;
  const confirmedInChat = new Set(matched.filter((o) => (facts.get(o.id) ?? NO_FACTS).kinds.has("confirmed")).map((o) => o.id));
  const entries = await buildEntries(matched, details, confirmedInChat);
  // The entry wording is styled per lab (a trial variant for some labs), like the message around it.
  const sameDay = rule.summaryScope === "APPOINTMENT_TOMORROW" || rule.summaryScope === "APPOINTMENT_TODAY";
  const entryKey = sameDay ? "SUMMARY_ENTRY_TOMORROW" : "SUMMARY_ENTRY_PAST";
  const entry = await styledBody(entryKey, `LAB:${config.labId}`).catch(() => null);
  const bodies = entry ? (sameDay ? { tomorrow: entry.body } : { past: entry.body }) : {};
  return { matched, unavailable, variables: summaryVariables(config.labName, rule, entries, now, timeZone, bodies), styles: entry ? [{ key: entryKey, variantId: entry.variantId }] : [] };
}

async function sendSummary(rule: MessageRule, config: NonApiLabConfig, labOrders: RuleOrder[], facts: Map<number, Facts>, now: Date, occurrence: number): Promise<"sent" | string> {
  const { matched, unavailable, variables, styles } = await summaryText(rule, config, labOrders, facts, now);
  if (matched.length === 0 && rule.skipWhenEmpty) return "nothing to list";
  // Same as single messages: no list full of "not on file" — try again next pass.
  if (unavailable) return RETRY;
  const outcome = await deliverSummary({ rule, config, variables, occurrence, now, styles, orderIds: matched.map((o) => o.id) });
  return outcome.sent ? "sent" : outcome.reason;
}

async function writeLedger(rule: MessageRule, entityType: string, entityId: number, labId: number, occurrence: number, outcome: string, detail: string, now: Date) {
  // Already recorded (another pass, or the lab answered twice) is fine — that is what the unique key is for.
  await prisma.providerMessageLedger.createMany({
    data: [{ ruleId: rule.id, ruleVersion: rule.version, entityType, entityId, labId, occurrence, outcome, shadow: false, detail, createdAt: now }],
    skipDuplicates: true,
  });
}

/** Stop a rule's repeats for an order: the lab answered. */
export async function recordAnswered(ruleId: string, orderId: number, labId: number, detail: string, now = new Date()) {
  const rule = await prisma.providerMessageRule.findUnique({ where: { id: ruleId } });
  if (!rule) return;
  await writeLedger(toMessageRule(rule), "ORDER", orderId, labId, 0, "ANSWERED", detail, now);
}

// ── For the pages ────────────────────────────────────────────────────────

/**
 * Dry run of one rule against the open orders now. ORDER rules: how many
 * orders it would message on the next pass, later, never (too late), or
 * already has. SUMMARY rules: how many labs and orders the list would cover.
 */
export async function previewRule(rule: MessageRule, now = new Date()) {
  const labs = await loadLiveLabs();
  const orders = await fetchOpenOrders([...labs.keys()], now);
  const ids = orders.map((o) => o.id);
  const [conversations, ledger, facts] = await Promise.all([
    loadConversations(ids),
    rule.id ? loadLedger([rule.id], ids) : Promise.resolve(new Map<string, LedgerState>()),
    loadFacts(ids),
  ]);
  const counts = { checked: orders.length, sendNow: 0, tooLate: 0, later: 0, done: 0, summaryLabs: 0, summaryOrders: 0 };
  const timeZone = TIME_ZONE();
  if (rule.kind === "SUMMARY") {
    for (const { lab } of labs.values()) {
      if (inScope({ ...rule, isActive: true }, lab.labId, lab)) continue;
      counts.summaryLabs += 1;
      counts.summaryOrders += orders.filter((o) => o.labId === lab.labId && summaryMatches(rule, o, (facts.get(o.id) ?? NO_FACTS).kinds, now, timeZone)).length;
    }
    return counts;
  }
  const untimed = { ...rule.triggerCondition, minutesSinceCreated: undefined, minutesSinceStatusUpdated: undefined, minutesAfterAppointment: undefined, minutesBeforeAppointment: undefined };
  for (const order of orders) {
    const decision = decideRule({ ...rule, isActive: true }, order, {
      lab: labs.get(order.labId)?.lab,
      conversation: conversations.get(order.id),
      ledger: ledger.get(`${rule.id}:${order.id}`) ?? EMPTY_LEDGER,
      facts: (facts.get(order.id) ?? NO_FACTS).kinds,
      now,
      timeZone,
    });
    if (decision.kind === "SEND") counts.sendNow += 1;
    else if (decision.kind === "MISS" || decision.kind === "LAPSE") counts.tooLate += 1;
    else if (decision.kind === "WAIT") counts.later += 1;
    else if (decision.reason === "all sends done") counts.done += 1;
    else if (labs.has(order.labId) && conditionMatches(untimed, order, now).matches && triggerMoment(rule.triggerCondition, order).getTime() > now.getTime()) {
      counts.later += 1;
    }
  }
  return counts;
}

/** The summary a lab would get from a rule right now — to preview, or to send immediately. */
export async function summaryForLab(ruleId: string, labId: number, options: { send?: boolean } = {}, now = new Date()) {
  const row = await prisma.providerMessageRule.findUnique({ where: { id: ruleId } });
  if (!row || row.kind !== "SUMMARY") throw new Error("Not a summary rule");
  const rule = toMessageRule(row);
  const live = (await loadLiveLabs()).get(labId);
  if (!live) throw new Error("This lab is not configured, active and reachable");
  const orders = await fetchOpenOrders([labId], now);
  const facts = await loadFacts(orders.map((o) => o.id));
  const { matched, variables } = await summaryText(rule, live.config, orders, facts, now);
  if (!options.send) {
    const preview = await deliverSummary({ rule, config: live.config, variables, occurrence: 0, now, previewOnly: true });
    return { text: preview.text ?? null, orders: matched.length, sent: false };
  }
  // A manual send is its own occurrence, so it never uses up the day's slot.
  const outcome = await deliverSummary({ rule, config: live.config, variables, occurrence: -Math.floor(now.getTime() / 1000), now });
  return { text: outcome.text ?? null, orders: matched.length, sent: outcome.sent };
}

type Send = { order: RuleOrder; rule: MessageRule; occurrence: number; moment: Date; intent: string | null };

/**
 * LIVE labs: one message per lab and intent for everything due at this slot.
 * A lab gets at most `maxBatchesPerSlot` combined messages per slot; the rest
 * (lowest-ranked intents) wait for the next one — their catch-up window
 * allows for it.
 */
async function deliverCombined(
  sends: Send[], labs: Map<number, LiveLab>, itemOf: (send: Send) => BatchItemInput, now: Date, result: RulesPassResult,
) {
  if (sends.length === 0) return;
  const byLab = new Map<number, Map<string, Send[]>>();
  for (const send of sends) {
    const intents = byLab.get(send.order.labId) ?? new Map<string, Send[]>();
    intents.set(send.intent!, [...(intents.get(send.intent!) ?? []), send]);
    byLab.set(send.order.labId, intents);
  }
  const slotStart = currentSlot(now, TIME_ZONE());
  const dayStart = startOfLocalDay(now, TIME_ZONE());
  for (const [labId, intents] of byLab) {
    const config = labs.get(labId)!.config;
    const already = await prisma.providerBatch.count({ where: { labId, shadow: false, createdAt: { gte: slotStart } } });
    let allowance = Math.max(0, config.maxBatchesPerSlot - already);
    // Per-day cap (manager escalations exempt): over it, items wait for tomorrow's first slot.
    // New-order messages count in the day's total but are never held by it, nor
    // by a slot or the per-slot cap: the lab must hear about an order promptly.
    let today = await prisma.providerBatch.count({ where: { labId, shadow: false, intent: { not: "ESCALATION" }, createdAt: { gte: dayStart } } });
    for (const [intent, pending] of [...intents].sort((a, b) => intentRank(a[0]) - intentRank(b[0]))) {
      const uncapped = intent === NEW_ORDER_INTENT;
      // Only inside one of this ask's slots (a held item waits for the next one) —
      // except an item whose next slot would miss its visit: it goes now.
      const group = uncapped || isSlotOpen(intent, now, TIME_ZONE()) ? pending : pending.filter((send) => slotMissesVisit(intent, now, send.order.appointmentTime, TIME_ZONE()));
      if (pending.length > group.length) {
        result.held += pending.length - group.length;
        result.heldWhy.push(`${intent}×${pending.length - group.length} wait for ${formatTime(nextSlot(intent, now, TIME_ZONE()))} (lab ${labId})`);
      }
      if (group.length === 0) continue;
      if (!uncapped && allowance <= 0) { result.held += group.length; result.heldWhy.push(`${intent}×${group.length} over the per-slot cap (lab ${labId})`); continue; }
      if (!uncapped && intent !== "ESCALATION" && today >= config.maxMessagesPerDay) { result.held += group.length; result.heldWhy.push(`${intent}×${group.length} over the day cap (lab ${labId})`); continue; }
      try {
        const outcome = await deliverBatch({ config, intent, items: group.map(itemOf), now });
        if (outcome.sent) { result.combined += 1; result.sent += group.length; if (!uncapped) allowance -= 1; if (intent !== "ESCALATION") today += 1; }
        else if (outcome.sendSingly) {
          // The combined template is paused: these orders go as single messages.
          for (const send of group) {
            const single = await deliverOrderMessage({ ...itemOf(send), config, now });
            if (single.sent) result.sent += 1;
            else {
              await writeLedger(send.rule, "ORDER", send.order.id, labId, send.occurrence, "SKIPPED", single.reason, now);
              result.skipped += 1;
            }
          }
        } else {
          for (const send of group) await writeLedger(send.rule, "ORDER", send.order.id, labId, send.occurrence, "SKIPPED", outcome.reason, now);
          result.skipped += group.length;
        }
      } catch (error) {
        result.failed += group.length;
        console.error(`[MessageRules] combined ${intent} for lab ${labId} failed:`, error instanceof Error ? error.message : error);
      }
    }
  }
}
