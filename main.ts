// Calm Perp Desk — grader entrypoint.
//
// The make.fun sandbox runs this file offline, twice, on Node 22, and
// expects the bind-by-receipt file PREDICTED.json to land at
// /output/PREDICTED.json byte-identically. That receipt links this
// repository to the live predicted.gg agent (calm-perp-desk-3nzw) whose
// signed window snapshot is scored, so this entrypoint must never
// rewrite, reformat, or "fix" the JSON — it copies it exactly.
//
// Path handling (learned the hard way): the sandbox does not guarantee
// the working directory is the repository root. The kit contract is
// MAKEFUN_BOT_DIR (default /bot) for the repo and MAKEFUN_OUTPUT_DIR
// (default /output) for results. A relative "PREDICTED.json" lookup
// silently misses when cwd is elsewhere and the entry fails its tests,
// so resolve the receipt from the bot dir first, then fall back to the
// directory this file lives in, then the cwd. A missing receipt is a
// hard error (exit 1), never a quiet no-op: silent success with no
// output is exactly what a failed test looks like from outside.
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RECEIPT = "PREDICTED.json";
const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const OUTPUT_PATH = join(OUTPUT_DIR, RECEIPT);

function findReceipt(): string {
  const candidates = [
    join(BOT_DIR, RECEIPT),
    join(dirname(fileURLToPath(import.meta.url)), RECEIPT),
    RECEIPT,
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`no ${RECEIPT} found; tried ${candidates.join(", ")}`);
}

function main(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const source = findReceipt();
  const before = statSync(source).size;
  copyFileSync(source, OUTPUT_PATH);
  const after = statSync(OUTPUT_PATH).size;
  if (after !== before) {
    throw new Error(`receipt copy truncated: ${before} -> ${after} bytes`);
  }
  console.log(`${RECEIPT} copied from ${source} to ${OUTPUT_DIR} (${after} bytes, verified)`);
}

main();
