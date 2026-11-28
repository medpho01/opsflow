import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { responseSignatureOk, signRequest } from "../console/opsApi";
import { writeStillValid, WRITABLE } from "../executors/consoleWriter";
import { levelFor } from "../guard/guard";
import type { ProposedAction } from "../journey/step";

describe("LabStack Ops API signing (28 Nov 2026)", () => {
  const key = "test-key-not-a-real-one";
  const body = '{"actions":[{"userEmail":"agent@example.com","entity":"LAB_ORDER","entityId":1,"type":"STATUS_UPDATE","status":"SAMPLE_COLLECTED"}]}';
  it("signs v1, POST, the path, the timestamp, the nonce and the body hash, as the doc says", () => {
    const sha = crypto.createHash("sha256").update(body).digest("hex");
    const expected = crypto.createHmac("sha256", key).update(["v1", "POST", "/api/ops/actions", "1795845000", "abc123abc123abc123", sha].join("\n")).digest("hex");
    assert.equal(signRequest(key, "1795845000", "abc123abc123abc123", body), `v1=${expected}`);
  });
  it("accepts only a reply signed for this request", () => {
    const reply = '{"status":"success","results":[]}';
    const sig = `v1=${crypto.createHmac("sha256", key).update(["v1", "RESPONSE", "n1", "1795845001", crypto.createHash("sha256").update(reply).digest("hex")].join("\n")).digest("hex")}`;
    assert.equal(responseSignatureOk(key, "n1", "1795845001", reply, sig), true);
    assert.equal(responseSignatureOk(key, "n2", "1795845001", reply, sig), false);
    assert.equal(responseSignatureOk(key, "n1", "1795845001", reply + " ", sig), false);
    assert.equal(responseSignatureOk(key, "n1", null, reply, sig), false);
  });
});

describe("what the agent may write in LabStack (scope: confirm and collected)", () => {
  it("two changes only", () => assert.deepEqual([...WRITABLE].sort(), ["ORDER_SCHEDULED", "SAMPLE_COLLECTED"]));
  it("a change is re-checked against the order as it is now", () => {
    assert.equal(writeStillValid("ORDER_SCHEDULED", "CREATED"), null);
    assert.match(String(writeStillValid("ORDER_SCHEDULED", "PHLEBO_ASSIGNED")), /already/);
    assert.equal(writeStillValid("SAMPLE_COLLECTED", "PHLEBO_STARTED"), null);
    assert.match(String(writeStillValid("SAMPLE_COLLECTED", "REPORT_DELIVERED")), /already/);
    assert.match(String(writeStillValid("SAMPLE_COLLECTED", "CANCELED")), /canceled/);
    assert.match(String(writeStillValid("CANCELED", "CREATED")), /not a change/);
  });
  it("a write the evidence supports is acted on, not parked for a click; a weak one still waits", () => {
    const ctx = { journeyId: null, orderId: 1, labId: 2229, storeId: 6, labTier: "C" as const };
    const w = (p: Record<string, unknown>): ProposedAction => ({ desk: "LAB", action: "status_write", params: p, reason: "", idemKey: "k" });
    assert.equal(levelFor({ autonomy: [] }, w({ to: "SAMPLE_COLLECTED", meetsBar: true }), ctx), "ACT");
    assert.equal(levelFor({ autonomy: [] }, w({ to: "ORDER_SCHEDULED", meetsBar: true }), ctx), "ACT");
    assert.equal(levelFor({ autonomy: [] }, w({ to: "SAMPLE_COLLECTED", meetsBar: false }), ctx), "SUGGEST");
    assert.equal(levelFor({ autonomy: [] }, w({ to: "PATIENT_MISSED", meetsBar: true, alwaysSuggest: true }), ctx), "SUGGEST");
    assert.equal(levelFor({ autonomy: [] }, w({ to: "SAMPLE_DELIVERED", meetsBar: true }), ctx), "SUGGEST");
  });
});
