/**
 * Which order a follow-up with no order id is about — "Is this done?", "Update on this", "any updates?"
 * (28 Nov 2026). In the Plum replay, 26 of 60 store messages were handed to a person, most of them
 * such follow-ups. In production it was worse: a follow-up whose order could not be told got nothing
 * at all.
 *
 * A person reads the reply chain. "Is this done?" quotes "Reschedule tomorrow", which quotes our
 * "⏰ #101958 likely running late" — so it is #101958. The old linker looked one message up and
 * stopped at the store message with no id. This follows the chain up to MAX_HOPS messages. At each
 * message it takes the first of:
 *   - the store's own order ids written in it;
 *   - the request thread that message opened;
 *   - the order the desk settled for that message;
 *   - for one of our messages, the order(s) it was about.
 *
 * With no quote, it falls back to the sender's own last request in this group in the last
 * SENDER_WINDOW_H hours: the latest message from that person that named an order. One order there
 * is the answer; several become the candidates the desk chooses from (or hands over).
 */
import prisma from "@/lib/db/client";

export const MAX_HOPS = 4;
export const SENDER_WINDOW_H = 3;

/** What one message in the chain says about its order. */
export type Hop = { ids: number[]; threadOrder: number | null; deskOrder: number | null; ourOrders: number[] };
export type NudgeResolution = { orderId: number | null; candidates: number[]; via: string | null };

const NONE: NudgeResolution = { orderId: null, candidates: [], via: null };

/** The first message in the chain that says which order. Pure. */
export function resolveChain(hops: Hop[]): NudgeResolution {
  for (const [i, h] of hops.entries()) {
    const at = `QUOTE_CHAIN_${i + 1}`;
    if (h.ids.length === 1) return { orderId: h.ids[0], candidates: h.ids, via: `${at}:ID` };
    if (h.ids.length > 1) return { orderId: null, candidates: h.ids.slice(0, 3), via: `${at}:IDS` };
    if (h.threadOrder) return { orderId: h.threadOrder, candidates: [h.threadOrder], via: `${at}:THREAD` };
    if (h.deskOrder) return { orderId: h.deskOrder, candidates: [h.deskOrder], via: `${at}:DESK` };
    const ours = [...new Set(h.ourOrders.filter((x) => x > 0))];
    if (ours.length === 1) return { orderId: ours[0], candidates: ours, via: `${at}:OURS` };
    if (ours.length > 1) return { orderId: null, candidates: ours.slice(0, 3), via: `${at}:OURS_MANY` };
  }
  return NONE;
}

/** The sender's latest message that named an order (newest first in). Pure. */
export function resolveSenderLast(recent: Array<{ ids: number[] }>): NudgeResolution {
  const named = recent.find((r) => r.ids.length);
  if (!named) return NONE;
  return named.ids.length === 1
    ? { orderId: named.ids[0], candidates: named.ids, via: "SENDER_LAST" }
    : { orderId: null, candidates: named.ids.slice(0, 3), via: "SENDER_LAST_MANY" };
}

type Written = (text: string, storeId: number) => Promise<number[]>;

async function hopFor(waMsgId: string, storeId: number, written: Written): Promise<{ hop: Hop; next: string | null } | null> {
  const msg = await prisma.waMessage.findUnique({ where: { waMsgId }, select: { id: true, text: true, replyToWaId: true } }).catch(() => null);
  const [thread, desk, ours] = await Promise.all([
    prisma.agentThread.findFirst({ where: { storeId, waMsgId }, orderBy: { openedAt: "desc" }, select: { orderId: true } }).catch(() => null),
    // Only a desk plan that named its order counts; the first candidate is a fallback, not a reading.
    msg ? prisma.agentAction.findFirst({ where: { action: "desk_plan", params: { path: ["messageId"], equals: msg.id } }, select: { orderId: true, params: true } }).catch(() => null) : null,
    prisma.waOutbound.findFirst({ where: { sentWaMsgId: waMsgId }, select: { id: true } }).catch(() => null),
  ]);
  if (!msg && !ours) return null;
  const ourOrders = ours ? (await prisma.agentOutboxItem.findMany({ where: { outboundId: ours.id }, select: { orderId: true } }).catch(() => [])).map((x) => x.orderId) : [];
  const deskParams = (desk?.params ?? {}) as { orderSettled?: boolean; candidates?: number[] };
  const deskOrder = desk && (deskParams.orderSettled || deskParams.candidates?.length === 1) ? desk.orderId : null;
  return {
    hop: { ids: msg?.text ? await written(msg.text, storeId) : [], threadOrder: thread?.orderId ?? null, deskOrder, ourOrders },
    next: msg?.replyToWaId ?? null,
  };
}

/** Which order a follow-up with no id is about, from its quote chain or the sender's own last request. */
export async function resolveNudge(input: { storeId: number; groupId: string; senderJid: string | null; replyToWaId: string | null; at: Date; written: Written }): Promise<NudgeResolution> {
  if (input.replyToWaId) {
    const hops: Hop[] = [];
    const seen = new Set<string>();
    let next: string | null = input.replyToWaId;
    while (next && hops.length < MAX_HOPS && !seen.has(next)) {
      seen.add(next);
      const h = await hopFor(next, input.storeId, input.written);
      if (!h) break;
      hops.push(h.hop);
      next = h.next;
    }
    const r = resolveChain(hops);
    if (r.orderId || r.candidates.length) return r;
  }
  if (!input.senderJid) return NONE;
  const recent = await prisma.waMessage.findMany({
    where: { groupId: input.groupId, senderJid: input.senderJid, direction: "IN", ts: { gte: new Date(input.at.getTime() - SENDER_WINDOW_H * 3_600_000), lt: input.at } },
    orderBy: { ts: "desc" }, take: 15, select: { text: true },
  }).catch(() => []);
  const withIds: Array<{ ids: number[] }> = [];
  for (const r of recent) {
    const ids = r.text ? await input.written(r.text, input.storeId) : [];
    withIds.push({ ids });
    if (ids.length) break;
  }
  return resolveSenderLast(withIds);
}

/**
 * The orders the store named in this group in the last `hours`, newest first — the other requests a
 * guessed follow-up could be about. "Any update on pending urine sample collection" was about the
 * morning's urine request on BLR6475261, not the reports question two minutes before (28 Nov 2026).
 */
export async function recentNamedOrders(input: { groupId: string; storeId: number; at: Date; written: Written; isTeam?: (sender: string, jid: string | null) => unknown; hours?: number; max?: number; about?: string }): Promise<number[]> {
  const msgs = await prisma.waMessage.findMany({
    where: { groupId: input.groupId, direction: "IN", fromMe: false, ts: { gte: new Date(input.at.getTime() - (input.hours ?? 8) * 3_600_000), lt: input.at } },
    orderBy: { ts: "desc" }, take: 60, select: { text: true, sender: true, senderJid: true },
  }).catch(() => []);
  // A follow-up that names a sample ("pending urine sample") looks first at requests about that sample.
  const sample = /\b(urine|stool|sputum|swab|semen)\b/i.exec(input.about ?? "")?.[1]?.toLowerCase();
  const same: number[] = [];
  const other: number[] = [];
  for (const m of msgs) {
    if (input.isTeam?.(m.sender, m.senderJid) || !m.text) continue;
    const into = sample && m.text.toLowerCase().includes(sample) ? same : other;
    for (const id of await input.written(m.text, input.storeId)) if (!same.includes(id) && !other.includes(id)) into.push(id);
  }
  return [...same, ...other].slice(0, input.max ?? 3);
}
