import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_NAMES, synthFixture } from "../fixtures/fixtures.js";

declare module "vitest" {
  export interface ProvidedContext {
    /** Directory with one synthesized cdk.out per fixture, named after the fixture. */
    assemblies: string;
  }
}

/** Synthesizes every fixture once per Vitest run, in-process and without AWS access. */
export default function setup(project: { provide(key: "assemblies", value: string): void }) {
  const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-fixtures-"));
  for (const name of FIXTURE_NAMES) synthFixture(name, join(dir, name));
  project.provide("assemblies", dir);
  return () => rmSync(dir, { recursive: true, force: true });
}
