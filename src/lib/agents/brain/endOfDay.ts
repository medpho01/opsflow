/**
 * The end-of-day summary to each API lab (28 Nov 2026, head of ops): an API lab has tomorrow's orders in
 * its own system, so the evening list is noise to it; what makes it accountable is today's numbers,
 * sent to its group the same evening.
 *
 *   Orange Health - Bangalore · today, Fri 28 Nov
 *   Visits: 64 · on time: 58 (91%)
 *   Not done on time: 6 — 2 over an hour late · 1 patient missed · 3 still not collected
 *   Our questions: 12 · answered 11 · median reply 4 min
 *
 * "On time" is collected within 60 min of the slot (the lab's or LabStack's word, whichever came first);
 * cancelled and rescheduled visits are left out. The questions are the agent's combined messages to the
 * lab today and their answers (scorecard.ts). Labs whose SOP has briefings.endOfDay on (API labs, by
 * default); a LIVE lab desk sends it, a SHADOW one records it. Once per lab per day.
 */
import prisma from "@/lib/db/client";
import { TIME_ZONE } from "@/lib/provider-rules/format";
import { atLocal } from "@/lib/provider-rules/batching";
import { loadDirectory, tierOf } from "../directory";
import { loadGuardState } from "../guard/guard";
import { enqueueOutbox } from "../executors/dispatcher";
import { loadLiveSops, paramsFor } from "../sop/load";
import { loadLabWeek, SCORECARD_ASK } from "./scorecard";

const MIN = 60_000;
const ON_TIME_MIN = 60;

export type DayVisit = { status: string; slot: Date; collectedAt: Date | null; missed: boolean };
export type DayNumbers = { visits: number; onTime: number; late: number; missed: number; pending: number; asks: number; answered: number; medianReplyMin: number | null };

/** Today's numbers from the visits and the asks. Pure. */
export function dayNumbers(visits: DayVisit[], asks: Array<{ sentAt: Date; repliedAt: Date | null }>): DayNumbers {
  const counted = visits.filter((v) => !["CANCELED", "CANCELLED", "RESCHEDULED"].includes(v.status));
  const onTime = counted.filter((v) => v.collectedAt && v.collectedAt.getTime() - v.slot.getTime() <= ON_TIME_MIN * MIN).length;
  const late = counted.filter((v) => v.collectedAt && v.collectedAt.getTime() - v.slot.getTime() > ON_TIME_MIN * MIN).length;
  const missed = counted.filter((v) => !v.collectedAt && v.missed).length;
  const pending = counted.length - onTime - late - missed;
  const mins = asks.filter((a) => a.repliedAt).map((a) => (a.repliedAt!.getTime() - a.sentAt.getTime()) / MIN).sort((a, b) => a - b);
  return { visits: counted.length, onTime, late, missed, pending, asks: asks.length, answered: mins.length, medianReplyMin: mins.length ? Math.round(mins[Math.floor(mins.length / 2)]) : null };
}

/** The message. Pure. */
export function dayText(labName: string, dayLabel: string, n: DayNumbers): string {
  const pct = n.visits ? ` (${Math.round((100 * n.onTime) / n.visits)}%)` : "";
  const notDone = n.late + n.missed + n.pending;
  const parts = [n.late ? `${n.late} over an hour late` : "", n.missed ? `${n.missed} patient missed` : "", n.pending ? `${n.pending} still not collected` : ""].filter(Boolean);
  return [
    `{{coordinator}} *${labName}* · today, ${dayLabel}`,
    `Visits: ${n.visits} · on time: ${n.onTime}${pct}`,
    notDone ? `Not done on time: ${notDone} — ${parts.join(" · ")}` : "Every visit done on time — thank you.",
    n.asks ? `Our questions: ${n.asks} · answered ${n.answered}${n.medianReplyMin != null ? ` · median reply ${n.medianReplyMin} min` : ""}` : "",
  ].filter(Boolean).join("\n");
}

export type EndOfDayCard = { labId: number; labName: string; desk: string; text: string };

/** Each API lab's summary for today, built and not sent (scripts/eod-preview.ts shows them). */
export async function buildEndOfDay(now = new Date()): Promise<{ start: Date; cards: EndOfDayCard[] }> {
  const tz = TIME_ZONE();
  const cards: EndOfDayCard[] = [];
  const start = atLocal(now, tz, 0, 0);
  const end = new Date(start.getTime() + 24 * 3_600_000);
  const dayLabel = now.toLocaleDateString("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short" });
  const [dir, state, sops] = await Promise.all([loadDirectory(), loadGuardState(), loadLiveSops()]);
  for (const lab of dir.labs.values()) {
    const sop = paramsFor(sops.get("LAB"), { labTier: tierOf(dir, lab.labId), labId: lab.labId, storeId: null, orderType: "HOME_SAMPLE" });
    if (!sop?.briefings?.endOfDay?.enabled || !lab.groupJid) continue;
    const desk = state.desks.get(`LAB:LAB:${lab.labId}`) ?? "OFF";
    if (desk === "OFF") continue;
    const journeys = await prisma.agentJourney.findMany({
      where: { labId: lab.labId, consoleSnapshot: { path: ["appointmentTime"], gte: start.toISOString() } },
      select: { consoleSnapshot: true, checkpoints: { where: { name: { in: ["sample_collected", "patient_visited"] }, status: "MET" }, select: { metAt: true } }, events: { where: { kind: "console_change" }, select: { payload: true } } },
    });
    const visits: DayVisit[] = [];
    for (const j of journeys) {
      const snap = (j.consoleSnapshot ?? {}) as { appointmentTime?: string | null; orderStatus?: string };
      const slot = snap.appointmentTime ? new Date(snap.appointmentTime) : null;
      if (!slot || slot < start || slot >= end || slot > now) continue;
      const collectedAt = j.checkpoints.map((c) => c.metAt).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
      const missed = snap.orderStatus === "PATIENT_MISSED" || j.events.some((e) => (e.payload as { to?: { status?: string } } | null)?.to?.status === "PATIENT_MISSED");
      visits.push({ status: snap.orderStatus ?? "", slot, collectedAt, missed });
    }
    if (!visits.length) continue;
    const week = { start, end, label: dayLabel };
    const asks = (await loadLabWeek(lab.labId, lab.labName, week, now).catch(() => null))?.asks ?? [];
    cards.push({ labId: lab.labId, labName: lab.labName, desk, text: dayText(lab.labName, dayLabel, dayNumbers(visits, asks)) });
  }
  return { start, cards };
}

export async function runLabEndOfDay(now = new Date()): Promise<{ labs: number; sent: number; recorded: number }> {
  const result = { labs: 0, sent: 0, recorded: 0 };
  const { start, cards } = await buildEndOfDay(now);
  for (const { labId, desk, text } of cards) {
    result.labs += 1;
    const idemKey = `eod:${labId}:${start.toISOString().slice(0, 10)}`;
    if (desk === "SHADOW") {
      const exists = await prisma.providerBatch.findFirst({ where: { labId, intent: SCORECARD_ASK, shadow: true, slotAt: now }, select: { id: true } });
      if (!exists) await prisma.providerBatch.create({ data: { labId, intent: SCORECARD_ASK, slotAt: now, shadow: true, recipient: "LAB", itemCount: 1, text: text.replace("{{coordinator}}", "Team"), items: [{ n: 1, orderId: 0, ruleId: "agent:eod", occurrence: 1, communicationId: null, line: text }] } });
      result.recorded += 1;
      continue;
    }
    const { queued } = await enqueueOutbox({ counterparty: `LAB:${labId}`, ask: SCORECARD_ASK, orderId: 0, journeyId: null, actionId: null, windowFrom: now, windowTo: new Date(now.getTime() + 2 * 3_600_000), urgent: true, immediate: true, idemKey, line: { orderId: 0, patientName: null, appointment: null }, text, extra: { eod: true } });
    if (queued) result.sent += 1;
  }
  return result;
}
