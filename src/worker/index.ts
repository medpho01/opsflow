/**
 * The OpsFlow worker (DESIGN.md §8.1): the agent loops, out of the web app,
 * on pg-boss queues in the existing Postgres database. No new infrastructure.
 *
 *   agent.sweep       every minute — opens, wakes and closes journeys
 *   journey.wake      one job per order; singletonKey = orderId, policy "stately",
 *                     so an order is never worked twice at once (FR-1.2)
 *   dispatch.urgent   every minute — asks that cannot wait go alone, at once
 *   dispatch.flush    at :00 and :30 — one combined message per lab and ask
 *   risk.batch        05:45 (today) and 19:00 (tomorrow) — every journey re-scored
 *   brain.monitor     every 30 min, 06:00–21:00; brain.nightly 21:30
 *   lab.scorecard     Monday 10:30 — last week's numbers to each lab's coordinator
 *
 * Run: `npm run worker`. Stop with SIGINT/SIGTERM; in-flight jobs finish.
 */
import PgBoss from "pg-boss";
import { sweep } from "@/lib/agents/journey/detector";
import { wakeJourney, type WakeReason } from "@/lib/agents/journey/run";
import type { OrderSnapshot } from "@/lib/agents/journey/policy";
import { flushOutbox } from "@/lib/agents/executors/dispatcher";
import { ensureBaselineSops } from "@/lib/agents/sop/baseline";
import { ensureAgentTaskTypes } from "@/lib/agents/executors/tasks";
import { verifyAgentTasks } from "@/lib/agents/executors/verify";
import { runStorePass } from "@/lib/agents/store/pass";
import { runBrain } from "@/lib/agents/brain";
import { runLabScorecards } from "@/lib/agents/brain/scorecard";
import { runLabEndOfDay } from "@/lib/agents/brain/endOfDay";
import { runStoreDigests } from "@/lib/agents/store/digest";
import { runHealth } from "@/lib/agents/health";
import { runReadiness } from "@/lib/agents/store/readiness";

export const QUEUES = {
  sweep: "agent.sweep", wake: "journey.wake", urgent: "dispatch.urgent", flush: "dispatch.flush", risk: "risk.batch",
  verify: "tasks.verify", store: "store.pass", monitor: "brain.monitor", nightly: "brain.nightly", review: "brain.review", scorecard: "lab.scorecard", endOfDay: "lab.endofday",
  digest: "store.digest", health: "agent.health", learn: "brain.learn", style: "brain.style", readiness: "store.readiness",
  outcomes: "brain.outcomes", outcomesDay: "brain.outcomes.day",
} as const;

type WakeJob = { orderId: number; reason: WakeReason; order?: OrderSnapshot; labSilentHours?: number | null };

function connectionString(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url.split("?")[0];
}

const TZ = () => process.env.TIMEZONE || "Asia/Kolkata";

export async function startWorker(): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString: connectionString(), schema: process.env.PGBOSS_SCHEMA || "pgboss", max: 6 });
  boss.on("error", (error) => console.error("[Worker] pg-boss:", error instanceof Error ? error.message : error));
  await boss.start();

  const seeded = await ensureBaselineSops();
  if (seeded.length) console.log(`[Worker] baseline SOPs seeded: ${seeded.join(", ")}`);
  await ensureAgentTaskTypes();

  const single = (name: string, expireInSeconds: number) => boss.createQueue(name, { name, policy: "singleton", retryLimit: 0, expireInSeconds });
  await single(QUEUES.sweep, 110);
  await boss.createQueue(QUEUES.wake, { name: QUEUES.wake, policy: "stately", retryLimit: 2, retryDelay: 5, expireInSeconds: 60 });
  await single(QUEUES.urgent, 50);
  await single(QUEUES.flush, 600);
  await single(QUEUES.risk, 1200);
  await single(QUEUES.verify, 300);
  await single(QUEUES.store, 110);
  await single(QUEUES.monitor, 600);
  await single(QUEUES.nightly, 1800);
  await single(QUEUES.review, 3600);
  await single(QUEUES.scorecard, 1200);
  await single(QUEUES.endOfDay, 1200);
  await single(QUEUES.digest, 600);
  await single(QUEUES.health, 280);
  await single(QUEUES.learn, 3000);
  await single(QUEUES.style, 3000);
  await single(QUEUES.readiness, 3000);
  await single(QUEUES.outcomes, 3000);
  await single(QUEUES.outcomesDay, 3000);

  const enqueueWake = async (orderId: number, reason: WakeReason, order?: OrderSnapshot, labSilentHours?: number | null) => {
    await boss.send(QUEUES.wake, { orderId, reason, order, labSilentHours } satisfies WakeJob, { singletonKey: String(orderId) });
  };

  // Ten wakes at a time (one job per order, so never the same order twice): one a second could
  // not keep up with ~250 due a minute, and the backlog delayed every reaction (26 Oct 2026).
  // Each order succeeds or fails on its own: pg-boss fails (and retries) a whole batch when its
  // handler throws or runs past the queue's 60 s, so one bad or slow order must not take nine
  // others with it. A failed job is failed here; pg-boss then completes only the rest.
  await boss.work<WakeJob>(QUEUES.wake, { batchSize: 10, pollingIntervalSeconds: 1 }, async (jobs) => {
    await Promise.all(jobs.map(async (job) => {
      const { orderId, reason, order, labSilentHours } = job.data;
      try {
        const result = await Promise.race([
          wakeJourney(orderId, reason, { order: order ? reviveDates(order) : undefined, labSilentHours }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("wake took over 45 s")), 45_000).unref()),
        ]);
        if (result.opened || result.events || result.actions || result.closed) {
          console.log(`[Agents] wake ${orderId} (${reason}): ${result.opened ? "opened " : ""}${result.closed ? "closed " : ""}events=${result.events} actions=${result.actions} executed=${result.executed} review=${result.review}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[Agents] wake ${orderId} (${reason}) failed: ${message.slice(0, 200)}`);
        await boss.fail(QUEUES.wake, job.id, { message }).catch(() => undefined);
      }
    }));
  });

  const log = (label: string, result: Record<string, number>, ms: number) => {
    if (Object.values(result).some((v) => v > 0)) console.log(`[Agents] ${label}: ${Object.entries(result).map(([k, v]) => `${k}=${v}`).join(" ")} in ${ms} ms`);
  };
  const timed = async (label: string, fn: () => Promise<Record<string, number>>) => { const t = Date.now(); log(label, await fn(), Date.now() - t); };

  await boss.work(QUEUES.sweep, { batchSize: 1, pollingIntervalSeconds: 2 }, async () => timed("sweep", () => sweep(new Date(), enqueueWake)));
  await boss.work<{ all?: boolean }>(QUEUES.risk, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => timed("risk batch", () => sweep(new Date(), enqueueWake, { all: true, reason: "risk_batch" })));
  await boss.work(QUEUES.urgent, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => timed("dispatch urgent", () => flushOutbox(new Date(), { urgentOnly: true })));
  await boss.work(QUEUES.flush, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => timed("dispatch flush", () => flushOutbox(new Date())));
  await boss.work(QUEUES.verify, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("verify tasks", () => verifyAgentTasks(new Date())));
  await boss.work(QUEUES.store, { batchSize: 1, pollingIntervalSeconds: 2 }, async () => timed("store pass", () => runStorePass(new Date())));
  await boss.work(QUEUES.monitor, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("brain monitor", () => runBrain("monitor")));
  await boss.work(QUEUES.nightly, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("brain nightly", () => runBrain("nightly")));
  await boss.work(QUEUES.review, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("brain review", () => runBrain("review")));
  await boss.work(QUEUES.learn, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("brain learn", () => runBrain("learn")));
  await boss.work(QUEUES.style, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("brain style", () => runBrain("style")));
  await boss.work(QUEUES.outcomes, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("brain outcomes", () => runBrain("outcomes")));
  await boss.work(QUEUES.outcomesDay, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("brain outcomes (day)", () => runBrain("outcomes_day")));
  await boss.work(QUEUES.readiness, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("store readiness", () => runReadiness(new Date())));
  await boss.work(QUEUES.health, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("health", async () => { const r = await runHealth(new Date()); return { problems: r.problems }; }));
  // Queue the cards, then flush at once: the 10:30 dispatch may already have run.
  await boss.work(QUEUES.digest, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("store digests", async () => { const r = await runStoreDigests(new Date()); const f = await flushOutbox(new Date()); return { ...r, messages: f.messages }; }));
  await boss.work(QUEUES.endOfDay, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("lab end of day", async () => { const r = await runLabEndOfDay(new Date()); const f = await flushOutbox(new Date()); return { ...r, sentNow: f.messages }; }));
  await boss.work(QUEUES.scorecard, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => timed("lab scorecards", async () => { const r = await runLabScorecards(new Date()); const f = await flushOutbox(new Date()); return { ...r, sent: f.messages }; }));

  const tz = TZ();
  await boss.schedule(QUEUES.sweep, process.env.AGENT_SWEEP_CRON || "* * * * *", {}, { tz });
  await boss.schedule(QUEUES.urgent, "* * * * *", {}, { tz });
  await boss.schedule(QUEUES.flush, process.env.AGENT_FLUSH_CRON || "0,30 * * * *", {}, { tz });
  await boss.schedule(QUEUES.risk, process.env.AGENT_RISK_CRON || "45 5,19 * * *", {}, { tz });
  await boss.schedule(QUEUES.verify, "*/5 * * * *", {}, { tz });
  await boss.schedule(QUEUES.store, "* * * * *", {}, { tz });
  await boss.schedule(QUEUES.monitor, "*/30 6-21 * * *", {}, { tz });
  await boss.schedule(QUEUES.nightly, process.env.AGENT_NIGHTLY_CRON || "30 21 * * *", {}, { tz });
  await boss.schedule(QUEUES.review, process.env.AGENT_REVIEW_CRON || "0 22 * * *", {}, { tz }); // daily (was Sunday) — 25 Oct 2026
  await boss.schedule(QUEUES.scorecard, process.env.AGENT_SCORECARD_CRON || "30 10 * * 1", {}, { tz });
  // The day's numbers to each API lab, once its visits are over (brain/endOfDay.ts).
  await boss.schedule(QUEUES.endOfDay, process.env.AGENT_EOD_CRON || "30 20 * * *", {}, { tz });
  // The learning pass (brain/learn.ts), every 3 hours from 28 Nov 2026 (was hourly): reads every group since the last run; slows itself down once lessons dry up.
  await boss.schedule(QUEUES.learn, process.env.AGENT_LEARN_CRON || "7 */3 * * *", {}, { tz });
  // The wording of every message kind is reviewed nightly against its engagement (brain/style.ts).
  await boss.schedule(QUEUES.style, process.env.AGENT_STYLE_CRON || "15 22 * * *", {}, { tz });
  // Every store desk grades itself against the team's replies (store/readiness.ts).
  await boss.schedule(QUEUES.readiness, process.env.AGENT_READINESS_CRON || "40 22 * * *", {}, { tz });
  // The outcome auditor (brain/outcomes-audit.ts): reads the groups as a person would and judges
  // whether the jobs got done — hourly in the day, and once at night on the whole day.
  await boss.schedule(QUEUES.outcomes, process.env.AGENT_OUTCOMES_CRON || "20 9-21/3 * * *", {}, { tz });
  await boss.schedule(QUEUES.outcomesDay, process.env.AGENT_OUTCOMES_DAY_CRON || "50 21 * * *", {}, { tz });
  // Self-diagnosis and healing (health.ts): every 5 minutes; alerts only on what it could not fix.
  await boss.schedule(QUEUES.health, process.env.AGENT_HEALTH_CRON || "*/5 * * * *", {}, { tz });
  // Each store's day before it asks: needs-you first (RNR with the lab's slots, sample owed, visit passed).
  await boss.schedule(QUEUES.digest, process.env.AGENT_DIGEST_CRON || "0 9,12,16 * * *", {}, { tz });
  await boss.send(QUEUES.sweep, {}, { singletonKey: "boot" });
  // The lab tick — reading lab replies, new-order messages, reminders, the evening lists — runs here
  // when LAB_TICK_HOST=worker, from the checkout like the rest of the agent (see instrumentation-node.ts).
  if (process.env.LAB_TICK_HOST === "worker") {
    const { startNonApiLabRunner } = await import("@/lib/non-api-labs/runner");
    await startNonApiLabRunner();
  }
  console.log(`[Worker] started: sweep, wake, dispatch, risk, verify, store pass, brain, scorecard, digest, health${process.env.LAB_TICK_HOST === "worker" ? ", lab tick" : ""}`);
  return boss;
}

function reviveDates(o: OrderSnapshot): OrderSnapshot {
  const d = (v: unknown) => (v ? new Date(v as string) : null);
  return { ...o, appointmentTime: d(o.appointmentTime), createdAt: d(o.createdAt) ?? new Date(), statusUpdatedAt: d(o.statusUpdatedAt) };
}

if (require.main === module) {
  startWorker()
    .then((boss) => {
      const stop = async () => { console.log("[Worker] stopping"); await boss.stop({ graceful: true, timeout: 30_000 }); process.exit(0); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((error) => { console.error("[Worker] failed to start:", error); process.exit(1); });
}
