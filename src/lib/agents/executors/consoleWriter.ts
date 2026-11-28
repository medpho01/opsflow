/**
 * Status writes (FR-3), through LabStack's Ops API (console/opsApi.ts) — 28 Nov 2026, scope agreed with
 * the head of ops: two changes only, and only at manual labs, whose status nobody else updates:
 *
 *   ORDER_SCHEDULED   the lab confirmed the order in its group (from CREATED or PENDING)
 *   SAMPLE_COLLECTED  the lab said the sample is collected, naming the order
 *
 * An API lab's status comes from its own integration and is never overridden here. Anything else, or
 * no key, or LS_OPS_API_MODE not "live", becomes what it was before: a one-click task for a person with
 * the evidence and the exact status. In shadow mode (the default) the write the agent would have made
 * is recorded beside that task (status SHADOW), so a week of shadow writes can be checked before going
 * live. Every live write is re-checked against the order as it is now, logged with its evidence, and
 * can be reverted; a failed write falls back to the task.
 */
import prisma from "@/lib/db/client";
import type { ProposedAction } from "../journey/step";
import type { ExecuteContext, ExecuteResult } from "./index";
import { createAgentTask } from "./tasks";
import { opsConfig, sendOpsActions } from "../console/opsApi";
import { fetchOrderSnapshot } from "../journey/window";
import { reached } from "../journey/policy";
import { loadDirectory, tierOf } from "../directory";

const TRANSITION_LABEL: Record<string, string> = {
  ORDER_SCHEDULED: "Confirmed (Order Scheduled)", PHLEBO_STARTED: "Phlebo Started", SAMPLE_COLLECTED: "Sample Collected", SAMPLE_DELIVERED: "Sample Delivered", PHLEBO_NO_SHOW: "Phlebo No Show", PATIENT_MISSED: "Patient Missed",
};

/** The changes the agent may make in LabStack itself. Everything else stays a task for a person. */
export const WRITABLE = new Set(["ORDER_SCHEDULED", "SAMPLE_COLLECTED"]);

/** What the store sees on the timeline for a change the agent made: fixed words, never a lab's text. */
const CUSTOMER_REASON: Record<string, string | undefined> = { SAMPLE_COLLECTED: "Sample collected" };

/** Is the change still right for the order as it is now? Null when it is; else why not. Pure. */
export function writeStillValid(to: string, status: string): string | null {
  if (["CANCELED", "CANCELLED", "RESCHEDULED", "PATIENT_MISSED", "PHLEBO_NO_SHOW"].includes(status)) return `the order is ${status.toLowerCase()} now`;
  if (to === "ORDER_SCHEDULED") return ["CREATED", "PENDING"].includes(status) ? null : `already ${status.toLowerCase()}`;
  if (to === "SAMPLE_COLLECTED") return reached(status, "SAMPLE_COLLECTED") ? `already ${status.toLowerCase()}` : null;
  return "not a change the agent makes";
}

export async function writeStatus(action: ProposedAction, ctx: ExecuteContext): Promise<ExecuteResult> {
  const to = String(action.params.to);
  const ev = (action.params.evidence ?? {}) as { kind?: string; source?: string; value?: string; confidence?: number; factId?: string | null; at?: string | Date };
  const at = ev.at ? new Date(ev.at) : new Date();
  const tz = process.env.TIMEZONE || "Asia/Kolkata";
  const when = at.toLocaleString("en-IN", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const note = `OpsFlow agent: ${ev.source?.replace("_", " ") ?? "evidence"} at ${when} — "${(ev.value ?? "").replace(/\s+/g, " ").slice(0, 300)}"`;
  const idemKey = `console:${ctx.orderId}:${to}:${ev.factId ?? at.getTime()}`;

  const existing = await prisma.agentConsoleWrite.findUnique({ where: { idemKey } });
  if (existing && !["FAILED", "SHADOW"].includes(existing.status)) return { outcome: "RECORDED", note: `already ${existing.status.toLowerCase()}` };

  const cfg = opsConfig();
  const live = process.env.LS_OPS_API_MODE === "live";
  const tier = ctx.labId != null ? tierOf(await loadDirectory(), ctx.labId) : null;
  const writable = WRITABLE.has(to) && tier === "C";
  const base = { orderId: ctx.orderId, journeyId: ctx.journeyId, actionId: ctx.actionId, transition: to, evidenceId: ev.factId ?? null, note };

  if (cfg && writable && live) {
    const now = await fetchOrderSnapshot(ctx.orderId).catch(() => null);
    const stale = now ? writeStillValid(to, now.orderStatus) : "the order could not be read";
    if (stale) {
      await prisma.agentConsoleWrite.upsert({ where: { idemKey }, update: { status: "SKIPPED", response: { reason: stale } }, create: { ...base, idemKey, status: "SKIPPED", response: { reason: stale } } });
      return { outcome: "RECORDED", note: `not written: ${stale}` };
    }
    const write = await prisma.agentConsoleWrite.upsert({ where: { idemKey }, update: { status: "PENDING" }, create: { ...base, idemKey, status: "PENDING" } });
    const r = await sendOpsActions(cfg, [{ userEmail: cfg.user, entity: "LAB_ORDER", entityId: ctx.orderId, type: "STATUS_UPDATE", status: to, internalReason: note.slice(0, 500), ...(CUSTOMER_REASON[to] ? { customerReason: CUSTOMER_REASON[to] } : {}) }]);
    const result = r.results[0];
    if (result?.status === "success") {
      await prisma.agentConsoleWrite.update({ where: { id: write.id }, data: { status: "DONE", response: result as object } });
      if (ctx.journeyId) await prisma.agentJourneyEvent.create({ data: { journeyId: ctx.journeyId, at: new Date(), kind: "write", actor: "AGENT", applied: true, payload: { to, note, via: "ops_api", previous: result.previousStatus ?? null, updated: result.updated ?? null } } });
      return { outcome: "EXECUTED", note: `LabStack: ${TRANSITION_LABEL[to] ?? to}${result.updated === false ? " (already)" : ""}` };
    }
    // A write that did not go through is a person's, at once: the task below.
    await prisma.agentConsoleWrite.update({ where: { id: write.id }, data: { status: "FAILED", response: { error: r.error ?? result?.error ?? "no result", httpStatus: r.httpStatus } } });
  }

  // No key, not live, a change the agent does not make, or a failed write: a one-click task.
  const task = await createAgentTask({
    orderId: ctx.orderId, orderType: ctx.orderType ?? "HOME_SAMPLE", storeId: ctx.storeId, type: "AGENT_STATUS_WRITE",
    title: `#${ctx.orderId}: mark ${TRANSITION_LABEL[to] ?? to}`,
    payload: { journeyId: ctx.journeyId, cause: `STATUS_${to}`, evidence: [{ kind: ev.source ?? "lab_reply", at: at.toISOString(), text: ev.value ?? "" }], action: `Set #${ctx.orderId} to ${TRANSITION_LABEL[to] ?? to} in LabStack (${ev.source?.replace("_", " ") ?? "evidence"} at ${when})` },
    appointmentTime: ctx.appointmentTime ?? null, idemKey: `task:${idemKey}`, dueInMinutes: 15,
  });
  const shadow = cfg !== null && writable && !live;
  const status = shadow ? "SHADOW" : "TASKED";
  await prisma.agentConsoleWrite.upsert({ where: { idemKey }, update: { status, taskId: task.taskId }, create: { ...base, idemKey, status, taskId: task.taskId } });
  if (ctx.journeyId) await prisma.agentJourneyEvent.create({ data: { journeyId: ctx.journeyId, at: new Date(), kind: "write", actor: "AGENT", applied: true, payload: { to, note, via: "task", taskId: task.taskId, shadow } } });
  return { outcome: "EXECUTED", note: `${shadow ? "shadow write recorded; " : ""}task #${task.taskId} for a person` };
}

/** Revert a write that turned out wrong (FR-3.5): a note, and it counts against autonomy. */
export async function revertWrite(writeId: string, userId: number, reason: string) {
  const write = await prisma.agentConsoleWrite.findUnique({ where: { id: writeId } });
  if (!write) throw new Error("write not found");
  // The status itself is set back by the person in LabStack; the note says why, on the order's record.
  const cfg = opsConfig();
  if (cfg && write.status === "DONE") await sendOpsActions(cfg, [{ userEmail: cfg.user, entity: "LAB_ORDER", entityId: write.orderId, type: "ADD_NOTE", noteField: "INTERNAL", note: `Reverted by ops (${reason.slice(0, 300)}). OpsFlow agent write ${write.idemKey}.` }]);
  await prisma.agentConsoleWrite.update({ where: { id: writeId }, data: { status: "REVERTED", revertedById: userId } });
  if (write.actionId) await prisma.agentAction.update({ where: { id: write.actionId }, data: { outcome: "REVERTED", blockedBy: reason.slice(0, 300) } });
  if (write.journeyId) await prisma.agentJourneyEvent.create({ data: { journeyId: write.journeyId, at: new Date(), kind: "person_action", actor: `PERSON:${userId}`, applied: false, payload: { reverted: write.transition, reason } } });
}
