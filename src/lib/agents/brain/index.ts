/**
 * The Brain (DESIGN.md §5): one planning agent above the order agents. It
 * never sends messages and never sits in a per-order decision.
 *
 *   monitor  every 30 min — deterministic checks; the model only when one trips
 *   nightly  21:30 — misses with causes, tomorrow's plan, the brief, the audit sample
 *   review   weekly — SOP proposals with evidence and a replay
 *
 * Built in Phase 5 (brain/monitor.ts, nightly.ts, review.ts). This entry point
 * is what the worker schedules.
 */
import { runMonitor } from "./monitor";
import { runNightly } from "./nightly";
import { runReview } from "./review";
import { runLearn } from "./learn";
import { runStyle } from "./style";
import { runOutcomeAudit } from "./outcomes-audit";

export type BrainKind = "monitor" | "nightly" | "review" | "learn" | "style" | "outcomes" | "outcomes_day";

export async function runBrain(kind: BrainKind): Promise<Record<string, number>> {
  switch (kind) {
    case "monitor": return runMonitor();
    case "nightly": return runNightly();
    case "review": return runReview();
    case "learn": return runLearn();
    case "style": return runStyle();
    // The outcome auditor (brain/outcomes-audit.ts): hourly on the last 75 minutes, nightly on the day.
    // Every 3 hours from 28 Nov 2026 (was hourly; the auditor was 38% of model spend): the window covers the gap.
    case "outcomes": return runOutcomeAudit(new Date(), { hours: Number(process.env.AGENT_OUTCOMES_HOURS ?? 3.25), kind: "outcomes" });
    case "outcomes_day": return runOutcomeAudit(new Date(), { hours: 15, kind: "outcomes_day" });
  }
}
