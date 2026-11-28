/**
 * LabStack's Ops API (internal): POST /api/ops/actions, a batch of 1–20 actions that change a lab
 * order's status or add a note to it (28 Nov 2026, replacing the never-built /agent/v1).
 *
 * Every request is signed with HMAC-SHA256 over "v1\nPOST\n<path>\n<ts>\n<nonce>\n<sha256(body)>";
 * the key itself is never sent. A nonce is single-use, so a retry is a fresh signature. The reply is
 * signed too ("v1\nRESPONSE\n<nonce>\n<ts>\n<sha256(body)>") and is checked here: an unsigned or
 * wrongly signed 200 is treated as a failure, never as a write that happened.
 *
 * Configured by LS_OPS_API_BASE (https://uat.labstack.in or https://console.labstack.in), LS_OPS_API_KEY
 * and LS_OPS_API_USER (the agent's own LabStack user, recorded on the timeline). The key lives only in
 * the VM's environment.
 */
import crypto from "node:crypto";

export const OPS_API_PATH = "/api/ops/actions";

export type OpsAction =
  | { userEmail: string; entity: "LAB_ORDER"; entityId: number; type: "STATUS_UPDATE"; status: string; internalReason?: string; customerReason?: string }
  | { userEmail: string; entity: "LAB_ORDER"; entityId: number; type: "ADD_NOTE"; noteField: "INTERNAL" | "NOTES" | "LAB"; note: string };

export type OpsResult = { index: number; status: "success" | "failure"; entityId: number; type: string; updated?: boolean; previousStatus?: string; currentStatus?: string; error?: string };
export type OpsResponse = { httpStatus: number; verified: boolean; results: OpsResult[]; error?: string };

export type OpsConfig = { base: string; key: string; user: string };

export function opsConfig(): OpsConfig | null {
  const base = process.env.LS_OPS_API_BASE?.trim();
  const key = process.env.LS_OPS_API_KEY?.trim();
  const user = process.env.LS_OPS_API_USER?.trim();
  return base && key && user ? { base: base.replace(/\/$/, ""), key, user } : null;
}

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const hmac = (key: string, s: string) => crypto.createHmac("sha256", key).update(s).digest("hex");

/** The request's signing string and signature. Pure, for tests. */
export function signRequest(key: string, ts: string, nonce: string, body: string, path = OPS_API_PATH): string {
  return `v1=${hmac(key, ["v1", "POST", path, ts, nonce, sha256(body)].join("\n"))}`;
}

/** Does a reply's signature match? Constant-time. Pure, for tests. */
export function responseSignatureOk(key: string, nonce: string, ts: string | null, body: string, signature: string | null): boolean {
  if (!ts || !signature) return false;
  const expected = Buffer.from(`v1=${hmac(key, ["v1", "RESPONSE", nonce, ts, sha256(body)].join("\n"))}`);
  const got = Buffer.from(signature);
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

/** Send one batch. Never throws: a failure comes back as an error with no results. */
export async function sendOpsActions(cfg: OpsConfig, actions: OpsAction[], timeoutMs = 60_000): Promise<OpsResponse> {
  if (!actions.length || actions.length > 20) return { httpStatus: 0, verified: false, results: [], error: "a batch holds 1–20 actions" };
  const body = JSON.stringify({ actions });
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomBytes(16).toString("hex");
  try {
    const res = await fetch(cfg.base + OPS_API_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ls-ops-timestamp": ts, "x-ls-ops-nonce": nonce, "x-ls-ops-signature": signRequest(cfg.key, ts, nonce, body) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const verified = responseSignatureOk(cfg.key, nonce, res.headers.get("x-ls-ops-timestamp"), text, res.headers.get("x-ls-ops-signature"));
    if (res.status !== 200) return { httpStatus: res.status, verified, results: [], error: `ops api ${res.status}: ${text.slice(0, 200)}` };
    if (!verified) return { httpStatus: res.status, verified, results: [], error: "ops api: the reply's signature did not verify" };
    const parsed = JSON.parse(text) as { results?: OpsResult[] };
    return { httpStatus: res.status, verified, results: parsed.results ?? [] };
  } catch (error) {
    return { httpStatus: 0, verified: false, results: [], error: `ops api: ${error instanceof Error ? error.message : String(error)}` };
  }
}
