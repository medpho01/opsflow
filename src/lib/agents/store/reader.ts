/**
 * The Store desk reader (FR-9.1, 9.2): every store-group message since the
 * last pass is classified (intent) and linked to an order (console ids the
 * gateway already validated, lab refs via Order.labOrderId, a quoted message,
 * or the one order this store was told about in the last 3 h). A linked
 * message becomes a `store_message` event on the order's journey, which
 * decides the outcome. An unlinked question gets one ask for the order id.
 *
 * Patterns do the classifying (ported from the store bot's classifier, which
 * ran on 12k real messages); a model, when a key is set, decides only the
 * ambiguous ones.
 */
import prisma from "@/lib/db/client";
import { labstackWorkerQuery } from "@/lib/db/labstack";
import { isAutomated, loadTeam, makeTeamMatcher } from "@/lib/wa/team";
import { recordJourneyEvent, wakeJourney } from "../journey/run";
import { readMessage } from "../reader/read";
import { contextFor } from "../reader/context";
import { openThread, openThreadOrders, teamAnswered, threadForNudge, whichOrderQuestion, THREAD_KINDS } from "./threads";
import { enqueueOutbox } from "../executors/dispatcher";
import { liveStoreBody } from "../executors/storeReply";
import { guard, loadGuardState } from "../guard/guard";
import { fetchOrderSnapshot } from "../journey/window";
import { deskHandle, deskStores } from "./desk";
import { recentNamedOrders, resolveNudge } from "./nudge";
import { ABOUT_THE_BOT_RE, addressedTeamMember, complaintSignal, humanSpokeAbout, labChaseable, makeLabScope } from "./scope";

export type StoreIntent = "status" | "report" | "slot" | "reschedule" | "cancel" | "change_tests" | "new_booking" | "serviceability" | "complaint" | "noise" | "other";

const FIRST_RUN_LOOKBACK_MS = 60 * 60_000;
const ONLY_OPEN_WINDOW_MS = 3 * 3_600_000;
const ACK_RE = /^\s*(ok|okay|okk|thanks?|thank you|thx|noted|sure|done|👍|🙏|✅|great|fine|received|alright|checking|will check|let me check|on it|looking into it|checking with (the )?(user|customer|cx)|sure sir|yes please|yes)[\s.!]*$/i;
const REF_RE = /\b([A-Z]{2,4}\d{5,9}|[A-Z]{2,5}[A-Z0-9]{4,8})\b/g;

export function classifyStoreMessage(text: string): { intent: StoreIntent; sure: boolean } {
  const t = text.toLowerCase();
  if (ACK_RE.test(text)) return { intent: "noise", sure: true };
  if (/escalat|frustrat|angry|upset|very bad|worst|unacceptable|disappoint|complain|rude|misbehav|rca|root cause|why (is|so) (much )?delay|again and again/.test(t)) return { intent: "complaint", sure: true };
  if (/(check|confirm|follow ?up) with the lab|make sure|ensure|please follow ?up|kindly follow ?up/.test(t) && !/reschedul|cancel/.test(t)) return { intent: "status", sure: true };
  if (/reschedul|re-schedul|new slot|change (the )?(slot|time|date)|postpone|prepone|shift (it|the slot)|\b(please |kindly )?(schedule|book|arrange|allot)\b[^.\n]{0,40}\b(at|for)\s*\d{1,2}(:\d{2})?\s*(am|pm)?/.test(t)) return { intent: "reschedule", sure: true };
  if (/why (was|is|did) .{0,30}cancel|asking why/.test(t)) return { intent: "status", sure: true };
  if (/(please|pls|kindly|can you|want to|need to|asked to|wants? to).{0,20}cancel|cancel (this|the|it)( (order|request|booking))?|cancellation/.test(t) && !/cancelled (by|it|the)|got cancelled|marked cancel/.test(t)) return { intent: "cancel", sure: true };
  if (/\badd\b.{0,30}\b(test|dengue|h1n1|cbc|hba1c|vitamin|package)|change (the )?package|package should be|remove (the )?test|include .{0,20}test/.test(t)) return { intent: "change_tests", sure: true };
  if (/upload.*report|report.*(upload|pending|ready|share|awaited|missing|not received)|share.*report|tat.*(breach|over|exceed)|reports? not|complete reports?|partial report|missing (in|from) (the )?report/.test(t)) return { intent: "report", sure: true };
  if (/serviceab|non.?servic|not servic|no labs? found|alternate lab|pincode.{0,20}(possible|serviceable|check)/.test(t)) return { intent: "serviceability", sure: true };
  if (/\bslot/.test(t) && !/status/.test(t)) return { intent: "slot", sure: false };
  if (/status|any update|update\??\s*$|what.*happen|collected\??|confirmed\??|phlebo (at|reached|location|where)|is (it|this) done|when will/.test(t)) return { intent: "status", sure: true };
  if (/please (proceed|process|create|book|arrange)|(kindly|pls) (proceed|process|create|book|arrange)|create (a )?(request|order|booking)|new (booking|order)|book (a|an) (test|order)/.test(t)) return { intent: "new_booking", sure: true };
  return { intent: "other", sure: false };
}

export type StoreReaderResult = { read: number; linked: number; answered: number; tasks: number; review: number };

/** Order ids a store writes in a message: 5–6 digits, not part of a longer number (a phone, a lab ref). */
export const EXPLICIT_ID_RE = /(?<![\dA-Za-z+])#?(\d{5,6})(?![\dA-Za-z])/g; // not the digits inside VL149129
export function explicitOrderIds(text: string): number[] {
  // A phone number written with spaces or dashes ("98765 43210") is not two order ids — but two
  // order ids are written the same way ("93807 93811 please share the invoices", Plum, 26 Oct
  // 2026). It is a phone only when it looks like one: a +/country code, no spaces, or a phone
  // word just before it.
  const withoutPhones = text.replace(/\+?\d[\d\s-]{8,}\d/g, (match, offset: number) => {
    const before = text.slice(Math.max(0, offset - 24), offset);
    const phone = match.startsWith("+") || /^(91|0)[\s-]/.test(match) || !/\s/.test(match)
      || /\b(call|mob|mobile|phone|ph|contact|number|no|num|whatsapp|wa)\b[\s.:#-]*$/i.test(before);
    return phone ? " " : match;
  });
  return [...new Set([...withoutPhones.matchAll(EXPLICIT_ID_RE)].map((m) => Number(m[1])))];
}

/**
 * Which order a store message is about. Never the group's "active thread": the
 * gateway tags a message with the thread's order when it names none (idType
 * CONTEXT), and in a busy store group that pinned every question to one order
 * (Plum, 24 Oct 2026). Only an id the store wrote, a quoted message's order, or
 * the one order we asked them about counts.
 */
/**
 * The order ids the model read that may be added to a store message's own: only ids the store
 * wrote in the message it quoted (the message itself is already searched). An id the model took
 * from the group's other messages is never one (26 Oct 2026).
 */
export function modelIdsToTrust(modelIds: Array<number | undefined>, text: string, quotedText: string | null): number[] {
  const own = new Set(explicitOrderIds(text));
  const quoted = new Set(explicitOrderIds(quotedText ?? ""));
  return [...new Set(modelIds.filter((x): x is number => typeof x === "number" && quoted.has(x) && !own.has(x)))];
}

/**
 * The ids a store wrote, in the order it wrote them, that are this store's orders. Every one
 * counts ("93807 93811 — please share the invoices" is about both); never "the newest".
 */
export async function writtenOrders(text: string, storeId: number): Promise<number[]> {
  const written = explicitOrderIds(text);
  if (!written.length) return [];
  const rows = await labstackWorkerQuery<{ id: number }>(`SELECT id FROM public."Order" WHERE id = ANY($1::int[]) AND "storeId" = $2`, [written, storeId]).catch(() => []);
  const mine = new Set(rows.map((r) => r.id));
  return written.filter((id) => mine.has(id));
}

/** Every order a store message is about (see linkOrder). */
async function linkOrders(message: Parameters<typeof linkOrder>[0], storeId: number, now: Date): Promise<Array<{ orderId: number; via: string }>> {
  const written = await writtenOrders(message.text, storeId);
  if (written.length) return written.slice(0, 5).map((orderId) => ({ orderId, via: "ORDER_ID" }));
  // "Any update on this?" quoting a message that named two orders is about both (28 Oct 2026:
  // #87647 was answered, #87648 in the same quoted message was not). Every id or none.
  if (message.replyToWaId) {
    const quoted = await prisma.waMessage.findUnique({ where: { waMsgId: message.replyToWaId }, select: { text: true } }).catch(() => null);
    const quotedIds = quoted ? await writtenOrders(quoted.text, storeId) : [];
    if (quotedIds.length) return quotedIds.slice(0, 5).map((orderId) => ({ orderId, via: "QUOTED" }));
  }
  const one = await linkOrder(message, storeId, now);
  return one ? [one] : [];
}

async function linkOrder(message: { orderIds: number[]; idType: string | null; idVia: string | null; refIds: string[]; text: string; replyToWaId: string | null; groupId: string }, storeId: number, now: Date): Promise<{ orderId: number; via: string } | null> {
  // An id the store wrote, checked against LabStack and this store: the first one it wrote.
  const written = await writtenOrders(message.text, storeId);
  if (written.length) return { orderId: written[0], via: "ORDER_ID" };
  // The gateway's tag, only when it came straight from a number in this message
  // ("order 93312"). Tags inherited through a reply chain have been seen to
  // disagree with their own explanation ("reply · order 93709" tagged 90381).
  const direct = message.idType === "ORDER" && /^order \d+/i.test(message.idVia ?? "");
  if (message.orderIds.length && direct) return { orderId: message.orderIds[0], via: "ORDER_ID" };
  const refs = [...new Set([...message.refIds, ...(message.text.match(REF_RE) ?? [])].map((r) => r.toUpperCase()))].filter((r) => /\d/.test(r));
  if (refs.length) {
    const rows = await labstackWorkerQuery<{ id: number }>(`SELECT id FROM public."Order" WHERE upper("labOrderId") = ANY($1::text[]) AND "storeId" = $2 ORDER BY "createdAt" DESC LIMIT 1`, [refs, storeId]).catch(() => []);
    if (rows[0]) return { orderId: rows[0].id, via: "LAB_REF" };
  }
  if (message.replyToWaId) {
    // A quoted store message: the id the store wrote in it, not its tag.
    const quoted = await prisma.waMessage.findUnique({ where: { waMsgId: message.replyToWaId }, select: { text: true } });
    const quotedIds = quoted ? explicitOrderIds(quoted.text) : [];
    if (quotedIds.length) {
      const rows = await labstackWorkerQuery<{ id: number }>(`SELECT id FROM public."Order" WHERE id = ANY($1::int[]) AND "storeId" = $2 ORDER BY "createdAt" DESC LIMIT 1`, [quotedIds, storeId]).catch(() => []);
      if (rows[0]) return { orderId: rows[0].id, via: "QUOTED" };
    }
    const ours = await prisma.waOutbound.findFirst({ where: { sentWaMsgId: message.replyToWaId }, select: { id: true } });
    if (ours) {
      const item = await prisma.agentOutboxItem.findFirst({ where: { outboundId: ours.id }, select: { orderId: true } });
      if (item) return { orderId: item.orderId, via: "QUOTED" };
    }
  }
  // A quoted message whose order is not plain is followed up its chain (nudge.ts), not guessed from
  // the one order we last wrote about.
  if (message.replyToWaId) return null;
  const recent = await prisma.agentOutboxItem.findMany({ where: { counterparty: `STORE:${storeId}`, status: "SENT", sentAt: { gte: new Date(now.getTime() - ONLY_OPEN_WINDOW_MS) } }, select: { orderId: true }, distinct: ["orderId"] });
  if (recent.length === 1) return { orderId: recent[0].orderId, via: "ONLY_OPEN" };
  return null;
}

/** Days after an order closed beyond which a store's message about it is a new request, not a status question. */
export const CLOSED_STALE_DAYS = 2;

const CLOSED_TASK: Partial<Record<StoreIntent, string>> = { report: "AGENT_REPORT_UPLOAD", reschedule: "AGENT_RESCHEDULE", cancel: "AGENT_CANCEL", change_tests: "AGENT_ORDER_CHANGE", complaint: "AGENT_COMPLAINT" };

async function answerClosedOrder(orderId: number, storeId: number, intent: StoreIntent, text: string, waMsgId: string, at: Date, state: Awaited<ReturnType<typeof loadGuardState>>, samples: Record<string, string> = {}, tagged = false): Promise<{ executed: number; review: number }> {
  const o = await fetchOrderSnapshot(orderId).catch(() => null);
  if (!o) return { executed: 0, review: 0 };
  const tz = process.env.TIMEZONE || "Asia/Kolkata";
  // A sample still owed on an order LabStack calls done: the blood report went out, the urine
  // did not ("93586 — urine samples not collected, slots?", 25 Oct 2026, REPORT_DELIVERED).
  // The same re-collection as on an open order: ask the lab now, tell the store.
  const missed = Object.entries(samples).find(([k, s]) => s === "missed" && k !== "blood")?.[0]
    ?? /\b(urine|stool|swab|sputum)\b[^.\n]{0,30}\bnot\b|\bnot collected\b/i.exec(text)?.[1]?.toLowerCase();
  if (missed && o.labId != null && intent !== "cancel") {
    const ctx = { journeyId: null, orderId, labId: o.labId, storeId, orderType: o.orderType, appointmentTime: o.appointmentTime, patientName: o.patientName, labName: o.labName, storeName: o.storeName };
    const sample = ["urine", "stool", "swab", "sputum"].includes(missed) ? missed : "a";
    const timeAsked = /\d{1,2}(:\d{2})?\s*(am|pm)/i.exec(text)?.[0] ?? null;
    const note = intent === "reschedule" && timeAsked ? `${sample} re-collection requested at ${timeAsked} — ok?` : `${sample === "a" ? "sample" : sample} pending`;
    const now = new Date();
    // A tagged team member gets three minutes to ask the lab themselves (step.ts, TAGGED_HOLD_MIN).
    const from = tagged ? new Date(now.getTime() + 3 * 60_000) : now;
    const ask = await guard({ desk: "LAB", action: "ask", params: { checkpoint: "sample_collected", orderId, labId: o.labId, attempt: 1, dueAt: now, rung: "ask", intent: "RECOLLECT", counterparty: `LAB:${o.labId}`, windowFrom: from, windowTo: new Date(now.getTime() + 8 * 3_600_000), urgent: true, forStore: true, line: { orderId, patientName: o.patientName, appointment: o.appointmentTime, labRef: o.labRef ?? null, mobile: o.mobile ?? null, area: o.area ?? null, note } }, reason: `store says the ${sample} sample was not collected on an order LabStack shows ${o.orderStatus}`, idemKey: `closed-recollect:${orderId}:${waMsgId}` }, ctx, state);
    const reply = await guard({ desk: "STORE", action: "store_reply", params: { text: `#${orderId}: the report shared was without the ${sample} sample — asking ${o.labName ?? "the lab"} for a re-collection slot now. Share a preferred time and we'll book it.`, orderId, storeId, quotedWaId: waMsgId }, reason: `${sample} sample owed on a delivered order`, idemKey: `closed-recollect-ack:${orderId}:${waMsgId}` }, ctx, state);
    let executed = 0; let review = 0;
    for (const r of [ask, reply]) { if (r.outcome === "EXECUTED") executed += 1; else if (r.outcome === "REVIEW") review += 1; }
    if (intent === "reschedule") {
      const t = await guard({ desk: "STORE", action: "create_task", params: { taskType: "AGENT_RESCHEDULE", orderId, cause: "SAMPLE_RECOLLECTION", evidence: [{ kind: "store_msg", at: at.toISOString(), text: text.slice(0, 300) }], action: `#${orderId}: book ${sample} re-collection${timeAsked ? ` at ${timeAsked}` : ""} (report was delivered without it)` }, reason: `store asked to book the ${sample} re-collection`, idemKey: `closed-recollect-task:${orderId}:${waMsgId}` }, ctx, state);
      if (t.outcome === "EXECUTED") executed += 1; else if (t.outcome === "REVIEW") review += 1;
    }
    return { executed, review };
  }
  const when = o.statusUpdatedAt ? o.statusUpdatedAt.toLocaleString("en-IN", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "earlier";
  // Not closed at all — "rescheduled since 27 Oct", "sample collected" with no journey: the store is
  // asking what is happening now, and the console's last line is not that (29 Oct 2026, #93413:
  // "please check if samples are collected" → "LabStack shows rescheduled since 27 Oct"). The lab is
  // asked when the desk can reach it; otherwise a person is tagged with the question.
  const terminal = ["REPORT_DELIVERED", "CANCELED", "CANCELLED", "PATIENT_MISSED"].includes(o.orderStatus);
  if (!terminal && ["status", "report", "slot", "other"].includes(intent)) {
    const ctx = { journeyId: null, orderId, labId: o.labId, storeId, orderType: o.orderType, appointmentTime: o.appointmentTime, patientName: o.patientName, labName: o.labName, storeName: o.storeName };
    const shows = `the console shows ${o.orderStatus.toLowerCase().replace(/_/g, " ")} since ${when}`;
    if (o.labId != null && (await labChaseable(o.labId, state.desks))) {
      const now = new Date();
      const ask = await guard({ desk: "LAB", action: "ask", params: { checkpoint: "sample_collected", orderId, labId: o.labId, attempt: 1, dueAt: now, rung: "ask", intent: "STATUS", counterparty: `LAB:${o.labId}`, windowFrom: now, windowTo: new Date(now.getTime() + 8 * 3_600_000), urgent: true, forStore: true, line: { orderId, patientName: o.patientName, appointment: o.appointmentTime, labRef: o.labRef ?? null, mobile: o.mobile ?? null, area: o.area ?? null, note: `the store asks: collected? — ${shows}` } }, reason: `store asked for ${intent} on an untracked order; ${shows}`, idemKey: `untracked-ask:${orderId}:${waMsgId}` }, ctx, state);
      const reply = await guard({ desk: "STORE", action: "store_reply", params: { template: "STORE_CHECKING", orderId, storeId, intent, quotedWaId: waMsgId }, reason: `store asked for ${intent}; the lab is being asked`, idemKey: `untracked-ack:${orderId}:${waMsgId}` }, ctx, state);
      return { executed: [ask, reply].filter((r) => r.outcome === "EXECUTED").length, review: [ask, reply].filter((r) => r.outcome === "REVIEW").length };
    }
    const h = await guard({ desk: "STORE", action: "store_handoff", params: { orderId, storeId, intent, quotedWaId: waMsgId, note: `the store asks for the latest on collection; ${shows} — please check with ${o.labName ?? "the lab"} and update here` }, reason: `store asked for ${intent} on an untracked order at a lab with no desk to chase; ${shows}`, idemKey: `untracked-handoff:${orderId}:${waMsgId}` }, ctx, state);
    return { executed: h.outcome === "EXECUTED" ? 1 : 0, review: h.outcome === "REVIEW" ? 1 : 0 };
  }
  // An order closed days ago that the store writes about again is not asking where it stands: the
  // old line reads as a brush-off or as wrong ("report delivered on 26 Sept" to a store asking for a
  // re-collection; three such answers contradicted the team in the week to 10 Nov 2026). Only "send
  // the report" is answered from the console; anything else goes to a person, tracked.
  const ctxClosed = { journeyId: null, orderId, labId: o.labId, storeId, orderType: o.orderType, appointmentTime: o.appointmentTime, patientName: o.patientName, labName: o.labName, storeName: o.storeName };
  const closedDays = o.statusUpdatedAt ? (at.getTime() - o.statusUpdatedAt.getTime()) / 86_400_000 : 99;
  if (closedDays > CLOSED_STALE_DAYS && intent !== "report") {
    const h = await guard({ desk: "STORE", action: "store_handoff", params: { orderId, storeId, intent, quotedWaId: waMsgId, note: `the store wrote about #${orderId}, closed ${Math.round(closedDays)} days ago (${o.orderStatus.toLowerCase().replace(/_/g, " ")}) — a new request, not a status question` }, reason: `store wrote about an order closed ${Math.round(closedDays)} days ago (${intent})`, idemKey: `closed-stale:${orderId}:${waMsgId}` }, ctxClosed, state);
    // A request with a task type of its own (reschedule, cancel, change, complaint) gets its task; a
    // question is tracked by the handoff's thread.
    const t = CLOSED_TASK[intent] ? await guard({ desk: "STORE", action: "create_task", params: { taskType: CLOSED_TASK[intent], orderId, cause: `STORE_${intent.toUpperCase()}_CLOSED_ORDER`, evidence: [{ kind: "store_msg", at: at.toISOString(), text: text.slice(0, 300) }], action: `#${orderId}: the store wrote about an order closed ${Math.round(closedDays)} days ago — read the message and act` }, reason: `store wrote about a long-closed order (${intent})`, idemKey: `closed-stale-task:${orderId}:${waMsgId}` }, ctxClosed, state) : null;
    const rs = [h, ...(t ? [t] : [])];
    return { executed: rs.filter((r) => r.outcome === "EXECUTED").length, review: rs.filter((r) => r.outcome === "REVIEW").length };
  }
  const line = o.orderStatus === "REPORT_DELIVERED" ? `report delivered on ${when}` : o.orderStatus === "CANCELED" || o.orderStatus === "CANCELLED" ? `cancelled on ${when}`
    : o.orderStatus === "PATIENT_MISSED" ? `marked patient missed on ${when}` : `shows ${o.orderStatus.toLowerCase().replace(/_/g, " ")} since ${when}`;
  const taskType = CLOSED_TASK[intent];
  const ctx = { journeyId: null, orderId, labId: o.labId, storeId, orderType: o.orderType, appointmentTime: o.appointmentTime, patientName: o.patientName, labName: o.labName, storeName: o.storeName };
  // The reply carries its intent so the desk's live scope applies: a complaint or a reschedule on a
  // closed order is handed to a person, not answered with the status line (28 Oct 2026: "doctor
  // consultation was not done" was answered "report delivered on 16 Oct").
  const reply = await guard({ desk: "STORE", action: "store_reply", params: { text: `#${orderId}: LabStack ${line}.${taskType ? " Raising it with the team now." : ""}`, orderId, storeId, intent, quotedWaId: waMsgId }, reason: `store asked about a closed order (${intent}); LabStack ${line}`, idemKey: `closed:${orderId}:${waMsgId}` }, ctx, state);
  let executed = reply.outcome === "EXECUTED" ? 1 : 0; let review = reply.outcome === "REVIEW" ? 1 : 0;
  if (taskType) {
    const t = await guard({ desk: "STORE", action: "create_task", params: { taskType, orderId, cause: `STORE_${intent.toUpperCase()}_CLOSED_ORDER`, evidence: [{ kind: "store_msg", at: at.toISOString(), text: text.slice(0, 300) }, { kind: "console", at: at.toISOString(), text: `LabStack ${line}` }], action: `#${orderId}: ${intent.replace("_", " ")} asked by the store; LabStack ${line}` }, reason: `store asked to ${intent.replace("_", " ")} on a closed order`, idemKey: `closed-task:${orderId}:${waMsgId}` }, ctx, state);
    executed += t.outcome === "EXECUTED" ? 1 : 0; review += t.outcome === "REVIEW" ? 1 : 0;
  }
  return { executed, review };
}

/** Before linking: the orders a message is likely about, for the reader's context only (never a link). */
async function likelyOrders(m: { orderIds: number[]; replyToWaId: string | null; groupId: string; senderJid: string | null; ts: Date }, text: string, quotedText: string | null, storeId: number): Promise<number[]> {
  const ids = [...explicitOrderIds(text), ...m.orderIds, ...explicitOrderIds(quotedText ?? "")];
  if (!ids.length && m.replyToWaId) {
    const ours = await prisma.waOutbound.findFirst({ where: { sentWaMsgId: m.replyToWaId }, select: { id: true } }).catch(() => null);
    const item = ours ? await prisma.agentOutboxItem.findFirst({ where: { outboundId: ours.id }, select: { orderId: true } }).catch(() => null) : null;
    if (item?.orderId) ids.push(item.orderId);
  }
  if (!ids.length && m.senderJid) {
    const own = await prisma.waMessage.findMany({ where: { groupId: m.groupId, senderJid: m.senderJid, ts: { gte: new Date(m.ts.getTime() - SENDER_RECENT_MS), lt: m.ts } }, select: { text: true } }).catch(() => []);
    ids.push(...explicitOrderIds(own.map((x) => x.text ?? "").join("\n")));
  }
  if (!ids.length) ids.push(...(await openThreadOrders(storeId, m.ts).catch(() => [])));
  return [...new Set(ids)].slice(0, 2);
}

const ENGAGED_WINDOW_MS = 2 * 3_600_000;
/** How far back a sender's own message naming an order carries over to their next one without an id. */
export const SENDER_RECENT_MS = 10 * 60_000;

/** Did a team member write about this order in the group recently? Then the order is theirs for now. */
async function teamEngaged(groupId: string, orderId: number, at: Date, isTeam: (sender: string, jid: string | null) => unknown): Promise<boolean> {
  return humanSpokeAbout({ groupId, orderId, from: new Date(at.getTime() - ENGAGED_WINDOW_MS), to: at, isTeam });
}

export async function runStoreReader(now = new Date()): Promise<StoreReaderResult> {
  const result: StoreReaderResult = { read: 0, linked: 0, answered: 0, tasks: 0, review: 0 };
  const groups = await prisma.waGroup.findMany({ where: { role: "SUPPORT", active: true, archivedAt: null, storeId: { not: null } }, select: { id: true, storeId: true, jid: true } });
  if (!groups.length) return result;
  const storeByGroup = new Map(groups.map((g) => [g.id, g]));
  const state = await loadGuardState();
  const liveOrShadow = new Set([...state.desks].filter(([k, v]) => k.startsWith("STORE:STORE:") && v !== "OFF").map(([k]) => Number(k.split(":")[2])));
  if (!liveOrShadow.size) return result;

  const settings = await prisma.agentSettings.upsert({ where: { id: "default" }, update: {}, create: { id: "default" } });
  const since = settings.storeWatermark ?? new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS);
  const messages = await prisma.waMessage.findMany({
    where: { groupId: { in: groups.map((g) => g.id) }, direction: "IN", fromMe: false, ts: { gt: since, lte: now } },
    orderBy: { ts: "asc" }, take: 200,
  });
  if (!messages.length) return result;
  const team = await loadTeam();
  const isTeam = makeTeamMatcher(team);
  const understands = deskStores();
  const labOnBot = makeLabScope(state.desks);
  const consumed = new Set<string>();

  for (const m of messages) {
    result.read += 1;
    const g = storeByGroup.get(m.groupId)!;
    if (!liveOrShadow.has(g.storeId!)) continue;
    if (isAutomated(m)) continue;
    let text = (m.text ?? "").trim();
    if (isTeam(m.sender, m.senderJid)) {
      // A team member answering in the store group closes the threads the answer is about.
      if (text) await teamAnswered({ storeId: g.storeId!, groupId: m.groupId, orderIds: explicitOrderIds(text), replyToWaId: m.replyToWaId, at: m.ts, sender: m.sender }).catch(() => 0);
      continue;
    }
    if (!text) continue;
    // A bare @mention asks nothing (28 Oct 2026: "@2482…" was answered with a report status).
    if (!text.replace(/@\d{6,}/g, "").replace(/[\s⁨⁩]/g, "").length) continue;
    // One message in two lines — "95226 - urine samples are not collected" then "please check
    // for slots" a moment later — is read as one: the second line carries the first's context
    // (29 Oct 2026: read alone, "please check for slots" was answered "sample collected").
    // Looking ahead, a continuation still to come joins this message and is then skipped.
    const idx = messages.indexOf(m);
    const continuationOf = !explicitOrderIds(text).length && !m.replyToWaId
      ? messages.slice(0, idx).reverse().find((x) => x.senderJid === m.senderJid && m.ts.getTime() - x.ts.getTime() <= 3 * 60_000 && explicitOrderIds(x.text ?? "").length) ?? null : null;
    if (continuationOf) {
      if (consumed.has(m.id)) continue;
      text = `${(continuationOf.text ?? "").trim()}\n${text}`;
    } else {
      const follow = messages.slice(idx + 1).filter((x) => x.senderJid === m.senderJid && x.ts.getTime() - m.ts.getTime() <= 3 * 60_000 && !x.replyToWaId && !explicitOrderIds(x.text ?? "").length && (x.text ?? "").trim() && !isTeam(x.sender, x.senderJid));
      for (const x of follow) { consumed.add(x.id); text = `${text}\n${(x.text ?? "").trim()}`; }
    }
    // The reader (model first, patterns as fallback) fills in the form: orders, samples, request, ack.
    const quoted = m.replyToWaId ? await prisma.waMessage.findUnique({ where: { waMsgId: m.replyToWaId }, select: { text: true, sender: true, senderJid: true, fromMe: true } }).catch(() => null) : null;
    // The order it is likely about, and what is open on it and was just said (context.ts): read alone,
    // "11:45 works" after the lab's slots was chatter (30 Oct 2026).
    const context = await contextFor(await likelyOrders(m, text, quoted?.text ?? null, g.storeId!), m.ts, {}).catch(() => "");
    const reading = await readMessage({ side: "store", text, quotedText: quoted?.text ?? null, scope: { storeId: g.storeId, groupId: m.groupId }, context });
    let intent: StoreIntent = reading.ack || reading.request.kind === "none" ? "noise" : reading.request.kind === "details" ? "other" : reading.request.kind;
    if (intent === "noise") continue;
    // A grievance ("samples collected but cancelled", "consultation was not done") is a complaint
    // whatever else it looks like: the store knows the status and is unhappy with it (28 Oct 2026).
    if (["status", "report", "slot", "other"].includes(intent) && complaintSignal(text)) intent = "complaint";
    // A message for a named person — "@Veena please check", "@Abhishek as discussed", a reply to a
    // person's message — is theirs. The request is tracked (the team is reminded if it goes
    // unanswered) but the desk neither answers nor chases on it (28 Oct 2026: it answered three).
    const addressed = await addressedTeamMember(text, team).catch(() => null);
    // A reply to a team member's message (typed by hand, not one of ours from the console or the
    // agent). A store quoting its own earlier question is only a nudge, and that is ours.
    const quotedOurs = !!m.replyToWaId && !!(await prisma.waOutbound.findFirst({ where: { sentWaMsgId: m.replyToWaId }, select: { id: true } }));
    const inHumanThread = !!quoted && !quotedOurs && (quoted.fromMe || !!isTeam(quoted.sender, quoted.senderJid));
    // "Is this message through Bot or what??" is about the desk, for a person (28 Oct 2026).
    const aboutTheBot = ABOUT_THE_BOT_RE.test(text) && /\?/.test(text);
    // Plum tags a team member on nearly every request ("… let us know the slots available @Deepali"). A
    // request that needs the lab is still the desk's — after a short hold for the person (step.ts);
    // only a tag on anything else ("as discussed, shared the details") stays theirs (2 Nov 2026, #96025).
    const needsLab = ["status", "report", "slot", "reschedule", "cancel"].includes(intent) || /\b(urine|stool|sputum|swab)\b[^.\n]{0,40}\b(not|pending|missed|left)\b|\bnot collected\b/i.test(text);
    const forPerson = inHumanThread || aboutTheBot || (!!addressed && !needsLab);
    // The model's ids count only when the store wrote them, here or in the message it quoted: the
    // model learns from the group's recent messages and has returned an order from those instead
    // (26 Oct 2026: "94301 - RNR" linked to 94188, "93807 93811 …" to 93412).
    const readIds = modelIdsToTrust(reading.orders.map((o) => o.orderId), text, quoted?.text ?? null);
    let links = await linkOrders({ orderIds: m.orderIds, idType: m.idType ?? null, idVia: m.idVia ?? null, refIds: m.refIds, text: readIds.length ? `${text} ${readIds.join(" ")}` : text, replyToWaId: m.replyToWaId, groupId: m.groupId }, g.storeId!, now);
    // A nudge with no order id ("is this done?", "any update?") is about the thread it quotes, or
    // the only open one in this group (27 Oct 2026: half of Plum's messages are such nudges).
    let thread: { id: string; kind: string; waitingOn: string; openedAt: Date } | null = null;
    // A number written like an order id that is not one of this store's orders is a wrong id, not
    // a nudge: it never falls through to "the open thread" (27 Oct 2026: "#122009" linked to #94389).
    const wroteAnId = explicitOrderIds(text).length > 0;
    let candidates: number[] = [];
    if (!links.length && !wroteAnId) {
      // The quote chain first ("Is this done?" → "Reschedule tomorrow" → our alert on #101958), then
      // the sender's own last request (nudge.ts, 28 Nov 2026); then the open threads.
      const r = await resolveNudge({ storeId: g.storeId!, groupId: m.groupId, senderJid: understands.has(g.storeId!) ? m.senderJid : null, replyToWaId: m.replyToWaId, at: m.ts, written: writtenOrders }).catch(() => null);
      if (r?.orderId) {
        links = [{ orderId: r.orderId, via: r.via ?? "NUDGE" }];
        thread = await prisma.agentThread.findFirst({ where: { storeId: g.storeId!, orderId: r.orderId, status: "OPEN" }, orderBy: { openedAt: "desc" }, select: { id: true, kind: true, waitingOn: true, openedAt: true } }).catch(() => null);
      } else if (r?.candidates.length) candidates = r.candidates;
      if (!links.length && !candidates.length) {
        const t = await threadForNudge({ storeId: g.storeId!, replyToWaId: m.replyToWaId, at: m.ts }).catch(() => null);
        if (t) { links = [{ orderId: t.orderId, via: "THREAD" }]; thread = t; }
        else if (!m.replyToWaId) candidates = await openThreadOrders(g.storeId!, m.ts).catch(() => []);
      }
    }
    // "Can you add insulin resistance?" a few minutes after the same person named #95226 three times
    // is about #95226 — never "Which order is this about?" (29 Oct 2026). Only when that sender named
    // exactly one of this store's orders in the last 10 minutes.
    if (!links.length && !wroteAnId && !candidates.length && m.senderJid) {
      const recentOwn = await prisma.waMessage.findMany({ where: { groupId: m.groupId, senderJid: m.senderJid, direction: "IN", ts: { gte: new Date(m.ts.getTime() - SENDER_RECENT_MS), lt: m.ts } }, select: { text: true } }).catch(() => []);
      const named = await writtenOrders(recentOwn.map((x) => x.text ?? "").join("\n"), g.storeId!);
      if (named.length === 1) links = [{ orderId: named[0], via: "SENDER_RECENT" }];
    }
    // "2251875 - @Gokul to follow up": the store tagging its own colleague is not asking us.
    if (!links.length && /@\d{5,}/.test(text) && !addressed) continue;
    const link = links[0] ?? null;
    await prisma.waMessage.update({ where: { id: m.id }, data: { intent: `STORE_${intent.toUpperCase()}` } }).catch(() => undefined);
    // A follow-up that could be about two or three orders: the desk reads the thread and the evidence
    // for each, and answers the one it can tell or hands it to a person. Before 28 Nov 2026 such a
    // message got nothing at all at a store whose desk understands.
    if (!link && candidates.length && understands.has(g.storeId!) && !forPerson && state.desks.get(`STORE:STORE:${g.storeId}`) === "LIVE") {
      const done = await deskHandle({ message: { id: m.id, waMsgId: m.waMsgId, groupId: m.groupId, senderJid: m.senderJid, ts: m.ts, text, quotedText: quoted?.text ?? null }, storeId: g.storeId!, orderIds: candidates, tagged: !!addressed, inferred: !m.replyToWaId, state, isTeam, now })
        .catch((error) => { console.error(`[Agents] store pass: desk failed on ${m.id}:`, error instanceof Error ? error.message : error); return null; });
      if (done) { result.answered += done.executed; result.review += done.review; continue; }
    }
    if (!link) {
      // Ask once for the order id (FR-9.2), only for questions that need one — and never inside a
      // thread with a person: a reply to a message that is not ours is theirs to handle. A nudge
      // that could mean two or three open threads is asked which ("#a or #b?").
      // Never for a store whose desk understands the thread (desk.ts): "Which order is this about?" read
      // as the bot not following the conversation (28 Nov 2026, the head of ops). A person takes it.
      if (!forPerson && !understands.has(g.storeId!) && ["status", "report", "slot", "reschedule", "cancel", "change_tests"].includes(intent) && state.desks.get(`STORE:STORE:${g.storeId}`) === "LIVE") {
        const which = whichOrderQuestion(candidates);
        const body = which ?? (wroteAnId ? await liveStoreBody("STORE_UNKNOWN_ORDER_ID") : await liveStoreBody("STORE_ASK_ORDER_ID"));
        const unknown = wroteAnId ? explicitOrderIds(text).map((id) => `#${id}`).join(", ") : "";
        await enqueueOutbox({ counterparty: `STORE:${g.storeId}`, ask: "STORE_REPLY", orderId: 0, journeyId: null, actionId: null, windowFrom: now, windowTo: new Date(now.getTime() + 2 * 3_600_000), urgent: true, idemKey: `askid:${m.id}`, line: { orderId: 0, patientName: null, appointment: null }, text: body.replace("{{ids}}", unknown), extra: { quotedWaId: m.waMsgId } }).catch(() => undefined);
      }
      continue;
    }
    // The desk that understands before it answers, where it is switched on (desk.ts). A message for
    // a person stays theirs; when the desk cannot run, the old path below takes the message.
    if (understands.has(g.storeId!) && !forPerson && state.desks.get(`STORE:STORE:${g.storeId}`) === "LIVE") {
      const engaged = (await Promise.all(links.map((l) => teamEngaged(m.groupId, l.orderId, m.ts, isTeam)))).some(Boolean);
      // An order the message neither names nor quotes is a guess the desk must confirm from the message.
      const inferred = !m.replyToWaId && links.every((l) => ["SENDER_LAST", "SENDER_LAST_MANY", "THREAD", "ONLY_OPEN", "SENDER_RECENT"].includes(l.via));
      // A guess comes with the other orders the store named today, so the desk can pick the right one.
      const orderIds = inferred ? [...new Set([...links.map((l) => l.orderId), ...(await recentNamedOrders({ groupId: m.groupId, storeId: g.storeId!, at: m.ts, written: writtenOrders, isTeam, about: text }))])].slice(0, 3) : links.map((l) => l.orderId);
      const done = engaged ? null : await deskHandle({ message: { id: m.id, waMsgId: m.waMsgId, groupId: m.groupId, senderJid: m.senderJid, ts: m.ts, text, quotedText: quoted?.text ?? null }, storeId: g.storeId!, orderIds, tagged: !!addressed, inferred, state, isTeam, now })
        .catch((error) => { console.error(`[Agents] store pass: desk failed on ${m.id}:`, error instanceof Error ? error.message : error); return null; });
      if (done) { result.linked += links.length; result.answered += done.executed; result.review += done.review; continue; }
    }
    for (const link of links) {
    result.linked += 1;
    // The request is tracked until it is closed (threads.ts); a nudge joins the thread it is about.
    const snapshot = await fetchOrderSnapshot(link.orderId).catch(() => null);
    if (!thread && THREAD_KINDS.has(intent)) await openThread({ orderId: link.orderId, storeId: g.storeId!, groupId: m.groupId, kind: intent, messageId: m.id, waMsgId: m.waMsgId, text, at: m.ts, order: snapshot });
    if (forPerson) continue;
    // A person on our side wrote about this order in the group in the last two hours ("I'll take
    // care of this"): the order is theirs for now; the desk neither answers nor chases on it.
    if (await teamEngaged(m.groupId, link.orderId, m.ts, isTeam)) continue;
    // An order with a lab the bot cannot work with (no API, no connected group with a live desk)
    // is the team's: handed over, never "checking with <lab>" (28 Oct 2026: Suburban Diagnostics).
    if (snapshot?.labId != null && !(await labOnBot(snapshot.labId))) {
      const ctx = { journeyId: null, orderId: link.orderId, labId: snapshot.labId, storeId: g.storeId!, orderType: snapshot.orderType, appointmentTime: snapshot.appointmentTime, patientName: snapshot.patientName, labName: snapshot.labName, storeName: snapshot.storeName };
      const r = await guard({ desk: "STORE", action: "store_handoff", params: { orderId: link.orderId, storeId: g.storeId, intent, quotedWaId: m.waMsgId, labNotOnBot: true }, reason: `${snapshot.labName ?? "the lab"} is not on the bot (no API, no live WhatsApp desk): the team takes this one`, idemKey: `store:${link.orderId}:${m.id}:lab-handoff` }, ctx, state).catch(() => null);
      if (r?.outcome === "EXECUTED") result.answered += 1;
      continue;
    }
    const recorded = await recordJourneyEvent(link.orderId, {
      kind: "store_message", at: m.ts, actor: "STORE",
      payload: { intent, text: text.slice(0, 500), messageId: m.id, waMsgId: m.waMsgId, via: link.via, ...(addressed ? { tagged: addressed.names.length ? addressed.names : ["(as discussed)"] } : {}), storeId: g.storeId, sender: m.sender, samples: reading.samples, requestTime: reading.request.time ?? null, readVia: reading.via, ...(thread ? { thread: { kind: thread.kind, waitingOn: thread.waitingOn, openedAt: thread.openedAt.toISOString() } } : {}) },
    }, false);
    if (recorded) {
      const r = await wakeJourney(link.orderId, "inbound");
      result.answered += r.executed; result.review += r.review;
    } else {
      // No open journey — delivered, cancelled or missed. Still an answer (Plum asked about a
      // partial report and a cancelled order on 25 Oct 2026 and heard nothing).
      try {
        const r = await answerClosedOrder(link.orderId, g.storeId!, intent, text, m.waMsgId, m.ts, state, reading.samples as Record<string, string>, !!addressed);
        result.answered += r.executed; result.review += r.review;
      } catch (error) {
        console.error(`[Agents] store pass: closed-order answer for ${link.orderId} failed:`, error instanceof Error ? error.message : error);
      }
    }
    }
  }
  await prisma.agentSettings.update({ where: { id: "default" }, data: { storeWatermark: messages[messages.length - 1].ts } });
  return result;
}
