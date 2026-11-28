import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dayNumbers, dayText } from "../brain/endOfDay";
import { packageKey, summarise, MIN_SAMPLES } from "../journey/reportEta";

const at = (iso: string) => new Date(iso);

describe("the end-of-day summary to an API lab (28 Nov 2026)", () => {
  it("counts visits on time, late, missed and still pending; leaves cancelled and moved out", () => {
    const slot = at("2026-11-28T01:30:00Z");
    const n = dayNumbers([
      { status: "SAMPLE_COLLECTED", slot, collectedAt: at("2026-11-28T01:50:00Z"), missed: false },
      { status: "SAMPLE_COLLECTED", slot, collectedAt: at("2026-11-28T03:00:00Z"), missed: false },
      { status: "PATIENT_MISSED", slot, collectedAt: null, missed: true },
      { status: "PHLEBO_STARTED", slot, collectedAt: null, missed: false },
      { status: "CANCELED", slot, collectedAt: null, missed: false },
    ], [{ sentAt: at("2026-11-28T03:00:00Z"), repliedAt: at("2026-11-28T03:04:00Z") }, { sentAt: at("2026-11-28T04:00:00Z"), repliedAt: null }]);
    assert.deepEqual(n, { visits: 4, onTime: 1, late: 1, missed: 1, pending: 1, asks: 2, answered: 1, medianReplyMin: 4 });
    const text = dayText("Orange Health - Bangalore", "Fri, 28 Nov", n);
    assert.match(text, /^\{\{coordinator\}\} \*Orange Health - Bangalore\* · today, Fri, 28 Nov/);
    assert.match(text, /Visits: 4 · on time: 1 \(25%\)/);
    assert.match(text, /Not done on time: 3 — 1 over an hour late · 1 patient missed · 1 still not collected/);
    assert.match(text, /Our questions: 2 · answered 1 · median reply 4 min/);
  });
});

describe("expected report time from the lab's history (28 Nov 2026)", () => {
  it("one key per set of packages, whatever their order", () => {
    assert.equal(packageKey(["PL - Baseline Health", " PL -  Essential Package "]), packageKey(["PL - Essential Package", "PL - Baseline Health"]));
    assert.equal(packageKey([]), "(tests)");
  });
  it("needs enough orders, and promises the 80th percentile", () => {
    assert.equal(summarise(Array(MIN_SAMPLES - 1).fill(8), "package"), null);
    const t = summarise(Array.from({ length: 20 }, (_, i) => i + 1), "package"); // 1 … 20 h
    assert.equal(t?.p50h, 11);
    assert.equal(t?.p80h, 16);
    assert.equal(t?.n, 20);
  });
});
