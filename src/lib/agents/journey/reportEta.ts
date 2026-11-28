/**
 * When a report should be ready (28 Nov 2026). "Please upload the reports" was answered "checking with
 * the lab" — but how long a lab takes is known: at Orange a Baseline Health report is ready within
 * 10 h of collection for 80% of orders, a Busy Professional within 33 h (LabStack history, Oct 2025 –
 * Apr 2026). So the answer is a time, and the lab is chased only once that time has passed.
 *
 * From the agent's own record: each order's sample_collected and report_delivered checkpoints over the
 * last 60 days, grouped by lab and the order's packages (from LabStack). A lab-and-package pair with
 * at least MIN_SAMPLES orders gives its own figure; else the lab's overall one; else none. The 80th
 * percentile is the promise — late enough to keep, early enough to be useful. Cached per lab for 12 h.
 */
import prisma from "@/lib/db/client";
import { labstackWorkerQuery } from "@/lib/db/labstack";

export const MIN_SAMPLES = 15;
const H = 3_600_000;
const TTL = 12 * H;

export type Tat = { p50h: number; p80h: number; n: number; basis: "package" | "lab" };
type LabTats = { at: number; byPackage: Map<string, Tat>; lab: Tat | null };
const cache = new Map<number, LabTats>();

/** The order's packages as one key: names sorted and joined, or "(tests)" when none. Pure. */
export function packageKey(names: string[]): string {
  const k = [...new Set(names.map((n) => n.replace(/\s+/g, " ").trim()).filter(Boolean))].sort().join(" + ");
  return k || "(tests)";
}

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };

/** Percentiles from hours. Pure, for tests. */
export function summarise(hours: number[], basis: Tat["basis"]): Tat | null {
  const xs = hours.filter((h) => Number.isFinite(h) && h > 0 && h < 24 * 14);
  if (xs.length < MIN_SAMPLES) return null;
  return { p50h: Math.round(pct(xs, 0.5) * 10) / 10, p80h: Math.round(pct(xs, 0.8) * 10) / 10, n: xs.length, basis };
}

async function load(labId: number): Promise<LabTats> {
  const hit = cache.get(labId);
  if (hit && Date.now() - hit.at < TTL) return hit;
  const rows = await prisma.$queryRawUnsafe<Array<{ orderId: number; h: number }>>(
    `SELECT j."orderId", EXTRACT(EPOCH FROM (r."metAt" - c."metAt")) / 3600 AS h
       FROM agent_journeys j
       JOIN agent_checkpoints c ON c."journeyId" = j.id AND c.name = 'sample_collected' AND c.status = 'MET'
       JOIN agent_checkpoints r ON r."journeyId" = j.id AND r.name = 'report_delivered' AND r.status = 'MET'
      WHERE j."labId" = $1 AND r."metAt" > now() - interval '60 days' AND r."metAt" > c."metAt"`, labId,
  ).catch(() => []);
  const ids = rows.map((r) => r.orderId);
  const pk = ids.length ? await labstackWorkerQuery<{ id: number; names: string[] | null }>(
    `SELECT o.id, array_agg(p."packageName") FILTER (WHERE p.id IS NOT NULL) AS names
       FROM public."Order" o LEFT JOIN public."_OrderToPackage" op ON op."A" = o.id LEFT JOIN public."Package" p ON p.id = op."B"
      WHERE o.id = ANY($1::int[]) GROUP BY o.id`, [ids]).catch(() => []) : [];
  const keyOf = new Map(pk.map((r) => [r.id, packageKey(r.names ?? [])]));
  const groups = new Map<string, number[]>();
  for (const r of rows) { const k = keyOf.get(r.orderId) ?? "(tests)"; groups.set(k, [...(groups.get(k) ?? []), Number(r.h)]); }
  const byPackage = new Map<string, Tat>();
  for (const [k, hs] of groups) { const t = summarise(hs, "package"); if (t) byPackage.set(k, t); }
  const value = { at: Date.now(), byPackage, lab: summarise(rows.map((r) => Number(r.h)), "lab") };
  cache.set(labId, value);
  return value;
}

export type ReportEta = Tat & { expectedAt: Date; overdueH: number | null };

/** The expected report time for an order collected at `collectedAt`, or null when there is too little history. */
export async function reportEta(labId: number, packageNames: string[], collectedAt: Date, now = new Date()): Promise<ReportEta | null> {
  const t = await load(labId).catch(() => null);
  if (!t) return null;
  const tat = t.byPackage.get(packageKey(packageNames)) ?? t.lab;
  if (!tat) return null;
  const expectedAt = new Date(collectedAt.getTime() + tat.p80h * H);
  const overdueH = now > expectedAt ? Math.round(((now.getTime() - expectedAt.getTime()) / H) * 10) / 10 : null;
  return { ...tat, expectedAt, overdueH };
}
