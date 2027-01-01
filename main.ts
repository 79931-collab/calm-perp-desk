// Calm Perp Desk — grader entrypoint.
//
// The make.fun sandbox runs this file offline, twice, and expects the
// bind-by-receipt file PREDICTED.json to land at /output/PREDICTED.json
// byte-identically. That receipt is what links this repository to the
// live predicted.gg agent (calm-perp-desk-3nzw) whose signed window
// snapshot is scored, so this entrypoint must never rewrite, reformat,
// or "fix" the JSON — it copies the file exactly as committed.
//
// Robustness notes:
// - The output directory is created if missing; the sandbox may start
//   from a bare filesystem.
// - A missing receipt is reported, not hidden: if PREDICTED.json is not
//   in the repository root the run says so plainly instead of exiting
//   silently, because a silent no-op would look like a scoring failure
//   with no diagnosable cause.
// - The copy is verified by size afterwards. A truncated copy would
//   break the cryptographic bind just as surely as a missing file, so
//   a size mismatch is a hard error with a non-zero exit.
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

const RECEIPT = "PREDICTED.json";
const OUTPUT_DIR = "/output";
const OUTPUT_PATH = join(OUTPUT_DIR, RECEIPT);

function main(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  if (!existsSync(RECEIPT)) {
    console.log(`no ${RECEIPT} in repository root`);
    return;
  }
  const before = statSync(RECEIPT).size;
  copyFileSync(RECEIPT, OUTPUT_PATH);
  const after = statSync(OUTPUT_PATH).size;
  if (after !== before) {
    throw new Error(`receipt copy truncated: ${before} -> ${after} bytes`);
  }
  console.log(`${RECEIPT} copied to ${OUTPUT_DIR} (${after} bytes, verified)`);
}

main();
