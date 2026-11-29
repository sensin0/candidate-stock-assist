import assert from "node:assert/strict";
import test from "node:test";
import { analyzeLynch, forecastComparison, monthNumber, pbrBand } from "./lynch-pbr-core.mjs";

function fullYear(year, overrides = {}) {
  return { DiscDate: `${year}-05-10`, DocType: "FYFinancialStatements_Consolidated_JP",
    CurFYSt: `${year - 1}-04-01`, CurFYEn: `${year}-03-31`, NxtFYSt: `${year}-04-01`, NxtFYEn: `${year + 1}-03-31`,
    Sales: "100", OP: "-10", NxFSales: "90", NxFOP: "-5", ...overrides };
}

test("uses comparable full-year actuals and forecasts available before the signal", () => {
  const annual = fullYear(2024);
  const revision = { DiscDate: "2024-08-10", DocType: "EarnForecastRevision", CurFYSt: "2024-04-01", CurFYEn: "2025-03-31", FSales: "110", FOP: "" };
  assert.equal(forecastComparison([annual], "2024-05-10"), null);
  assert.deepEqual(forecastComparison([annual, revision], "2024-08-10"), {
    salesUp: false, opUp: true, opPositive: false, forecastDate: annual.DiscDate,
    sales: 90, op: -5, priorSales: 100, priorOp: -10, end: "2025-03-31", basis: "Consolidated_JP",
  });
  assert.deepEqual(forecastComparison([annual, revision], "2024-08-12"), {
    salesUp: true, opUp: null, opPositive: null, forecastDate: revision.DiscDate,
    sales: 110, op: null, priorSales: 100, priorOp: -10, end: "2025-03-31", basis: "Consolidated_JP",
  });
  assert.equal(forecastComparison([fullYear(2024, { NxtFYEn: "2024-12-31" })], "2024-08-12"), null);
});

function point(index, pbr, adjusted = 100) {
  const date = new Date(Date.UTC(2022, index, 26)).toISOString().slice(0, 10);
  return { date, pbr, bps: 100, adjusted, roe: 0.05 };
}

test("band is stock-specific, excludes signal month and uses equal log spacing", () => {
  const history = Array.from({ length: 20 }, (_, index) => point(index, index < 10 ? 0.5 : 1));
  const month = monthNumber(point(20, 0).date);
  const band = pbrBand([...history, point(20, 20), point(21, 100)], month);
  assert.deepEqual(band, { low: 0.5, mid: 0.75, high: 1.125, samples: 20 });
  assert.equal(pbrBand(history.slice(4), month), null);
  assert.equal(pbrBand(history.map((p) => ({ ...p, pbr: p.pbr * 2 })), month).high, 2.25);
});

test("top candidates must meet both entry gates; counts upper PBR hits without price gain", () => {
  const history = Array.from({ length: 41 }, (_, i) => point(i, i === 20 || i === 40 ? 0.4 : i === 21 ? 3 : 0.8 + (i % 4) / 10, i === 21 ? 90 : 100));
  const latestMonth = monthNumber(history.at(-1).date);
  const annual = [2022, 2023, 2024, 2025].map((year) => fullYear(year));
  const noGrowth = annual.map((row) => ({ ...row, NxFOP: "-20" }));
  const result = analyzeLynch(new Map([["1111", history], ["2222", history], ["3333", history.filter((_, i) => i !== 28)]]), new Map([["1111", annual], ["2222", noGrowth], ["3333", annual]]), latestMonth);
  assert.deepEqual(result.today.map((item) => item.code), ["1111", "3333"]);
  assert.equal(result.today[0].trackRecord.hits, 1);
  assert.equal(result.today[0].trackRecord.hitsWithNonPositiveReturn, 1);
  assert.ok(result.today[1].trackRecord.missing > 0);
  assert.equal(result.rule, "base");
});
