import assert from "node:assert/strict";
import test from "node:test";
import { readReadyRanking, readyMessage } from "./notify-lynch-ranking-ready.mjs";

const ranking = {
  asOf: "2026-10-30", total: 1, items: [{}],
  coverage: { bandStocks: 3500, lowerStocks: 100, forecastStocks: 40 },
  timing: { baseline: "nextOpen:target", test: { "nextOpen:target": { fills: 32 } } },
};
const artifact = (data) => `window.LYNCH_PBR_RANKING = ${JSON.stringify(data)};`;

test("only a complete ranking and timing artifact can notify", () => {
  assert.deepEqual(readReadyRanking(artifact(ranking)), { asOf: "2026-10-30", total: 1 });
  assert.deepEqual(readReadyRanking(artifact({ ...ranking, total: 0, items: [] })), { asOf: "2026-10-30", total: 0 });
  assert.equal(readReadyRanking(artifact({ ...ranking, timing: null })), null);
  assert.equal(readReadyRanking(artifact({ ...ranking, items: [] })), null);
  assert.equal(readReadyRanking(artifact({ ...ranking, coverage: { ...ranking.coverage, forecastStocks: 0 } })), null);
  assert.equal(readReadyRanking(`${artifact(ranking)} throw Error();`), null);
});

test("completion message names the month, candidate count and published site", () => {
  const url = "https://sensin0.github.io/candidate-stock-assist/";
  const payload = readyMessage({ asOf: ranking.asOf, total: "1", pagesUrl: url });
  assert.ok(payload.content.includes(url) && payload.content.includes("1銘柄"));
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
});
