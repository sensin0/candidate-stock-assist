import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { parseCsvRecords } from "./csv-utils.mjs";

export function buildLynchPriceHistory(
  output = new URL("../app/generated-lynch-price-history.js", import.meta.url),
) {
  const input = new URL("../data/monthly-price-history.csv", import.meta.url);
  const byCode = new Map();
  for (const row of parseCsvRecords(fs.readFileSync(input, "utf8"))) {
    const close = Number(row.close);
    if (row.source !== "yahoo" || !/^[0-9A-Z]{4}$/.test(row.code)
        || !/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) || !Number.isFinite(close) || close <= 0) continue;
    if (!byCode.has(row.code)) byCode.set(row.code, new Map());
    byCode.get(row.code).set(row.month, close);
  }
  const history = Object.fromEntries([...byCode].map(([code, points]) => [
    code, [...points].sort(([a], [b]) => a.localeCompare(b)).slice(-18),
  ]));
  fs.writeFileSync(output, `window.LYNCH_MONTHLY_PRICES = ${JSON.stringify(history)};\n`, "utf8");
  return byCode.size;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(`Lynch chart monthly prices: ${buildLynchPriceHistory()} stocks`);
}
