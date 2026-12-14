import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly, multiStackAssembly, stagedAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const ref = (id: string): Json => ({ Ref: id });
const runs = Number(process.env.FC_RUNS ?? 100);
const seed = process.env.FC_SEED === undefined ? {} : { seed: Number(process.env.FC_SEED) };

type Tier = "public" | "private" | "isolated";
const TIERS: readonly Tier[] = ["public", "private", "isolated"];
const TITLES: Readonly<Record<Tier, string>> = {
  public: "Public subnets",
  private: "Private subnets",
  isolated: "Isolated subnets",
};

/** A VPC with one subnet, route table and association per tier, and the gateways its routes use. */
function vpc(prefix = ""): Record<string, TestResource> {
  const resources: Record<string, TestResource> = {
    [`${prefix}Vpc`]: { type: "AWS::EC2::VPC", path: `${prefix}Vpc/Resource` },
    [`${prefix}Igw`]: { type: "AWS::EC2::InternetGateway", path: `${prefix}Vpc/IGW` },
    [`${prefix}Nat`]: {
      type: "AWS::EC2::NatGateway",
      path: `${prefix}Vpc/publicSubnet/NATGateway`,
      properties: { SubnetId: ref(`${prefix}publicSubnet`) },
    },
  };
  for (const tier of TIERS) {
    const at = `${prefix}Vpc/${tier}Subnet`;
    resources[`${prefix}${tier}Subnet`] = {
      type: "AWS::EC2::Subnet",
      path: `${at}/Subnet`,
      properties: { VpcId: ref(`${prefix}Vpc`) },
    };
    resources[`${prefix}${tier}Table`] = {
      type: "AWS::EC2::RouteTable",
      path: `${at}/RouteTable`,
    };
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

const fn = (path: string, subnets: readonly Json[]): TestResource => ({
  type: "AWS::Lambda::Function",
  path,
  properties: subnets.length === 0 ? {} : { VpcConfig: { SubnetIds: [...subnets] } },
});

/** The `view index` block of a model. */
const indexView = (model: string) =>
  model.slice(
    model.indexOf("  view index"),
    model.indexOf("\n  }\n", model.indexOf("  view index")),
  );
const beforeViews = (model: string) => model.slice(0, model.indexOf("views {"));

describe("VPC frames", () => {
  it("frames the VPC around what is in its subnets, and each tier of subnets around its elements", () => {
    const model = generate(
      assembly({
        ...vpc(),
        Web: fn("Web/Resource", [ref("publicSubnet")]),
        App: fn("App/Resource", [ref("privateSubnet")]),
        Both: fn("Both/Resource", [ref("privateSubnet"), ref("isolatedSubnet")]),
        Outside: fn("Outside/Resource", []),
      }),
    ).model;
    expect(indexView(model)).toBe(
      [
        "  view index of s {",
        "    group 'S' {",
        "      include",
        "        s.outside",
        "      group 'Vpc' {",
        "        include",
        "          s.both,",
        "          s.vpc",
        "        group 'Public subnets' {",
        "          include",
        "            s.web",
        "        }",
        "        group 'Private subnets' {",
        "          include",
        "            s.app",
        "        }",
        "      }",
        "    }",
        "    include *",
        "    exclude s",
      ].join("\n"),
    );
  });

  it("places by security group and target group VpcId, without a tier", () => {
    const model = generate(
      assembly({
        ...vpc(),
        Sg: {
          type: "AWS::EC2::SecurityGroup",
          path: "Shared/Resource",
          properties: { VpcId: ref("Vpc") },
        },
      }),
    ).model;
    expect(indexView(model)).toContain(
      "      group 'Vpc' {\n        include\n          s.shared,\n          s.vpc\n      }",
    );
  });

  it("leaves out of every VPC frame an element in two VPCs, and ignores subnets passed as values", () => {
    const model = generate(
      assembly({
        ...vpc(),
        ...vpc("Other"),
        Two: fn("Two/Resource", [ref("privateSubnet"), ref("OtherprivateSubnet")]),
        Param: {
          type: "AWS::SSM::Parameter",
          path: "Param/Resource",
          properties: { Type: "String", Value: ref("privateSubnet") },
        },
      }),
    ).model;
    const view = indexView(model);
    expect(view).toContain("      include\n        s.param,\n        s.two\n");
    expect(view).toContain("group 'OtherVpc' {");
  });

  it("orders the VPC frames by title, and frames what each Stage places alike", () => {
    const resources = {
      ...vpc("A"),
      ...vpc("B"),
      A0: fn("A0/Resource", [ref("BprivateSubnet")]),
      Zed: fn("Zed/Resource", [ref("AprivateSubnet")]),
    };
    const view = indexView(generate(assembly(resources)).model);
    expect(view.indexOf("group 'AVpc'")).toBeGreaterThan(0);
    expect(view.indexOf("group 'AVpc'")).toBeLessThan(view.indexOf("group 'BVpc'"));
    const staged = generate(
      stagedAssembly({ Dev: { S: { resources } }, Prod: { S: { resources } } }),
    ).model;
    expect(indexView(staged)).toBe(view);
  });

  it("leaves out an element when one of its placing values is no subnet or VPC of the assembly", () => {
    const model = generate(
      assembly({
        ...vpc(),
        Sg: {
          type: "AWS::EC2::SecurityGroup",
          path: "Literal/Sg",
          properties: { VpcId: ref("Vpc") },
        },
        Literal: {
          type: "AWS::Lambda::Function",
          path: "Literal/Resource",
          properties: {
            VpcConfig: {
              SubnetIds: ["subnet-1"],
              SecurityGroupIds: [{ "Fn::GetAtt": ["Sg", "GroupId"] }],
            },
          },
        },
        Queue: { type: "AWS::SQS::Queue", path: "Queue/Resource" },
        NotSubnet: fn("NotSubnet/Resource", [ref("Queue")]),
      }),
    ).model;
    const view = indexView(model);
    expect(view).toContain(
      "      include\n        s.literal,\n        s.notSubnet,\n        s.queue\n",
    );
  });

  it("names a VPC of another stack by its stack and construct path", () => {
    const model = generate(
      multiStackAssembly({
        Network: {
          resources: vpc(),
          outputs: { Private: { Value: ref("privateSubnet"), Export: { Name: "private" } } },
        },
        App: { resources: { App: fn("App/Resource", [{ "Fn::ImportValue": "private" }]) } },
      }),
    ).model;
    expect(model).toContain(
      "    group 'App' {\n      group 'Network/Vpc' {\n        group 'Private subnets' {\n          include\n            app.app\n",
    );
  });

  it("INV-50: VPC frames change only the views: each element whose placing properties name subnets of one VPC is in that VPC's frame, in the frame of its subnets' tier when they share one", () => {
    const placements = fc.array(fc.subarray([...TIERS]), { minLength: 1, maxLength: 5 });
    fc.assert(
      fc.property(placements, (functions) => {
        const placed = Object.fromEntries(
          functions.map((tiers, n) => [
            `Fn${n}`,
            fn(
              `Fn${n}/Resource`,
              tiers.map((tier) => ref(`${tier}Subnet`)),
            ),
          ]),
        );
        const bare = Object.fromEntries(
          functions.map((_, n) => [`Fn${n}`, fn(`Fn${n}/Resource`, [])]),
        );
        const model = generate(assembly({ ...vpc(), ...placed })).model;
        expect(beforeViews(model)).toBe(
          beforeViews(generate(assembly({ ...vpc(), ...bare })).model),
        );
        const view = indexView(model);
        const frameOf = (id: string) => {
          const at =
            view.indexOf(`s.${id}\n`) >= 0 ? view.indexOf(`s.${id}\n`) : view.indexOf(`s.${id},`);
          const opened = [...view.slice(0, at).matchAll(/group '([^']*)' \{|\}/g)];
          const open: string[] = [];
          for (const match of opened) {
            if (match[1] === undefined) open.pop();
            else open.push(match[1]);
          }
          return open.slice(1);
        };
        functions.forEach((tiers, n) => {
          const expected =
            tiers.length === 0
              ? []
              : tiers.length === 1
                ? ["Vpc", TITLES[tiers[0] as Tier]]
                : ["Vpc"];
          expect(frameOf(`fn${n}`)).toEqual(expected);
        });
      }),
      { numRuns: runs, ...seed },
    );
  });
});
