import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

/** How a referrer writes the custom resource `C` in a property, and whether that names it by `Ref`. */
const WRITES: readonly (readonly [value: Json, byRef: boolean])[] = [
  [{ Ref: "C" }, true],
  [[{ "Fn::Join": [":", ["x", { Ref: "C" }]] }], true],
  [{ "Fn::GetAtt": ["C", "Arn"] }, false],
  [{ "Fn::Sub": "${C.Arn}" }, false],
  ["C", false],
];

/** Referrer types, and whether a `Ref` from one draws the custom resource. */
const REFERRERS: readonly (readonly [type: string, draws: boolean])[] = [
  ["AWS::EKS::Nodegroup", true],
  ["AWS::SQS::Queue", true],
  ["AWS::IAM::Policy", false],
  ["AWS::Lambda::Permission", false],
  ["Custom::Other", false],
  ["AWS::CloudFormation::CustomResource", false],
];

describe("custom resources in use", () => {
  it("INV-37: a custom resource is an element exactly when a resource of a type that is not auxiliary names it with Ref", () => {
    const referrerArb = fc.record({
      write: fc.constantFrom(...WRITES),
      referrer: fc.constantFrom(...REFERRERS),
      // Below the custom resource's construct, too, where its element absorbs the referrer.
      at: fc.constantFrom("R#/Resource", "C/Child#/Resource", "Other#/Default"),
    });
    fc.assert(
      fc.property(
        fc.constantFrom("Custom::Thing", "AWS::CloudFormation::CustomResource"),
        fc.array(referrerArb, { maxLength: 3 }),
        (type, referrers) => {
          const resources: Record<string, TestResource> = {
            C: { type, path: "C/Default" },
            ...Object.fromEntries(
              referrers.map(({ write: [value], referrer: [referrerType], at }, index) => [
                `R${index}`,
                {
                  type: referrerType,
                  path: at.replace("#", String(index)),
                  properties: { Name: value },
                },
              ]),
            ),
          };
          const drawn = referrers.some(
            ({ write: [, byRef], referrer: [, draws] }) => byRef && draws,
          );
          const { model } = generate(multiStackAssembly({ S: { resources } }));
          const element = /^ {4}c = \w+ 'C' \{\n(?: {6}.*\n)*? {8}cfnTypes '([^']*)'/m.exec(model);
          expect(element !== null).toBe(drawn);
          if (element !== null) expect(element[1]?.split(", ")).toContain(type);
        },
      ),
    );
  });
});
