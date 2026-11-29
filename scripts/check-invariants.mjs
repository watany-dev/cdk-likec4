import { readFileSync, readdirSync } from "node:fs";

/** Every active INV in the doc must appear in a PBT test title. Rows marked 廃止 are skipped. */
export function checkTrace(doc, tests) {
  const ids = [...new Set(doc.match(/INV-\d+/g) ?? [])];
  if (ids.length === 0) throw new Error("No invariants documented");
  const retired = new Set(
    [...doc.matchAll(/^\|\s*(INV-\d+)\s*\|\s*廃止/gm)].map((match) => match[1]),
  );
  const active = ids.filter((id) => !retired.has(id));
  const missing = active.filter(
    (id) => !new RegExp(`\\bit\\(\\s*["'][^"']*\\b${id}\\b`).test(tests),
  );
  if (missing.length) throw new Error(`Missing PBT test titles: ${missing.join(", ")}`);
  return active.length;
}

if (process.argv[1]?.endsWith("check-invariants.mjs")) {
  const doc = readFileSync("docs/invariants.md", "utf8");
  const tests = readdirSync("tests")
    .filter((file) => file.endsWith(".pbt.test.ts"))
    .map((file) => readFileSync(`tests/${file}`, "utf8"))
    .join("\n");
  console.log(`Invariant trace: ${checkTrace(doc, tests)} active IDs have PBT test titles.`);
}
