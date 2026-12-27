import { generate } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { nestedStackId } from "./helpers.js";
import type { TestResource } from "./helpers.js";
import { relations } from "./relations.js";

export const ref = (id: string): Json => ({ Ref: id });
export const att = (id: string, name = "Arn"): Json => ({ "Fn::GetAtt": [id, name] });
/** An output of the nested stack at a stack-relative construct path. */
export const out = (stack: string, name: string) => att(nestedStackId(stack), `Outputs.${name}`);
export const allow = (Action: Json, Resource: Json) => ({
  Statement: [{ Effect: "Allow", Action, Resource }],
});
export const res = (
  type: string,
  path: string,
  properties: Record<string, Json> = {},
): TestResource => ({ type, path, properties });

/** The warnings, and each relation on one line with its evidence as written. */
export function drawn(input: GenerateInput) {
  const { model, warnings } = generate(input);
  return {
    relations: relations(model).map(
      ({ from, kind, to, evidence }) => `${from} -[${kind}]-> ${to} | ${evidence.join(" | ")}`,
    ),
    warnings,
  };
}
