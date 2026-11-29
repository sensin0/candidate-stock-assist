import { forecastComparison, monthNumber, num } from "./lynch-pbr-core.mjs";

const months = 12;
const fee = 0.001;
const entries = ["nextOpen", "rebound", "reclaim"];
const exits = ["target", "broken", "downRevision"];
const pairs = entries.flatMap((entry) => exits.map((exit) => [entry, exit]));
const growthKnown = (row) => row && (row.salesUp === true || row.opUp === true);
const average = (items) => items.length ? items.reduce((sum, value) => sum + value, 0) / items.length : null;

export function forecastRisk(initial, current, disclosures, date) {
  const annual = disclosures.findLast((row) => row.DiscDate < date && row.CurFYEn === initial.end
    && row.DocType === `FYFinancialStatements_${initial.basis}`);
  const change = (previous, next) => previous == null || next == null ? null : Math.sign(next - previous);
  if (annual) {
    const actualSales = num(annual.Sales);
    const actualOp = num(annual.OP);
    const monitored = [[initial.sales, initial.priorSales, actualSales], [initial.op, initial.priorOp, actualOp]]
      .filter(([forecast, prior]) => forecast != null && prior != null && forecast > prior);
    if (!monitored.length || monitored.some(([, , actual]) => actual == null)) return "unconfirmed";
    if (monitored.every(([, prior, actual]) => actual <= prior)) return "actualBroken";
    if (monitored.some(([forecast, , actual]) => actual < forecast)) return "actualMiss";
  }
  if (!current || !growthKnown(current)) {
    return current?.salesUp === false && current?.opUp === false ? "forecastBroken" : "unconfirmed";
  }
  if (initial.end !== current.end) return "unchanged";
  if (initial.sales != null && current.sales == null || initial.op != null && current.op == null) return "unconfirmed";
  const changes = [change(initial.sales, current.sales), change(initial.op, current.op)];
  if (changes.includes(-1)) return "down";
  if (changes.includes(1)) return "up";
  return "unchanged";
}

export function simulateTiming(sample, path, entry, exit) {
  const [signal, ...future] = path;
  const unknown = { status: "unknown" };
  if (!signal || future.length !== months || !future.every((row) => row?.point.adjusted > 0)) return unknown;
  let entryIndex = 0;
  if (entry !== "nextOpen") {
    entryIndex = -1;
    for (let i = 1; i <= (entry === "rebound" ? 1 : 2); i++) {
      const row = path[i];
      if (!["unchanged", "up"].includes(row.risk) || !growthKnown(row.forecast)) break;
      if (row.point.pbr < sample.band.mid && (entry === "rebound"
        ? row.point.adjusted > signal.point.adjusted
        : row.point.pbr > sample.band.low && row.point.adjusted > path[i - 1].point.adjusted)) {
        entryIndex = i;
        break;
      }
    }
  }
  if (entryIndex < 0) return { status: "skipped", net: 0 };
  const buy = path[entryIndex].point.nextOpen;
  if (!(buy > 0)) return unknown;
  let worst = 0;
  for (let i = entryIndex + 1; i <= months; i++) {
    const row = path[i];
    worst = Math.min(worst, row.point.adjusted / buy - 1);
    const broken = ["forecastBroken", "actualBroken"].includes(row.risk);
    const reduced = ["down", "actualMiss"].includes(row.risk);
    const reason = exit !== "target" && broken ? row.risk
      : exit === "downRevision" && reduced ? row.risk
      : row.point.pbr >= sample.band.high ? "upper" : i === months ? "expiry" : null;
    if (!reason) continue;
    const sell = row.point.nextOpen;
    if (!(sell > 0)) return unknown;
    return { status: "traded", reason, net: sell * (1 - fee) / (buy * (1 + fee)) - 1,
      downside: Math.min(worst, sell / buy - 1), code: sample.code, month: sample.month };
  }
  return unknown;
}

function summarize(results) {
  const measured = results.filter((row) => row.status !== "unknown");
  const traded = measured.filter((row) => row.status === "traded");
  const returns = traded.map((row) => row.net).sort((a, b) => a - b);
  const middle = (returns.length - 1) / 2;
  return { signals: results.length, fills: traded.length, skipped: measured.length - traded.length, missing: results.length - measured.length,
    stocks: new Set(traded.map((row) => row.code)).size, months: new Set(traded.map((row) => row.month)).size,
    netPerSignal: average(measured.map((row) => row.net)), netPerTrade: average(returns),
    median: returns.length ? (returns[Math.floor(middle)] + returns[Math.ceil(middle)]) / 2 : null,
    winRate: average(traded.map((row) => Number(row.net > 0))), avgDownside: average(traded.map((row) => row.downside)),
    upperExits: traded.filter((row) => row.reason === "upper").length,
    riskExits: traded.filter((row) => !["upper", "expiry"].includes(row.reason)).length };
}

export function analyzeTiming(samples, histories, disclosures) {
  const result = {};
  for (const [split, signals] of Object.entries(samples)) {
    const sessions = signals.map((sample) => {
      const financial = disclosures.get(sample.code) ?? [];
      const path = Array.from({ length: months + 1 });
      for (const point of histories.get(sample.code)) {
        const index = monthNumber(point.date) - sample.month;
        if (index < 0 || index > months) continue;
        const forecast = index === 0 ? sample.forecast : forecastComparison(financial, point.date);
        path[index] = { point, forecast, risk: index === 0 ? "unchanged" : forecastRisk(sample.forecast, forecast, financial, point.date) };
      }
      return { sample, path: Array.from(path) };
    });
    const paired = sessions.map(({ sample, path }) => {
      const results = pairs.map(([entry, exit]) => simulateTiming(sample, path, entry, exit));
      return results.some((row) => row.status === "unknown") ? results.map(() => ({ status: "unknown" })) : results;
    });
    result[split] = Object.fromEntries(pairs.map(([entry, exit], index) => [
      `${entry}:${exit}`, summarize(paired.map((results) => results[index])),
    ]));
  }
  const baseline = "nextOpen:target";
  const valid = (stats) => stats.fills >= 30 && stats.stocks >= 20 && stats.months >= 4 && stats.missing <= stats.signals * 0.20;
  const beats = (a, b) => valid(a) && valid(b) && a.netPerSignal > b.netPerSignal + 0.005 && a.avgDownside >= b.avgDownside;
  const challenger = Object.keys(result.train).filter((id) => id !== baseline && beats(result.train[id], result.train[baseline]))
    .sort((a, b) => result.train[b].netPerSignal - result.train[a].netPerSignal)[0];
  const adopted = challenger && beats(result.test[challenger], result.test[baseline]) ? challenger : null;
  return { ...result, baseline, challenger: challenger ?? null, adopted };
}
