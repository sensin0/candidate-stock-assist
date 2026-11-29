const HORIZON = 12;
const WINDOW = 36;
const MIN_HISTORY = 18;
const gates = {
  base: () => true,
  both: (item) => item.salesUp && item.opUp,
  profitable: (item) => item.opPositive,
  roe: (item) => item.roePositive,
};

export const monthNumber = (date) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
export const num = (value) => value === "" || value == null || !Number.isFinite(Number(value)) ? null : Number(value);

function quantile(sorted, fraction) {
  const index = (sorted.length - 1) * fraction;
  const low = Math.floor(index);
  return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
}

export function pbrBand(history, month) {
  const values = history.filter((point) => {
    const age = month - monthNumber(point.date);
    return age >= 1 && age <= WINDOW && point.pbr > 0;
  });
  if (values.length < MIN_HISTORY || month - monthNumber(values.at(-1).date) > 2) return null;
  const sorted = values.map(({pbr}) => pbr).sort((a, b) => a - b);
  const low = quantile(sorted, 0.10);
  const mid = quantile(sorted, 0.50);
  return mid > low ? { low, mid, high: mid * mid / low, samples: values.length } : null;
}

function annual(start, end) {
  const days = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
  return days >= 360 && days <= 370;
}

export function forecastComparison(disclosures, date) {
  const actuals = new Map();
  const forecasts = new Map();
  for (const row of disclosures) {
    if (!row.DiscDate || row.DiscDate >= date) break;
    const type = row.DocType || "";
    if (!/FinancialStatements|^EarnForecastRevision$/i.test(type) || /_REIT$/.test(type)) continue;
    const basis = type.match(/_(Consolidated|NonConsolidated)_(\w+)$/)?.slice(1).join("_");
    const { CurFYSt: start, CurFYEn: end, NxtFYSt: nextStart, NxtFYEn: nextEnd } = row;
    if (type.startsWith("FYFinancialStatements") && basis && annual(start, end) && end < row.DiscDate) {
      actuals.set(basis, { end, sales: num(row.Sales), op: num(row.OP) });
    }
    for (const [from, to, sales, op] of [[start, end, row.FSales, row.FOP], [nextStart, nextEnd, row.NxFSales, row.NxFOP]]) {
      if (!annual(from, to) || row.DiscDate > to) continue;
      const actual = [...actuals].filter(([, value]) => Date.parse(from) - Date.parse(value.end) === 86400000);
      const match = basis ? actual.find(([key]) => key === basis) : actual.length === 1 ? actual[0] : null;
      if (!match) continue;
      const key = `${match[0]}:${from}:${to}`;
      const previous = forecasts.get(key);
      const isRevision = /Revision/i.test(type);
      forecasts.set(key, {
        basis: match[0], priorEnd: match[1].end, end: to, date: row.DiscDate,
        sales: num(sales) ?? (isRevision ? null : previous?.sales ?? null),
        op: num(op) ?? (isRevision ? null : previous?.op ?? null),
      });
    }
  }
  const candidates = [...forecasts.values()].filter((row) => row.end >= date && actuals.get(row.basis)?.end === row.priorEnd).sort((a, b) => (
    Number(b.basis.startsWith("Consolidated")) - Number(a.basis.startsWith("Consolidated")) || b.date.localeCompare(a.date)
  ));
  const latest = candidates[0];
  if (!latest) return null;
  const actual = actuals.get(latest.basis);
  const compare = (value, prior) => value == null || prior == null ? null : value > prior;
  return { salesUp: compare(latest.sales, actual.sales), opUp: compare(latest.op, actual.op), opPositive: latest.op == null ? null : latest.op > 0, forecastDate: latest.date,
    sales: latest.sales, op: latest.op, priorSales: actual.sales, priorOp: actual.op, end: latest.end, basis: latest.basis };
}

export function analyzeLynch(histories, disclosures, latestMonth) {
  const entries = [];
  const coverage = { valuationStocks: histories.size, bandStocks: 0, lowerStocks: 0, forecastStocks: 0 };
  for (const [code, history] of histories) {
    const dates = new Map(history.map((point) => [monthNumber(point.date), point]));
    const financial = disclosures.get(code) ?? [];
    for (const [month, point] of dates) {
      const band = pbrBand(history, month);
      if (!band || (month !== latestMonth && month > latestMonth - HORIZON)) continue;
      if (month === latestMonth) coverage.bandStocks++;
      if (!(point.pbr > 0 && point.pbr <= band.low)) continue;
      if (month === latestMonth) coverage.lowerStocks++;
      const forecast = forecastComparison(financial, point.date);
      if (forecast && (forecast.salesUp != null || forecast.opUp != null) && month === latestMonth) coverage.forecastStocks++;
      if (!forecast || !(forecast.salesUp || forecast.opUp)) continue;
      const future = Array.from({ length: HORIZON }, (_, i) => dates.get(month + i + 1));
      const hitAt = future.findIndex((value) => value?.pbr >= band.high);
      const complete = future.every(Boolean);
      const hit = complete ? hitAt >= 0 : null;
      const returnAtHit = hit && point.adjusted > 0 && future[hitAt].adjusted > 0 ? future[hitAt].adjusted / point.adjusted - 1 : null;
      entries.push({ code, month, band, date: point.date, distance: point.pbr / band.low,
        lowYen: Math.round(band.low * point.bps), highYen: Math.round(band.high * point.bps),
        ...forecast, forecast, roePositive: point.roe > 0, hit, returnAtHit, hitMonth: hit ? hitAt + 1 : null });
    }
  }
  const startMonths = [...new Set(entries.filter((item) => item.month <= latestMonth - HORIZON).map((item) => item.month))].sort((a, b) => a - b);
  const testStart = startMonths[Math.max(0, startMonths.length - 8)] ?? Infinity;
  const training = entries.filter((item) => item.month + HORIZON < testStart && item.month <= latestMonth - HORIZON);
  const holdout = entries.filter((item) => item.month >= testStart && item.month <= latestMonth - HORIZON);
  const train = Object.fromEntries(Object.keys(gates).map((key) => [key, stats(topByMonth(training, key))]));
  const challenger = Object.keys(gates).filter((key) => key !== "base" && supported(train[key]) && supported(train.base)
      && train[key].rate > train.base.rate + 0.02)
    .sort((a, b) => train[b].rate - train[a].rate)[0];
  const test = { base: stats(topByMonth(holdout, "base")) };
  if (challenger) test[challenger] = stats(topByMonth(holdout, challenger));
  const rule = challenger && supported(test[challenger]) && supported(test.base)
    && test[challenger].rate > test.base.rate + 0.02
    && positiveHitRate(test[challenger]) > positiveHitRate(test.base) ? challenger : "base";
  const current = sortEntries(entries.filter((item) => item.month === latestMonth && gates[rule](item)));
  const today = current.map((item) => ({ ...item,
    trackRecord: stats(entries.filter((prior) => prior.code === item.code && prior.month <= latestMonth - HORIZON)),
  }));
  return { coverage, train, test, rule, challenger: challenger ?? null, testStart: Number.isFinite(testStart) ? testStart : null,
    historicalBase: stats(topByMonth(entries.filter((item) => item.month <= latestMonth - HORIZON), "base")),
    timingSamples: { train: topByMonth(training, "base"), test: topByMonth(holdout, "base") }, today };
}

const supported = (summary) => summary.completed >= 30 && summary.stocks >= 20 && summary.months >= 4;
const positiveHitRate = (summary) => (summary.hitsWithKnownReturn - summary.hitsWithNonPositiveReturn) / summary.completed;

function sortEntries(entries) {
  return entries.sort((a, b) => b.distance - a.distance || a.code.localeCompare(b.code));
}

function topByMonth(entries, rule) {
  const byMonth = new Map();
  for (const item of entries.filter(gates[rule])) {
    if (!byMonth.has(item.month)) byMonth.set(item.month, []);
    byMonth.get(item.month).push(item);
  }
  return [...byMonth.values()].flatMap((items) => sortEntries(items).slice(0, 10));
}

function stats(entries) {
  const complete = entries.filter((item) => item.hit != null);
  const winners = complete.filter((item) => item.hit);
  return { completed: complete.length, hits: winners.length, missing: entries.length - complete.length,
    stocks: new Set(complete.map((item) => item.code)).size, months: new Set(complete.map((item) => item.month)).size,
    rate: complete.length ? winners.length / complete.length : null,
    hitsWithKnownReturn: winners.filter((item) => item.returnAtHit != null).length,
    hitsWithNonPositiveReturn: winners.filter((item) => item.returnAtHit != null && item.returnAtHit <= 0).length };
}
