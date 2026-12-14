import type { Json } from "../src/core/ir.js";
import type { TestResource } from "./helpers.js";

export const ref = (id: string): Json => ({ Ref: id });

export type TierName = "public" | "private" | "isolated";
export const TIER_NAMES: readonly TierName[] = ["public", "private", "isolated"];
export const TIER_TITLES: Readonly<Record<TierName, string>> = {
  public: "Public subnets",
  private: "Private subnets",
  isolated: "Isolated subnets",
};

/**
 * The resources of a VPC as `ec2.Vpc` writes them, at `<prefix>Vpc`: one subnet per tier, each with
 * a route table and association, the default routes that give the tiers, and a NAT gateway in the
 * public subnet. Logical ids are `<prefix><tier>Subnet` and so on.
 */
export function vpcResources(prefix = ""): Record<string, TestResource> {
  const resources: Record<string, TestResource> = {
    [`${prefix}Vpc`]: { type: "AWS::EC2::VPC", path: `${prefix}Vpc/Resource` },
    [`${prefix}Igw`]: { type: "AWS::EC2::InternetGateway", path: `${prefix}Vpc/IGW` },
    [`${prefix}Nat`]: {
      type: "AWS::EC2::NatGateway",
      path: `${prefix}Vpc/publicSubnet/NATGateway`,
      properties: { SubnetId: ref(`${prefix}publicSubnet`) },
    },
  };
  for (const tier of TIER_NAMES) {
    const at = `${prefix}Vpc/${tier}Subnet`;
    resources[`${prefix}${tier}Subnet`] = {
      type: "AWS::EC2::Subnet",
      path: `${at}/Subnet`,
      properties: { VpcId: ref(`${prefix}Vpc`) },
    };
    resources[`${prefix}${tier}Table`] = { type: "AWS::EC2::RouteTable", path: `${at}/RouteTable` };
    resources[`${prefix}${tier}Assoc`] = {
      type: "AWS::EC2::SubnetRouteTableAssociation",
      path: `${at}/RouteTableAssociation`,
      properties: {
        SubnetId: ref(`${prefix}${tier}Subnet`),
        RouteTableId: ref(`${prefix}${tier}Table`),
      },
    };
    if (tier !== "isolated")
      resources[`${prefix}${tier}Route`] = {
        type: "AWS::EC2::Route",
        path: `${at}/DefaultRoute`,
        properties: {
          RouteTableId: ref(`${prefix}${tier}Table`),
          DestinationCidrBlock: "0.0.0.0/0",
          ...(tier === "public"
            ? { GatewayId: ref(`${prefix}Igw`) }
            : { NatGatewayId: ref(`${prefix}Nat`) }),
        },
      };
  }
  return resources;
}

/** A Lambda function at `path` in `subnets`, or in no VPC for none. */
export const lambda = (path: string, subnets: readonly Json[]): TestResource => ({
  type: "AWS::Lambda::Function",
  path,
  properties: subnets.length === 0 ? {} : { VpcConfig: { SubnetIds: [...subnets] } },
});

/** The block of the view `head` (such as `index of s`) in a generated `model.c4`, without its braces. */
export function viewBody(model: string, head: string): string {
  const start = model.indexOf(`  view ${head} {\n`);
  return model.slice(model.indexOf("\n", start) + 1, model.indexOf("\n  }\n", start));
}

/** The frames around each element that the view's `group`s include, outermost first. */
export function framesOf(body: string): Map<string, readonly string[]> {
  const open: string[] = [];
  const frames = new Map<string, readonly string[]>();
  for (const line of body.split("\n").map((each) => each.trim())) {
    const group = /^group '([^']*)' \{$/.exec(line);
    if (group !== null) open.push(group[1] as string);
    else if (line === "}") open.pop();
    else if (/^\w+\.[\w.]+,?$/.test(line)) frames.set(line.replace(/,$/, ""), [...open]);
  }
  return frames;
}
