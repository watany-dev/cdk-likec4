import { createHash } from "node:crypto";
import { must } from "./must.js";

const HIDDEN_ID = "Default";
const HIDDEN_FROM_HUMAN_ID = "Resource";
const HASH_LEN = 8;
const MAX_HUMAN_LEN = 240;
const MAX_ID_LEN = 255;

const alphanumeric = (id: string): string => id.replace(/[^A-Za-z0-9]/g, "");

/**
 * The logical id that CDK's `Stack.allocateLogicalId` (`makeUniqueId`) gives a CfnElement whose
 * construct ids below its stack are `ids`, unless `overrideLogicalId` changed it. tree.json names
 * the logical id of an L1 class only, not of a plain CfnResource such as a custom resource's.
 */
export function defaultLogicalId(ids: readonly string[]): string {
  const components = ids.filter((id) => id !== HIDDEN_ID);
  if (components.length === 1) {
    const candidate = alphanumeric(must(components[0]));
    if (candidate.length <= MAX_ID_LEN) return candidate;
  }
  const hash = createHash("md5").update(components.join("/")).digest("hex");
  // An id that the last kept id ends with adds nothing for a reader.
  const human = components
    .reduce<string[]>((kept, id) => (kept.at(-1)?.endsWith(id) ? kept : [...kept, id]), [])
    .filter((id) => id !== HIDDEN_FROM_HUMAN_ID)
    .map(alphanumeric)
    .join("")
    .slice(0, MAX_HUMAN_LEN);
  return human + hash.slice(0, HASH_LEN).toUpperCase();
}
