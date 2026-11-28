/**
 * Where the model spend goes: every agent model call (agent_actions "llm:<purpose>") over the last
 * N days, by purpose and model — calls, tokens, estimated cost (₹), cost per call, and the share of
 * the total — then per day. Estimates come from llm.ts (estimateCostPaise), not the invoice. Calls
 * outside the agents (gateway image reading, provider reply extraction) are not logged here. Read-only.
 *
 *   docker compose exec -T app npx tsx scripts/llm-spend.ts [days=7]
 */
import prisma from "@/lib/db/client";

const TZ = process.env.TIMEZONE || "Asia/Kolkata";
const rs = (paise: number) => `₹${(paise / 100).toFixed(paise < 10_000 ? 1 : 0)}`;
const pad = (s: string | number, n: number) => String(s).padEnd(n);
const lpad = (s: string | number, n: number) => String(s).padStart(n);

async function main() {
  const days = Number(process.argv[2] ?? 7);
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await prisma.$queryRawUnsafe<Array<{ purpose: string; model: string | null; calls: number; tokens: number; paise: number }>>(
    `SELECT action AS purpose, model, count(*)::int AS calls, coalesce(sum(tokens), 0)::bigint::float AS tokens, coalesce(sum("costPaise"), 0)::bigint::float AS paise
       FROM agent_actions WHERE action LIKE 'llm:%' AND "createdAt" >= $1 GROUP BY 1, 2 ORDER BY 5 DESC`, since);
  const total = rows.reduce((a, r) => a + r.paise, 0);
  console.log(`Model spend, last ${days} days (estimated): ${rs(total)} · ${rows.reduce((a, r) => a + r.calls, 0)} calls · ${rs(total / days)} a day\n`);
  console.log(`${pad("purpose", 18)}${pad("model", 30)}${lpad("calls", 7)}${lpad("tok/call", 10)}${lpad("cost", 10)}${lpad("₹/call", 9)}${lpad("share", 7)}`);
  for (const r of rows) {
    console.log(`${pad(r.purpose.replace("llm:", ""), 18)}${pad(r.model ?? "?", 30)}${lpad(r.calls, 7)}${lpad(Math.round(r.tokens / Math.max(1, r.calls)), 10)}${lpad(rs(r.paise), 10)}${lpad((r.paise / 100 / Math.max(1, r.calls)).toFixed(2), 9)}${lpad(`${Math.round((100 * r.paise) / Math.max(1, total))}%`, 7)}`);
  }

  const daily = await prisma.$queryRawUnsafe<Array<{ day: string; purpose: string; paise: number; calls: number }>>(
    `SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'DD Mon') AS day, action AS purpose, coalesce(sum("costPaise"), 0)::bigint::float AS paise, count(*)::int AS calls
       FROM agent_actions WHERE action LIKE 'llm:%' AND "createdAt" >= $1 GROUP BY 1, 2 ORDER BY min("createdAt")`, since);
  const purposes = [...new Set(rows.map((r) => r.purpose))];
  const dayKeys = [...new Set(daily.map((d) => d.day))];
  console.log(`\nPer day (₹)\n${pad("day", 8)}${purposes.map((p) => lpad(p.replace("llm:", "").slice(0, 10), 11)).join("")}${lpad("total", 9)}`);
  for (const d of dayKeys) {
    const of = (p: string) => daily.find((x) => x.day === d && x.purpose === p)?.paise ?? 0;
    console.log(`${pad(d, 8)}${purposes.map((p) => lpad(Math.round(of(p) / 100), 11)).join("")}${lpad(Math.round(purposes.reduce((a, p) => a + of(p), 0) / 100), 9)}`);
  }

  // The desk's calls per store message (understand + check + replays): what each answered message costs.
  const desk = await prisma.agentAction.count({ where: { action: "desk_plan", createdAt: { gte: since } } });
  const deskCost = rows.filter((r) => /llm:desk/.test(r.purpose)).reduce((a, r) => a + r.paise, 0);
  if (desk) console.log(`\nStore desk: ${desk} messages planned live · ${rs(deskCost)} on desk calls (live and replays) · ${rs(deskCost / desk)} a message`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
