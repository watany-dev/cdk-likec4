import { CfnResource, Stack } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { defaultLogicalId } from "../src/core/logical-id.js";

const idArb = fc.oneof(
  fc.constantFrom(
    "Default",
    "Resource",
    "Topic",
    "MyTopic",
    "my-topic",
    "Custom::Provider",
    "c",
    "1",
  ),
  fc.string({ minLength: 1, maxLength: 8 }).filter((id) => !id.includes("/")),
  fc.stringMatching(/^[A-Za-z0-9]{1,3}$/).map((id) => id.repeat(100)),
);

describe("defaultLogicalId", () => {
  it("is the logical id CDK gives a CfnResource at the same construct path below its stack", async () => {
    await fc.assert(
      fc.property(fc.array(idArb, { minLength: 1, maxLength: 5 }), (ids) => {
        let expected: string;
        try {
          const stack = new Stack();
          const scope = ids
            .slice(0, -1)
            .reduce<Construct>((parent, id) => new Construct(parent, id), stack);
          const resource = new CfnResource(scope, ids.at(-1) as string, {
            type: "AWS::SNS::Topic",
          });
          expected = stack.resolve(stack.getLogicalId(resource)) as string;
        } catch {
          // CDK rejects the construct ids, so no template has a resource there.
          return fc.pre(false);
        }
        expect(defaultLogicalId(ids)).toBe(expected);
      }),
    );
  });
});
