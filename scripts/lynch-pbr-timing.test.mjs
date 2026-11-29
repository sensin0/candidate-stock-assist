import assert from "node:assert/strict";
import test from "node:test";
import { analyzeTiming, forecastRisk, simulateTiming } from "./lynch-pbr-timing.mjs";

const initial = { end: "2025-03-31", basis: "Consolidated_JP", sales: 120, priorSales: 100, op: 15, priorOp: 10, salesUp: true, opUp: true };

test("distinguishes revision, loss of growth, unknown and reported annual miss", () => {
  const date = "2025-05-15";
  assert.equal(forecastRisk(initial, { ...initial, sales: 125 }, [], date), "up");
  assert.equal(forecastRisk(initial, { ...initial, op: 13 }, [], date), "down");
  assert.equal(forecastRisk(initial, { ...initial, sales: null }, [], date), "unconfirmed");
  assert.equal(forecastRisk(initial, { ...initial, salesUp: false, opUp: false }, [], date), "forecastBroken");
  const report = { DiscDate: date, CurFYEn: initial.end, DocType: "FYFinancialStatements_Consolidated_JP", Sales: "99", OP: "9" };
  assert.equal(forecastRisk(initial, initial, [report], date), "unchanged");
  assert.equal(forecastRisk(initial, initial, [report], "2025-05-16"), "actualBroken");
  assert.equal(forecastRisk(initial, initial, [{ ...report, Sales: "110" }], "2025-05-16"), "actualMiss");
});

test("executes after signal/revision at next open; preserves no-fills and misses", () => {
  const sample = { code: "1111", month: 24288, band: { low: 0.6, mid: 1, high: 1.6 } };
  const path = Array.from({ length: 13 }, () => ({ point: { pbr: 0.55, adjusted: 100, nextOpen: 98 }, risk: "unchanged", forecast: initial }));
  path[1] = { point: { pbr: 0.63, adjusted: 104, nextOpen: 106 }, risk: "unchanged", forecast: initial };
  path[2] = { point: { pbr: 0.5, adjusted: 92, nextOpen: 85 }, risk: "down", forecast: initial };
  path[3] = { point: { pbr: 1.7, adjusted: 140, nextOpen: 128 }, risk: "unchanged", forecast: initial };
  const baseline = simulateTiming(sample, path, "nextOpen", "target");
  assert.equal(baseline.reason, "upper");
  assert.equal(baseline.net, 128 * 0.999 / (98 * 1.001) - 1);
  for (const entry of ["rebound", "reclaim"]) {
    const cautious = simulateTiming(sample, path, entry, "downRevision");
    assert.equal(cautious.reason, "down");
    assert.equal(cautious.net, 85 * 0.999 / (106 * 1.001) - 1);
  }
  path[1].risk = "forecastBroken";
  assert.equal(simulateTiming(sample, path, "rebound", "target").status, "skipped");
  assert.equal(simulateTiming(sample, path, "nextOpen", "broken").reason, "forecastBroken");
  path[1].point.nextOpen = null;
  assert.equal(simulateTiming(sample, path, "nextOpen", "broken").status, "unknown");
});

test("does not adopt without independent trading samples", () => {
  const result = analyzeTiming({ train: [], test: [] }, new Map(), new Map());
  assert.equal(result.adopted, null);
  assert.equal(Object.keys(result.test).length, 9);
  assert.equal(result.test[result.baseline].winRate, null);
});
