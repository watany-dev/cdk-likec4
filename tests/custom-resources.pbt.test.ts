import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "./output-contract.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, withoutInternals } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const WRITES: readonly (readonly [value: Json, byRef: boolean])[] = [
  [{ Ref: "C" }, true],
  [[{ "Fn::Join": [":", ["x", { Ref: "C" }]] }], true],
  [{ "Fn::GetAtt": ["C", "Arn"] }, false],
  [{ "Fn::Sub": "${C}-q" }, true],
  [{ "Fn::Sub": ["${X}", { X: { Ref: "C" } }] }, true],
  [{ "Fn::Sub": "${C.Arn}" }, false],
  [{ "Fn::Sub": "${!C}" }, false],
  [{ "Fn::Sub": ["${C}", { C: "x" }] }, false],
  ["C", false],
];

const REFERRERS: readonly (readonly [type: string, draws: boolean])[] = [
  ["AWS::EKS::Nodegroup", true],
  ["AWS::SQS::Queue", true],
  ["AWS::IAM::Policy", false],
  ["AWS::Lambda::Permission", false],
  ["Custom::Other", false],
  ["AWS::CloudFormation::CustomResource", false],
];

const UNDER_THE_CUSTOM_RESOURCE = "C/Child#/Resource";

describe("custom resources named by Ref", () => {
  it("INV-39: a custom resource is an element exactly when a resource of a type that is not auxiliary names it with Ref", async () => {
    const referrerArb = fc.record({
      write: fc.constantFrom(...WRITES),
      referrer: fc.constantFrom(...REFERRERS),
      at: fc.constantFrom("R#/Resource", UNDER_THE_CUSTOM_RESOURCE, "Other#/Default"),
    });
    await fc.assert(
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
          const element = /^ {4}c = \w+ 'C' \{\n(?: {6}.*\n)*? {8}cfnTypes '([^']*)'/m.exec(
            withoutInternals(model),
          );
          expect(element !== null).toBe(drawn);
          if (element !== null) expect(element[1]?.split(", ")).toContain(type);
        },
      ),
    );
  });
});
