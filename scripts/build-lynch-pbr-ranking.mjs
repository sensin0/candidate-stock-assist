import fs from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { parseCsvRecords } from "./csv-utils.mjs";
import { analyzeLynch, forecastComparison, monthNumber, num, pbrBand } from "./lynch-pbr-core.mjs";
import { analyzeTiming, forecastRisk } from "./lynch-pbr-timing.mjs";

const env = process.env;
const key = env.JQUANTS_API_KEY || env.J_QUANTS;
const cache = new URL("../tmp/lynch-pbr/", import.meta.url);
const output = new URL("../app/generated-lynch-ranking.js", import.meta.url);
const options = new Set(process.argv.slice(2));
const publish = options.has("--publish-analysis");
const probe = options.has("--probe");
const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
const end = env.LYNCH_AS_OF || today;
const months = Number(env.LYNCH_MONTHS || 60);
const spacing = Number(env.LYNCH_API_INTERVAL_MS || 13000);
const day = 86400000;
let lastRequest = 0;

if (!key) {
  console.log("Lynch PBR: JQUANTS_API_KEY is not configured; no ranking generated.");
} else {
  await run().catch((error) => {
    console.error(`Lynch PBR: ${error.message}`);
    process.exitCode = 1;
  });
}

async function get(endpoint, params, ttl = Infinity) {
  const id = `${endpoint.replaceAll("/", "-")}-${Object.values(params).join("-")}.json`;
  const path = new URL(id, cache);
  if (fs.existsSync(path) && Date.now() - fs.statSync(path).mtimeMs < ttl) return JSON.parse(fs.readFileSync(path, "utf8"));
  const url = new URL(`https://api.jquants.com/v2/${endpoint}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const rows = [];
  do {
    let result;
    for (let attempt = 0; attempt < 4; attempt++) {
      await wait(Math.max(0, lastRequest + spacing - Date.now()));
      lastRequest = Date.now();
      const response = await fetch(url, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(60000) });
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        await wait(response.status === 429 ? 65000 : 2000 * 2 ** attempt);
        continue;
      }
      if (!response.ok) throw new Error(`${endpoint} returned HTTP ${response.status} (${Object.values(params).join(", ")}). Check API key and plan/date range.`);
      result = await response.json();
      break;
    }
    if (!Array.isArray(result?.data)) throw new Error(`Unexpected response from ${endpoint}`);
    rows.push(...result.data);
    if (!result.pagination_key) break;
    url.searchParams.set("pagination_key", result.pagination_key);
  } while (true);
  fs.writeFileSync(path, JSON.stringify(rows));
  return rows;
}

function dateString(ms) { return new Date(ms).toISOString().slice(0, 10); }

async function nextTradingOpens(date) {
  const midnight = Date.parse(date);
  for (let offset = 1; offset <= 10; offset++) {
    const candidate = new Date(midnight + offset * day);
    const next = dateString(candidate);
    if (next >= end) break;
    if ([0, 6].includes(candidate.getUTCDay())) continue;
    const bars = await get("equities/bars/daily", { date: next }, 7 * day);
    if (!bars.some((row) => num(row.Vo) > 0)) continue;
    return new Map(bars.filter((row) => num(row.Vo) > 0).map((row) => [row.Code, num(row.AdjO)]));
  }
  return new Map();
}

async function run() {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || !Number.isFinite(Date.parse(end)) || end > today
      || !Number.isInteger(months) || months < 1 || months > 240 || !Number.isFinite(spacing) || spacing < 150) {
    throw new Error("Invalid LYNCH_AS_OF, LYNCH_MONTHS or LYNCH_API_INTERVAL_MS");
  }
  fs.mkdirSync(cache, { recursive: true });
  const endMonth = monthNumber(end);
  const latestCompleted = endMonth - 1;
  const first = latestCompleted - (probe ? 0 : months - 1);
  const histories = new Map();
  let asOf;
  for (let month = first; month <= latestCompleted; month++) {
    let timestamp = Date.UTC(Math.floor(month / 12), month % 12 + 1, 0);
    let valuation;
    let date;
    for (let attempt = 0; attempt < 10; attempt++, timestamp -= day) {
      const weekday = new Date(timestamp).getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      date = dateString(timestamp);
      valuation = await get("equities/valuation", { date });
      if (valuation.length) break;
    }
    if (!valuation?.length || monthNumber(date) !== month) throw new Error(`No month-end valuation for month ending near ${date}`);
    const bars = new Map((await get("equities/bars/daily", { date }, 7 * day)).map((row) => [row.Code, row]));
    const nextOpens = probe ? new Map() : await nextTradingOpens(date);
    let joined = 0;
    for (const row of valuation) {
      if (!/^[0-9A-Z]{4}0$/.test(row.Code) || row.Date !== date) continue;
      const bps = num(row.BPS);
      const pbr = num(row.PBR);
      const bar = bars.get(row.Code);
      const close = num(bar?.C);
      if (!(bps > 0 && pbr > 0 && close > 0 && num(bar?.Vo) > 0)) continue;
      const code = row.Code.slice(0, 4);
      if (!histories.has(code)) histories.set(code, []);
      histories.get(code).push({ date, bps, pbr, close, adjusted: num(bar.AdjC), nextOpen: nextOpens.get(row.Code), roe: num(row.ROE) });
      joined++;
    }
    if (!joined) throw new Error(`No matching traded equities on ${date}`);
    asOf = date;
    console.log(`${date}: ${joined} equities with PBR and traded prices`);
  }
  if (probe) {
    const symbol = histories.has("3496") ? "3496" : histories.keys().next().value;
    const rows = await get("fins/summary", { code: symbol }, 24 * 3600000);
    console.log(`Financial API probe: ${rows.length} disclosures for ${symbol}`);
    return;
  }
  const targets = [...histories].filter(([, points]) => points.some((point) => {
    const month = monthNumber(point.date);
    if (month !== latestCompleted && month > latestCompleted - 12) return false;
    const band = pbrBand(points, month);
    return band && point.pbr <= band.low;
  }));
  const financial = new Map();
  for (const [code] of targets) {
    const rows = await get("fins/summary", { code }, 24 * 3600000);
    financial.set(code, rows.filter((row) => row.DiscDate).sort((a, b) => (
      a.DiscDate.localeCompare(b.DiscDate) || (a.DiscTime || "").localeCompare(b.DiscTime || "") || String(a.DiscNo).localeCompare(String(b.DiscNo))
    )));
    if (financial.size % 100 === 0) console.log(`Financial disclosures: ${financial.size}/${targets.length} stocks`);
  }
  const names = new Map(parseCsvRecords(fs.readFileSync(new URL("../data/listed-universe.csv", import.meta.url), "utf8")).map((row) => [row.code, row.name]));
  const result = analyzeLynch(histories, financial, latestCompleted);
  const timing = analyzeTiming(result.timingSamples, histories, financial);
  const derived = {
    asOf, coverage: result.coverage, historicalBase: result.historicalBase, train: result.train, test: result.test, timing,
    rule: result.rule, challenger: result.challenger, testStart: result.testStart, total: result.today.length,
    items: result.today.slice(0, 10).map((item) => {
      const points = histories.get(item.code);
      const last = points.at(-1);
      const base = last.adjusted > 0 ? last.close / last.adjusted : null;
      const disclosures = financial.get(item.code);
      const previous = forecastComparison(disclosures, item.forecastDate);
      return { code: item.code, name: names.get(item.code) || item.code, date: item.date,
        lowYen: item.lowYen, highYen: item.highYen, salesUp: item.salesUp, opUp: item.opUp, forecastDate: item.forecastDate,
        forecastChange: previous && previous.end === item.forecast.end ? forecastRisk(previous, item.forecast, disclosures, item.date) : "unchanged",
        low: item.band.low, mid: item.band.mid, high: item.band.high, samples: item.band.samples, trackRecord: item.trackRecord,
        ...(!publish && base ? { lines: points.filter((point) => point.adjusted > 0).slice(-36).map((point) => {
          const factor = point.adjusted * base / point.close;
          return [point.date, point.close * factor, item.band.low * point.bps * factor, item.band.mid * point.bps * factor, item.band.high * point.bps * factor];
        }) } : {}),
      };
    }),
  };
  const dest = publish ? new URL("lynch-public-analysis.js", cache) : output;
  fs.writeFileSync(dest, `window.LYNCH_PBR_RANKING = ${JSON.stringify(derived)};\n`);
  console.log(JSON.stringify({ asOf, coverage: derived.coverage, historicalBase: derived.historicalBase, test: derived.test, rule: derived.rule, total: derived.total, timing }));
}
