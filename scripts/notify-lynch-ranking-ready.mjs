import fs from "node:fs";
import { pathToFileURL } from "node:url";

const prefix = "window.LYNCH_PBR_RANKING = ";

export function readReadyRanking(source) {
  const text = source.trim();
  if (!text.startsWith(prefix) || !text.endsWith(";")) return null;
  try {
    const data = JSON.parse(text.slice(prefix.length, -1));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data?.asOf) || !Number.isSafeInteger(data.total) || data.total < 0
      || !Array.isArray(data.items) || data.items.length !== Math.min(data.total, 10)
      || !(data.coverage?.bandStocks > 0) || (data.coverage.lowerStocks > 0 && !(data.coverage.forecastStocks > 0))
      || !data.timing?.test?.[data.timing.baseline]) return null;
    return { asOf: data.asOf, total: data.total };
  } catch {
    return null;
  }
}

export function readyMessage({ asOf, total, pagesUrl }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !/^\d+$/.test(String(total)) || new URL(pagesUrl).protocol !== "https:") {
    throw new Error("Invalid PBR deployment details.");
  }
  return {
    content: `**PBR下限ランキングの更新が完了しました**\n対象月末：${asOf} ／ 条件に該当：${total}銘柄\nランキングと売買タイミングの過去検証：${pagesUrl}`,
    allowed_mentions: { parse: [] },
  };
}

async function main() {
  if (process.argv[2] === "--check") {
    const file = process.argv[3];
    const ready = file && fs.existsSync(file) && readReadyRanking(fs.readFileSync(file, "utf8"));
    if (ready) fs.appendFileSync(process.env.GITHUB_OUTPUT, `ready=true\nas_of=${ready.asOf}\ntotal=${ready.total}\n`);
    else console.log("No completed PBR ranking and timing analysis; skipping notification.");
    return;
  }
  const { DISCORD_WEBHOOK_URL: webhook, PAGES_URL: pagesUrl, LYNCH_AS_OF: asOf, LYNCH_TOTAL: total } = process.env;
  if (!webhook) throw new Error("Discord webhook is not configured.");
  let response;
  try {
    response = await fetch(webhook, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(readyMessage({ asOf, total, pagesUrl })), signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error("Discord notification request failed.");
  }
  if (!response.ok) throw new Error(`Discord notification returned HTTP ${response.status}.`);
  console.log("PBR ranking update notification sent.");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
