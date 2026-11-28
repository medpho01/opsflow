/**
 * Everything the agent saw and did on one order since a time, in order: the store and lab messages
 * that named it (or were linked to it), its journey's store_message events (how each was linked),
 * every decision (desk plans with what the store asked and the lab question), and every outbox item
 * with its flags and the line the lab was sent. Read-only.
 *
 *   docker compose exec -T app npx tsx scripts/order-trace.ts 101535 [hours=8]
 */
import prisma from "@/lib/db/client";
import { fetchOrderSnapshot } from "@/lib/agents/journey/window";

const TZ = process.env.TIMEZONE || "Asia/Kolkata";
const t = (d: Date) => d.toLocaleString("en-IN", { timeZone: TZ, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", second: "2-digit" });
const one = (s: unknown, n = 220) => String(s ?? "").replace(/\s+/g, " ").slice(0, n);
// Phone numbers masked; the output is pasted into chat.
const mask = (s: string) => s.replace(/\+?\d[\d\s-]{8,}\d/g, "<phone>");

async function main() {
  const id = Number(process.argv[2]);
  const hours = Number(process.argv[3] ?? 8);
  if (!id) { console.log("usage: npx tsx scripts/order-trace.ts <orderId> [hours]"); return; }
  const since = new Date(Date.now() - hours * 3_600_000);
  const o = await fetchOrderSnapshot(id).catch(() => null);
  console.log(`#${id} · ${o?.labName ?? "?"} · ref ${o?.labRef ?? "—"} · ${o?.orderType ?? "?"} · LabStack ${o?.orderStatus ?? "?"} · visit ${o?.appointmentTime ? t(o.appointmentTime) : "—"}\n`);

  type Row = { at: Date; line: string };
  const rows: Row[] = [];
  const needles = [String(id), ...(o?.labRef ? [o.labRef] : [])];
  const msgs = await prisma.waMessage.findMany({
    where: { ts: { gte: since }, OR: [{ orderIds: { has: id } }, ...needles.map((n) => ({ text: { contains: n, mode: "insensitive" as const } }))] },
    orderBy: { ts: "asc" }, select: { id: true, ts: true, sender: true, fromMe: true, intent: true, text: true, replyToWaId: true, group: { select: { role: true } } },
  });
  for (const m of msgs) rows.push({ at: m.ts, line: `MSG   [${m.group.role === "PROVIDER" ? "lab" : "store"}] ${m.fromMe ? "us" : one(m.sender, 24)}${m.intent ? ` (${m.intent})` : ""}${m.replyToWaId ? " ↩" : ""}: ${mask(one(m.text))}  {${m.id}}` });

  const j = await prisma.agentJourney.findUnique({ where: { orderId: id }, select: { id: true } });
  if (j) {
    const ev = await prisma.agentJourneyEvent.findMany({ where: { journeyId: j.id, at: { gte: since }, kind: { in: ["store_message", "fact"] } }, orderBy: { at: "asc" }, select: { at: true, kind: true, payload: true } });
    for (const e of ev) {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      rows.push({ at: e.at, line: `EVENT ${e.kind}${p.via ? ` via ${p.via}` : ""}${p.intent ? ` intent ${p.intent}` : ""}${p.kind ? ` ${p.kind}` : ""}: ${mask(one(p.text ?? p.value))}${p.messageId ? `  {${p.messageId}}` : ""}` });
    }
  }

  const actions = await prisma.agentAction.findMany({ where: { orderId: id, createdAt: { gte: since } }, orderBy: { createdAt: "asc" }, select: { createdAt: true, desk: true, action: true, outcome: true, level: true, blockedBy: true, reason: true, params: true } });
  for (const a of actions) {
    const p = (a.params ?? {}) as Record<string, unknown>;
    const extra = a.action === "desk_plan"
      ? ` plan=${p.action} topic=${p.topic} conf=${p.confidence} candidates=${JSON.stringify(p.candidates)} settled=${p.orderSettled ?? "?"}\n        reply: ${mask(one(p.reply))}\n        lab q: ${mask(one(p.labQuestion))}\n        why:   ${one(p.why)}  {${p.messageId}}`
      : a.action === "ask" ? ` rung=${p.rung} intent=${p.intent} storeRequest=${p.storeRequest ?? false} teamTagged=${p.teamTagged ?? false} note: ${mask(one((p.line as { note?: string } | undefined)?.note))}` : "";
    rows.push({ at: a.createdAt, line: `ACT   ${a.desk}.${a.action} → ${a.outcome}${a.blockedBy ? ` (${a.blockedBy})` : ""}: ${one(a.reason, 200)}${extra}` });
  }

  const items = await prisma.agentOutboxItem.findMany({ where: { orderId: id, createdAt: { gte: since } }, orderBy: { createdAt: "asc" }, select: { createdAt: true, sentAt: true, counterparty: true, ask: true, status: true, windowFrom: true, idemKey: true, payload: true } });
  for (const i of items) {
    const p = (i.payload ?? {}) as Record<string, unknown>;
    rows.push({ at: i.createdAt, line: `OUT   ${i.counterparty} ${i.ask} → ${i.status}${i.sentAt ? ` sent ${t(i.sentAt)}` : ""} from ${t(i.windowFrom)} storeRequest=${p.storeRequest ?? false} teamTagged=${p.teamTagged ?? false} key=${i.idemKey}\n        line: ${mask(one((p.line as { note?: string } | undefined)?.note ?? p.text))}` });
  }

  for (const r of rows.sort((a, b) => a.at.getTime() - b.at.getTime())) console.log(`${t(r.at)}  ${r.line}`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
