/**
 * The agent's LabStack writes (confirm, collected) over the last N days (default 7): what it wrote
 * live, what it would have written in shadow mode, what it skipped and why, and what failed — with
 * the evidence for each, so a person can check them before LS_OPS_API_MODE goes "live". Read-only.
 *
 *   docker compose -f docker-compose.yml -f docker-compose.wa.yml exec -T app npx tsx scripts/ops-writes.ts 7
 *   … scripts/ops-writes.ts check <orderId>    one signed no-op call: sets the order to the status it already has
 *                                              (UAT first). Proves the key, the clock and the signature.
 */
import prisma from "@/lib/db/client";
import { opsConfig, sendOpsActions } from "@/lib/agents/console/opsApi";
import { fetchOrderSnapshot } from "@/lib/agents/journey/window";

async function main() {
  const [a, b] = process.argv.slice(2);
  if (a === "check") {
    const cfg = opsConfig();
    if (!cfg) { console.log("LS_OPS_API_BASE, LS_OPS_API_KEY and LS_OPS_API_USER must all be set"); return; }
    const id = Number(b);
    const o = Number.isInteger(id) ? await fetchOrderSnapshot(id).catch(() => null) : null;
    if (!o) { console.log("usage: ops-writes.ts check <orderId> — an order LabStack can read"); return; }
    console.log(`${cfg.base} as ${cfg.user}: setting #${id} to ${o.orderStatus}, the status it already has (a no-op)`);
    const r = await sendOpsActions(cfg, [{ userEmail: cfg.user, entity: "LAB_ORDER", entityId: id, type: "STATUS_UPDATE", status: o.orderStatus }], 30_000);
    console.log(`HTTP ${r.httpStatus} · reply signature ${r.verified ? "verified" : "NOT verified"}${r.error ? ` · ${r.error}` : ""}`);
    for (const x of r.results) console.log(`  ${x.status}${x.updated === false ? " (no change, as expected)" : x.updated ? " — CHANGED" : ""}${x.error ? ` · ${x.error}` : ""}`);
    return;
  }
  const days = Number(a ?? 7);
  const rows = await prisma.agentConsoleWrite.findMany({ where: { createdAt: { gte: new Date(Date.now() - days * 86_400_000) }, transition: { in: ["ORDER_SCHEDULED", "SAMPLE_COLLECTED"] } }, orderBy: { createdAt: "desc" }, take: 300 });
  const tz = process.env.TIMEZONE || "Asia/Kolkata";
  const by = new Map<string, number>();
  for (const r of rows) by.set(`${r.transition} ${r.status}`, (by.get(`${r.transition} ${r.status}`) ?? 0) + 1);
  console.log(`LabStack writes, last ${days} days: ${[...by].map(([k, n]) => `${k} ${n}`).join(" · ") || "none"}  (mode ${process.env.LS_OPS_API_MODE === "live" ? "LIVE" : "shadow"})\n`);
  for (const r of rows) {
    const why = (r.response as { reason?: string; error?: string } | null);
    console.log(`${r.createdAt.toLocaleString("en-IN", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })} · #${r.orderId} → ${r.transition} · ${r.status}${why?.reason ? ` (${why.reason})` : why?.error ? ` (${why.error.slice(0, 80)})` : ""}\n    ${r.note.replace(/\d{10}/g, "<phone>").slice(0, 220)}`);
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
