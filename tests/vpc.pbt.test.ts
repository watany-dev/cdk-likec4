import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "./output-contract.js";
import type { Json } from "../src/core/ir.js";
import { assembly, stagedAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";
import { framesOf, ref, TIER_NAMES, TIER_TITLES, viewBody, vpcResources } from "./vpcs.js";
import type { TierName } from "./vpcs.js";

const runs = Number(process.env.FC_RUNS ?? 100);
const seed = process.env.FC_SEED === undefined ? {} : { seed: Number(process.env.FC_SEED) };

interface Placed {
  /** The tiers of the subnets that the function's `VpcConfig` names. */
  readonly tiers: readonly TierName[];
  /** Also a subnet id that no stack makes. */
  readonly literal: boolean;
  /** A security group beside the function, in its construct, whose `VpcId` names the VPC. */
  readonly group: boolean;
  /** Under the construct `Api`, rather than at the top of the stack. */
  readonly underApi: boolean;
}

const placedArbitrary = fc.record({
  tiers: fc.subarray([...TIER_NAMES]),
  literal: fc.boolean(),
  group: fc.boolean(),
  underApi: fc.boolean(),
});

/** The function `Fn<n>` and its security group, with their placing properties or without them. */
function functionResources(
  { tiers, literal, group, underApi }: Placed,
  n: number,
  placing: boolean,
): Record<string, TestResource> {
  const at = `${underApi ? "Api/" : ""}Fn${n}`;
  const subnets: Json[] = [
    ...tiers.map((tier) => ref(`${tier}Subnet`)),
    ...(literal ? ["subnet-1"] : []),
  ];
  return {
    [`Fn${n}`]: {
      type: "AWS::Lambda::Function",
      path: `${at}/Resource`,
      properties: placing && subnets.length > 0 ? { VpcConfig: { SubnetIds: subnets } } : {},
    },
    ...(group
      ? {
          [`Fn${n}Sg`]: {
            type: "AWS::EC2::SecurityGroup",
            path: `${at}/Sg`,
            properties: placing ? { VpcId: ref("Vpc") } : {},
          },
        }
      : {}),
  };
}

/** The frames of VPC and tier that an element goes in, inside the stack's frame. */
function expectedPlace({ tiers, literal, group }: Placed): readonly string[] {
  if (literal || (tiers.length === 0 && !group)) return [];
  const [tier, ...others] = tiers;
  return tier === undefined || others.length > 0 ? ["Vpc"] : ["Vpc", TIER_TITLES[tier]];
}

const beforeViews = (model: string) => model.slice(0, model.indexOf("views {"));

describe("VPC frames", () => {
  it("INV-51: VPC frames change only the views; an element whose placing references all name subnets of one VPC is in that VPC's frame, in its tier's frame when they share one", async () => {
    await fc.assert(
      fc.property(
        fc.array(placedArbitrary, { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        (functions, staged) => {
          const resources = (placing: boolean) =>
            Object.assign(
              vpcResources(),
              ...functions.map((each, n) => functionResources(each, n, placing)),
            ) as Record<string, TestResource>;
          const run = (placing: boolean) =>
            generate(
              staged
                ? stagedAssembly({
                    Dev: { S: { resources: resources(placing) } },
                    Prod: { S: { resources: resources(placing) } },
                  })
                : assembly(resources(placing)),
            );
          const placed = run(true);
          const bare = run(false);
          expect(beforeViews(placed.model)).toBe(beforeViews(bare.model));
          expect(placed.warnings).toEqual(bare.warnings);
          const frames = framesOf(viewBody(placed.model, "index of s"));
          expect(frames.get("s.vpc")).toEqual(["S", "Vpc"]);
          functions.forEach((each, n) => {
            const id = `s.${each.underApi ? "apiFn" : "fn"}${n}`;
            const [stack, ...inside] = frames.get(id) ?? [];
            const place = expectedPlace(each);
            expect(stack).toBe("S");
            expect(inside.slice(0, place.length)).toEqual(place);
            // Below the VPC and the tier, only the frame of the construct around the element.
            expect(inside.slice(place.length)).toEqual(inside.length > place.length ? ["Api"] : []);
            if (inside.length > place.length) expect(each.underApi).toBe(true);
          });
        },
      ),
      { numRuns: runs, ...seed },
    );
  });
});
