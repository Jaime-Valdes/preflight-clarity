/*
 * Builds version D's fare table (docs/REAL_DATA.md, "Status: fares") from the US DOT's monthly DB1C market files:
 * the latest MONTHS months BTS has published, counted by db1c.ts into backend/src/lib/fares/fare-bands.json.
 * Run from the repo root:
 *
 *   npx tsx backend/scripts/fares/build.ts --dir <folder for the downloads> [--months 12] [--keep] [--summary <file.md>] [--force]
 *
 * Without --force it stops with "no new month" (exit 0, nothing downloaded) when the newest month BTS has published
 * is already the committed table's last. Inside GitHub Actions it writes `status` (new | none), `from` and `to` to
 * $GITHUB_OUTPUT.
 *
 * It reads BTS's market page for the files' links, downloads each month it doesn't already have in --dir (about
 * 1.9 GB zipped; the zip holds a zipped CSV, which is all it keeps, about 650 MB), and reads the CSV through
 * `unzip -p` line by line (5–6 GB a month; about 45 s). Without --keep each month's file is deleted once counted
 * (GitHub's runners have about 14 GB of disk). The downloads are untrusted data: a folder of their own, never
 * committed. Needs `curl` and `unzip`.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { AIRPORTS } from "@preflight/shared/airports";
import { farePeriod, type FareTable } from "@preflight/shared/fares";
import { FareCounter, tableSummary, tableText } from "./db1c";

const PAGE = "https://www.bts.gov/topics/airlines-and-airports/origin-and-destination-survey-data-market";
const LINK = /https:\/\/[a-z0-9.-]+\.blob\.core\.windows\.net\/[^"'\s]*DB1C\.MARKET\.(\d{6})\.[0-9A-Z]+\.zip/g;
const TABLE = resolve("backend/src/lib/fares/fare-bands.json");
const HEADERS = { "user-agent": "Mozilla/5.0 (fare-bands-refresh)" };

interface Args {
  dir: string;
  months: number;
  keep: boolean;
  summary: string | null;
  force: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dir: "", months: 12, keep: false, summary: null, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") args.dir = resolve(argv[++i] ?? "");
    else if (a === "--months") args.months = Number(argv[++i]);
    else if (a === "--keep") args.keep = true;
    else if (a === "--summary") args.summary = resolve(argv[++i] ?? "");
    else if (a === "--force") args.force = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!args.dir) throw new Error("--dir is required");
  if (!(Number.isInteger(args.months) && args.months >= 1 && args.months <= 24)) throw new Error("--months must be 1–24");
  return args;
}

/** "YYYYMM" → its download link, from BTS's page (one link per month; the newest release wins). */
async function publishedMonths(): Promise<Map<string, string>> {
  const res = await fetch(PAGE, { headers: HEADERS });
  if (!res.ok) throw new Error(`BTS market page: HTTP ${res.status}`);
  const html = await res.text();
  const months = new Map<string, string>();
  for (const m of html.matchAll(LINK)) months.set(m[1]!, m[0]);
  if (!months.size) throw new Error("BTS market page: no DB1C.MARKET links (has the page changed?)");
  return months;
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? done() : fail(new Error(`${cmd} exited ${code}`))));
  });
}

/** The month's inner CSV zip in `dir`, downloading it when missing. */
async function monthFile(dir: string, month: string, url: string): Promise<string> {
  const inner = join(dir, `DB1C.MARKET.${month}.csv.zip`);
  if (existsSync(inner)) return inner;
  const outer = join(dir, `outer-${month}.zip`);
  for (let attempt = 1; ; attempt++) {
    try {
      await run("curl", ["-sS", "--fail", "--retry", "3", "--retry-delay", "20", "-o", outer, url]);
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 30_000));
    }
  }
  await new Promise<void>((done, fail) => {
    // The outer zip holds the CSV three ways (a zipped CSV, a zipped .asc, a Parquet file): keep the zipped CSV.
    const out = spawn("sh", ["-c", 'unzip -p "$0" "*.csv.zip" > "$1"', outer, `${inner}.part`], { stdio: ["ignore", "inherit", "inherit"] });
    out.on("error", fail);
    out.on("close", (code) => (code === 0 ? done() : fail(new Error(`unzip exited ${code}`))));
  });
  await rename(`${inner}.part`, inner);
  await rm(outer, { force: true });
  return inner;
}

/** Every line of the zipped CSV through the counter. */
async function count(counter: FareCounter, file: string): Promise<void> {
  const unzip = spawn("unzip", ["-p", file], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise<number>((done) => unzip.on("close", (code) => done(code ?? 1)));
  const lines = createInterface({ input: unzip.stdout, crlfDelay: Infinity });
  let first = true;
  for await (const line of lines) {
    if (first) {
      counter.header(line);
      first = false;
    } else if (line) counter.add(line);
  }
  const code = await closed;
  if (code !== 0) throw new Error(`unzip -p ${file} exited ${code}`);
}

const ym = (yyyymm: string) => `${yyyymm.slice(0, 4)}-${yyyymm.slice(4)}`;

async function output(values: Record<string, string>): Promise<void> {
  const file = process.env.GITHUB_OUTPUT;
  if (file) await appendFile(file, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(""));
}

/** The committed table's last month, or null when there is none to read. */
async function committedTo(): Promise<string | null> {
  try {
    return (JSON.parse(await readFile(TABLE, "utf8")) as Partial<FareTable>).to ?? null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  await mkdir(args.dir, { recursive: true });
  const published = await publishedMonths();
  const months = [...published.keys()].sort().slice(-args.months);
  if (months.length < args.months) console.warn(`only ${months.length} months published`);
  const from = ym(months[0]!);
  const to = ym(months[months.length - 1]!);
  if (!args.force && (await committedTo()) === to) {
    console.log(`fares: no new month (the table already ends ${to})`);
    await output({ status: "none", from, to });
    return;
  }
  console.log(`fares: ${months.length} months, travel ${from} to ${to}`);
  const airports = new Set(AIRPORTS.filter((a) => a.country === "US" || a.country === "PR").map((a) => a.code));
  const counter = new FareCounter(airports, from, to);
  for (const month of months) {
    const started = Date.now();
    const file = await monthFile(args.dir, month, published.get(month)!);
    await count(counter, file);
    if (!args.keep) await rm(file, { force: true });
    console.log(`  ${month}: ${counter.stats.counted.toLocaleString("en-US")} tickets counted so far (${Math.round((Date.now() - started) / 1000)} s)`);
  }
  const table = counter.table();
  await mkdir(resolve(TABLE, ".."), { recursive: true });
  await writeFile(TABLE, tableText(table));
  const s = tableSummary(table);
  const text = [
    `**Fares: US DOT ticket survey (DB1C), travel ${farePeriod(from, to)}**`,
    "",
    `- Nonstop tickets counted: ${s.tickets.toLocaleString("en-US")} (award tickets under $${table.minFare} left out: ${counter.stats.award.toLocaleString("en-US")})`,
    `- Routes between the catalogue's US airports: ${s.routes} (${s.allWindows} with a band in all three purchase windows)`,
    `- ${sample(table)}`,
  ].join("\n");
  console.log(text);
  if (args.summary) await writeFile(args.summary, `${text}\n`);
  await output({ status: "new", from, to });
}

function sample(table: FareTable): string {
  const row = table.routes["JFK-LAX"];
  if (!row) return "JFK-LAX: not in the table";
  const cell = (i: number) => {
    const c = row[i];
    return c ? `$${c[1]}–$${c[2]}–$${c[3]} (${c[0].toLocaleString("en-US")})` : "–";
  };
  return `JFK→LAX, 25th–50th–75th percentile (tickets): booked within 21 days ${cell(1)}, 22–90 days ${cell(2)}, 91+ days ${cell(3)}`;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
