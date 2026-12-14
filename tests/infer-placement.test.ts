import { describe, expect, it } from "vite-plus/test";
import type { Template } from "../src/core/assembly.js";
import { inferPlacement, subnetTiers, SUBNETS, VPCS } from "../src/core/infer-placement.js";
import { constructPath } from "../src/core/ir.js";
import type { ConstructPath, Json } from "../src/core/ir.js";

type Resource = [logicalId: string, type: string, properties?: Record<string, Json>];

const template = (...resources: readonly Resource[]): Template => ({
  resources: resources.map(([logicalId, type, properties = {}]) => ({
    logicalId,
    type,
    properties,
  })),
  exports: [],
  outputs: [],
  nestedStacks: [],
  products: [],
});
const ref = (id: string): Json => ({ Ref: id });
const p = constructPath;
const map = (entries: Record<string, string>): Map<string, ConstructPath> =>
  new Map(Object.entries(entries).map(([id, path]) => [id, p(path)]));

/** `{ a: { b: value } }` for the path `a.b`, with an array at every level CDK writes one. */
function at(path: string, value: Json): Record<string, Json> {
  const [head, ...rest] = path.split(".") as [string, ...string[]];
  return { [head]: rest.length === 0 ? [value] : [at(rest.join("."), value)] };
}

describe("inferPlacement", () => {
  const elements = map({ Fn: "S/Fn", Sg: "S/Sg", Sub: "S/Vpc", Vpc: "S/Vpc", Nat: "S/Vpc" });
  const subnets = map({ Sub: "S/Vpc/Sub/Subnet" });
  const subnetVpcs = map({ Sub: "S/Vpc" });
  const vpcs = map({ Vpc: "S/Vpc" });
  const infer = (...resources: readonly Resource[]) =>
    inferPlacement(template(...resources), elements, subnets, subnetVpcs, vpcs);

  it.each(Object.entries(SUBNETS).flatMap(([type, paths]) => paths.map((path) => [type, path])))(
    "places %s by %s in the subnet and its VPC",
    (type, path) => {
      expect(infer(["Fn", type, at(path, ref("Sub"))])).toEqual([
        { element: "S/Fn", vpcs: ["S/Vpc"], subnets: ["S/Vpc/Sub/Subnet"] },
      ]);
    },
  );

  it.each(Object.entries(VPCS).flatMap(([type, paths]) => paths.map((path) => [type, path])))(
    "places %s by %s in the VPC, in no subnet",
    (type, path) => {
      expect(infer(["Sg", type, { [path]: ref("Vpc") }])).toEqual([
        { element: "S/Sg", vpcs: ["S/Vpc"], subnets: [] },
      ]);
    },
  );

  it("places by subnets and VpcId together", () => {
    expect(
      infer(["Fn", "AWS::EC2::VPCEndpoint", { SubnetIds: [ref("Sub")], VpcId: ref("Vpc") }]),
    ).toEqual([{ element: "S/Fn", vpcs: ["S/Vpc", "S/Vpc"], subnets: ["S/Vpc/Sub/Subnet"] }]);
  });

  it("lets the VPC's own element span it", () => {
    expect(infer(["Vpc", "AWS::EC2::VPC"])).toEqual([
      { element: "S/Vpc", vpcs: ["S/Vpc"], subnets: undefined },
    ]);
  });

  it("does not know the VPC when one placing reference names no subnet or VPC", () => {
    expect(
      infer([
        "Fn",
        "AWS::Lambda::Function",
        { VpcConfig: { SubnetIds: [ref("Sub"), "subnet-1"] } },
      ]),
    ).toEqual([{ element: "S/Fn", vpcs: undefined, subnets: ["S/Vpc/Sub/Subnet"] }]);
    expect(
      infer(["Fn", "AWS::Lambda::Function", { VpcConfig: { SubnetIds: [ref("Sub"), ref("Sg")] } }]),
    ).toEqual([{ element: "S/Fn", vpcs: undefined, subnets: ["S/Vpc/Sub/Subnet"] }]);
    expect(infer(["Sg", "AWS::EC2::SecurityGroup", { VpcId: ref("Sub") }])).toEqual([
      { element: "S/Sg", vpcs: undefined, subnets: [] },
    ]);
  });

  it("leaves out resources of no element, with no placing property, or naming subnets elsewhere", () => {
    expect(
      infer(
        ["Other", "AWS::Lambda::Function", { VpcConfig: { SubnetIds: [ref("Sub")] } }],
        ["Fn", "AWS::Lambda::Function", { Environment: { Variables: { S: ref("Sub") } } }],
        ["Sg", "AWS::SSM::Parameter", { Value: ref("Sub") }],
      ),
    ).toEqual([]);
  });
});

describe("subnetTiers", () => {
  const paths = map({ A: "S/A", B: "S/B", C: "S/C" });
  const subnet = (id: string): Resource => [id, "AWS::EC2::Subnet"];
  const assoc = (id: string, subnetId: Json, table: string): Resource => [
    id,
    "AWS::EC2::SubnetRouteTableAssociation",
    { SubnetId: subnetId, RouteTableId: ref(table) },
  ];
  const route = (
    id: string,
    table: string,
    target: Record<string, Json>,
    cidr = "0.0.0.0/0",
  ): Resource => [
    id,
    "AWS::EC2::Route",
    { RouteTableId: ref(table), DestinationCidrBlock: cidr, ...target },
  ];
  const gateways: Resource[] = [
    ["Igw", "AWS::EC2::InternetGateway"],
    ["Vgw", "AWS::EC2::VPNGateway"],
    ["Nat", "AWS::EC2::NatGateway"],
  ];
  const tiers = (...resources: readonly Resource[]) =>
    Object.fromEntries(subnetTiers(template(...gateways, ...resources), paths));

  it("tells public, private and isolated subnets apart by their default routes", () => {
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        subnet("C"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", ref("B"), "Tb"),
        assoc("AC", ref("C"), "Tc"),
        route("Ra", "Ta", { GatewayId: ref("Igw") }),
        route("Rb", "Tb", { NatGatewayId: ref("Nat") }),
      ),
    ).toEqual({ "S/A": "public", "S/B": "private", "S/C": "isolated" });
  });

  it("counts a gateway that is not an internet gateway as private, and IPv6 default routes", () => {
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", ref("B"), "Tb"),
        route("Ra", "Ta", { GatewayId: ref("Vgw") }),
        [
          "Rb",
          "AWS::EC2::Route",
          { RouteTableId: ref("Tb"), DestinationIpv6CidrBlock: "::/0", GatewayId: ref("Igw") },
        ],
      ),
    ).toEqual({ "S/A": "private", "S/B": "public" });
  });

  it("makes a table with an internet route public, whatever the order of its routes", () => {
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", ref("B"), "Tb"),
        route("Ra1", "Ta", { NatGatewayId: ref("Nat") }),
        route("Ra2", "Ta", { GatewayId: ref("Igw") }),
        route("Rb1", "Tb", { GatewayId: ref("Igw") }),
        route("Rb2", "Tb", { NatGatewayId: ref("Nat") }),
      ),
    ).toEqual({ "S/A": "public", "S/B": "public" });
  });

  it("ignores routes that are not default routes and associations of what is no subnet", () => {
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", "subnet-1", "Tb"),
        assoc("AC", ref("Igw"), "Tb"),
        route("Ra", "Ta", { GatewayId: ref("Igw") }, "10.0.0.0/8"),
        route("Rb", "Tb", { GatewayId: ref("Igw") }),
        [
          "Rc",
          "AWS::EC2::Route",
          { RouteTableId: ref("Ta"), DestinationCidrBlock: { Ref: "Cidr" } },
        ],
        [
          "X",
          "AWS::EC2::SubnetNetworkAclAssociation",
          { SubnetId: ref("B"), RouteTableId: ref("Tb") },
        ],
        [
          "Y",
          "AWS::EC2::TransitGatewayRoute",
          { RouteTableId: ref("Ta"), DestinationCidrBlock: "0.0.0.0/0" },
        ],
      ),
    ).toEqual({ "S/A": "isolated", "S/B": "isolated" });
  });
});
