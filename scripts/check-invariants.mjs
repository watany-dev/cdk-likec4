import { readFileSync, readdirSync } from "node:fs";

// A table row whose condition cell starts with "廃止" keeps its ID reserved but needs no test.
export function retiredIds(doc) {
  return new Set([...doc.matchAll(/^\|\s*(INV-\d+)\s*\|\s*廃止/gm)].map((match) => match[1]));
}

export function checkTrace(doc, tests) {
  const retired = retiredIds(doc);
  const ids = [...new Set(doc.match(/INV-\d+/g) ?? [])].filter((id) => !retired.has(id));
  if (ids.length === 0) throw new Error("No invariants documented");
  const missing = ids.filter((id) => !new RegExp(`\\bit\\(\\s*["'][^"']*\\b${id}\\b`).test(tests));
  if (missing.length) throw new Error(`Missing PBT test titles: ${missing.join(", ")}`);
  return ids.length;
}

if (process.argv[1]?.endsWith("check-invariants.mjs")) {
  const doc = readFileSync("docs/invariants.md", "utf8");
  const tests = readdirSync("tests")
    .filter((file) => file.endsWith(".pbt.test.ts"))
    .map((file) => readFileSync(`tests/${file}`, "utf8"))
    .join("\n");
  console.log(
    `Invariant trace: ${checkTrace(doc, tests)} active documented IDs have PBT test titles.`,
  );
}
