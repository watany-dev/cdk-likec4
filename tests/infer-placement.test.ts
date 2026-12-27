import { describe, expect, it } from "vite-plus/test";
import type { Template } from "../src/core/assembly.js";
import {
  networkTable,
  placeInVpcs,
  subnetTiers,
  SUBNETS,
  VPCS,
} from "../src/core/infer-placement.js";
import type { Tier } from "../src/core/infer-placement.js";
import type { LinkedTemplate } from "../src/core/cross-stack.js";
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
const map = (entries: Record<string, string>): Map<string, ConstructPath> =>
  new Map(Object.entries(entries).map(([id, path]) => [id, constructPath(path)]));
const same = (path: ConstructPath) => path;

/** `{ a: [{ b: [value] }] }` for the path `a.b`, with an array at every level CDK may write one. */
function at(path: string, value: Json): Record<string, Json> {
  const [head, ...rest] = path.split(".") as [string, ...string[]];
  return { [head]: rest.length === 0 ? [value] : [at(rest.join("."), value)] };
}

/** A VPC `Vpc` with one subnet per tier, `Pub`, `Priv` and `Iso`, and the routes that make them so. */
const network: readonly Resource[] = [
  ["Vpc", "AWS::EC2::VPC"],
  ["Igw", "AWS::EC2::InternetGateway"],
  ["Nat", "AWS::EC2::NatGateway", { SubnetId: ref("Pub") }],
  ...(["Pub", "Priv", "Iso"] as const).flatMap((subnet): Resource[] => [
    [subnet, "AWS::EC2::Subnet", { VpcId: ref("Vpc") }],
    [`${subnet}Table`, "AWS::EC2::RouteTable", { VpcId: ref("Vpc") }],
    [
      `${subnet}Assoc`,
      "AWS::EC2::SubnetRouteTableAssociation",
      { SubnetId: ref(subnet), RouteTableId: ref(`${subnet}Table`) },
    ],
  ]),
  [
    "PubRoute",
    "AWS::EC2::Route",
    { RouteTableId: ref("PubTable"), DestinationCidrBlock: "0.0.0.0/0", GatewayId: ref("Igw") },
  ],
  [
    "PrivRoute",
    "AWS::EC2::Route",
    { RouteTableId: ref("PrivTable"), DestinationCidrBlock: "0.0.0.0/0", NatGatewayId: ref("Nat") },
  ],
];

/**
 * The stack `<prefix>` with the network above and `resources`. The network is the element
 * `<prefix>/Vpc`; any other resource is the element `<prefix>/<logical id>`, or `<prefix>/<owner>`
 * when `owners` gives one.
 */
function stack(
  resources: readonly Resource[],
  { prefix = "S", owners = {} }: { prefix?: string; owners?: Record<string, string> } = {},
): LinkedTemplate {
  const inVpc = new Set(network.map(([id]) => id));
  const ids = [...network, ...resources].map(([id]) => id);
  return {
    template: template(...network, ...resources),
    refs: map(
      Object.fromEntries(
        ids.map((id) => [id, `${prefix}/${inVpc.has(id) ? "Vpc" : (owners[id] ?? id)}`]),
      ),
    ),
    resources: map(
      Object.fromEntries(
        ids.map((id) => [id, `${prefix}/${inVpc.has(id) ? "Vpc/" : ""}${id}/Resource`]),
      ),
    ),
  };
}

const placed = (templates: readonly LinkedTemplate[], logical = same) =>
  Object.fromEntries(placeInVpcs(templates, logical));
const fn = (id: string, subnets: readonly Json[]): Resource => [
  id,
  "AWS::Lambda::Function",
  { VpcConfig: { SubnetIds: [...subnets] } },
];

describe("subnetTiers", () => {
  const subnet = (id: string): Resource => [id, "AWS::EC2::Subnet"];
  const assoc = (id: string, subnetId: Json, table: string): Resource => [
    id,
    "AWS::EC2::SubnetRouteTableAssociation",
    { SubnetId: subnetId, RouteTableId: ref(table) },
  ];
  const route = (table: string, target: Record<string, Json>, cidr = "0.0.0.0/0"): Resource => [
    `${table}Route${Object.keys(target).join("")}${cidr}`,
    "AWS::EC2::Route",
    { RouteTableId: ref(table), DestinationCidrBlock: cidr, ...target },
  ];
  const tiers = (...rest: readonly Resource[]) => {
    const resources: readonly Resource[] = [
      ["Igw", "AWS::EC2::InternetGateway"],
      ["Vgw", "AWS::EC2::VPNGateway"],
      ["Nat", "AWS::EC2::NatGateway"],
      ["Ta", "AWS::EC2::RouteTable"],
      ["Tb", "AWS::EC2::RouteTable"],
      ...rest,
    ];
    const ids = map(Object.fromEntries(resources.map(([id]) => [id, id])));
    return Object.fromEntries(subnetTiers([{ template: template(...resources), resources: ids }]));
  };

  it("tells public, private and isolated subnets apart by the default routes of their tables", () => {
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        subnet("C"),
        subnet("D"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", ref("B"), "Tb"),
        assoc("AC", ref("C"), "Tc"),
        route("Ta", { GatewayId: ref("Igw") }),
        route("Tb", { NatGatewayId: ref("Nat") }),
      ),
    ).toEqual({ A: "public", B: "private", C: "isolated", D: "isolated" });
  });

  it("counts a gateway that is not an internet gateway as private, and IPv6 default routes", () => {
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", ref("B"), "Tb"),
        route("Ta", { GatewayId: ref("Vgw") }),
        [
          "Rb",
          "AWS::EC2::Route",
          { RouteTableId: ref("Tb"), DestinationIpv6CidrBlock: "::/0", GatewayId: ref("Igw") },
        ],
      ),
    ).toEqual({ A: "private", B: "public" });
  });

  it("makes a table with a route to an internet gateway public, whatever the order of its routes", () => {
    const routes = (table: string) => [
      route(table, { NatGatewayId: ref("Nat") }),
      route(table, { GatewayId: ref("Igw") }),
    ];
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", ref("B"), "Tb"),
        ...routes("Ta"),
        ...routes("Tb").reverse(),
      ),
    ).toEqual({ A: "public", B: "public" });
  });

  it("ignores routes that are not default routes, and associations of what is no subnet of the template", () => {
    expect(
      tiers(
        subnet("A"),
        subnet("B"),
        assoc("AA", ref("A"), "Ta"),
        assoc("AB", "subnet-1", "Tb"),
        assoc("AC", ref("Igw"), "Tb"),
        assoc("AD", ref("Elsewhere"), "Tb"),
        route("Ta", { GatewayId: ref("Igw") }, "10.0.0.0/8"),
        route("Tb", { GatewayId: ref("Igw") }),
        ["Rc", "AWS::EC2::Route", { RouteTableId: ref("Ta"), DestinationCidrBlock: ref("Cidr") }],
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
    ).toEqual({ A: "isolated", B: "isolated" });
  });
});

describe("networkTable", () => {
  const spot = (vpc: string, ...tiers: readonly Tier[]) => ({ vpc, tiers: new Set(tiers) });

  it("puts a VPC across all its tiers, and a subnet in the VPC its VpcId names, in its own tier", () => {
    expect(Object.fromEntries(networkTable([stack([])], same))).toEqual({
      "S/Vpc/Vpc/Resource": spot("S/Vpc", "public", "private", "isolated"),
      "S/Vpc/Pub/Resource": spot("S/Vpc", "public"),
      "S/Vpc/Priv/Resource": spot("S/Vpc", "private"),
      "S/Vpc/Iso/Resource": spot("S/Vpc", "isolated"),
    });
  });

  it("names the VPC by the logical path of its element", () => {
    const table = networkTable([stack([])], (path) => constructPath(path.replace("S/", "L/")));
    expect(table.get(constructPath("S/Vpc/Pub/Resource"))).toEqual(spot("L/Vpc", "public"));
  });

  it("follows a subnet's VpcId into another template, and leaves out a subnet in no VPC of the assembly", () => {
    const network = stack([]);
    const subnets: LinkedTemplate = {
      template: template(
        ["Imported", "AWS::EC2::Subnet", { VpcId: { "Fn::ImportValue": "vpc" } }],
        ["Literal", "AWS::EC2::Subnet", { VpcId: "vpc-1" }],
        ["OfSubnet", "AWS::EC2::Subnet", { VpcId: { "Fn::GetAtt": ["Imported", "VpcId"] } }],
      ),
      refs: map({ Imported: "T/Imported", Literal: "T/Literal", OfSubnet: "T/OfSubnet" }),
      resources: map({
        Imported: "T/Imported/Subnet",
        Literal: "T/Literal/Subnet",
        OfSubnet: "T/OfSubnet/Subnet",
        "Fn::ImportValue:vpc": "S/Vpc/Vpc/Resource",
      }),
    };
    const table = networkTable([subnets, network], same);
    expect(table.get(constructPath("T/Imported/Subnet"))).toEqual(spot("S/Vpc", "isolated"));
    expect(table.has(constructPath("T/Literal/Subnet"))).toBe(false);
    // Only a VPC places a subnet, so the table does not depend on the order of the subnets.
    expect(table.has(constructPath("T/OfSubnet/Subnet"))).toBe(false);
    expect(table.size).toBe(5);
  });
});

describe("placeInVpcs", () => {
  it.each(Object.entries(SUBNETS).flatMap(([type, paths]) => paths.map((path) => [type, path])))(
    "places %s by %s in the subnet's VPC and tier",
    (type, path) => {
      expect(placed([stack([["Fn", type, at(path, ref("Priv"))]])])).toEqual({
        "S/Fn": { vpc: "S/Vpc", tier: "private" },
        "S/Vpc": { vpc: "S/Vpc", tier: undefined },
      });
    },
  );

  it.each(Object.entries(VPCS).flatMap(([type, paths]) => paths.map((path) => [type, path])))(
    "places %s by %s in the VPC, in no tier",
    (type, path) => {
      expect(placed([stack([["Sg", type, { [path]: ref("Vpc") }]])])["S/Sg"]).toEqual({
        vpc: "S/Vpc",
        tier: undefined,
      });
    },
  );

  it("draws the VPC directly in its frame, though its NAT gateways are in public subnets", () => {
    expect(placed([stack([])])).toEqual({ "S/Vpc": { vpc: "S/Vpc", tier: undefined } });
  });

  it("puts an element in the tier its subnets share, and directly in the VPC across tiers", () => {
    const result = placed([
      stack(
        [
          fn("Twice", [ref("Pub"), ref("Pub")]),
          fn("Across", [ref("Pub"), ref("Iso")]),
          ["Endpoint", "AWS::EC2::VPCEndpoint", { SubnetIds: [ref("Iso")], VpcId: ref("Vpc") }],
          fn("Fn", [ref("Priv")]),
          ["Sg", "AWS::EC2::SecurityGroup", { VpcId: ref("Vpc") }],
          fn("Other", [ref("Pub")]),
        ],
        { owners: { Sg: "Fn", Other: "Fn" } },
      ),
    ]);
    expect(result).toEqual({
      "S/Twice": { vpc: "S/Vpc", tier: "public" },
      "S/Across": { vpc: "S/Vpc", tier: undefined },
      // A VpcId tells no tier, so it keeps the tier of the subnets beside it.
      "S/Endpoint": { vpc: "S/Vpc", tier: "isolated" },
      // An element is where all the resources it holds are.
      "S/Fn": { vpc: "S/Vpc", tier: undefined },
      "S/Vpc": { vpc: "S/Vpc", tier: undefined },
    });
  });

  it("reads a VpcId that names a subnet's VpcId as the VPC alone", () => {
    expect(
      placed([
        stack([["Sg", "AWS::EC2::SecurityGroup", { VpcId: { "Fn::GetAtt": ["Priv", "VpcId"] } }]]),
      ])["S/Sg"],
    ).toEqual({ vpc: "S/Vpc", tier: undefined });
  });

  it("leaves out an element with a placing value that names no subnet or VPC of the assembly", () => {
    const result = placed([
      stack([
        fn("Literal", [ref("Priv"), "subnet-1"]),
        fn("NotNetwork", [ref("Priv"), ref("Queue")]),
        ["Queue", "AWS::SQS::Queue"],
        fn("Unresolved", [{ "Fn::ImportValue": "nowhere" }]),
        ["Sg", "AWS::EC2::SecurityGroup", { VpcId: "vpc-1" }],
        fn("Bare", []),
        ["Param", "AWS::SSM::Parameter", { Value: ref("Priv") }],
      ]),
    ]);
    expect(Object.keys(result)).toEqual(["S/Vpc"]);
  });

  it("leaves out an element in two VPCs", () => {
    const other = stack([], { prefix: "O" });
    const named: LinkedTemplate = {
      template: template(fn("Two", [ref("Priv"), { "Fn::ImportValue": "other" }])),
      refs: map({ Two: "S/Two" }),
      resources: map({
        Priv: "S/Vpc/Priv/Resource",
        "Fn::ImportValue:other": "O/Vpc/Priv/Resource",
      }),
    };
    expect(Object.keys(placed([stack([]), other, named]))).toEqual(["S/Vpc", "O/Vpc"]);
  });

  it("places by a subnet of another stack, in that stack's VPC", () => {
    const app: LinkedTemplate = {
      template: template(fn("App", [{ "Fn::ImportValue": "private" }])),
      refs: map({ App: "A/App" }),
      resources: map({ "Fn::ImportValue:private": "S/Vpc/Priv/Resource" }),
    };
    expect(placed([app, stack([])])["A/App"]).toEqual({ vpc: "S/Vpc", tier: "private" });
  });

  it("merges the Stages of an element and of its VPC in the logical model", () => {
    const logical = (path: ConstructPath) => constructPath(path.replace(/^(Dev|Prod)\//, ""));
    const staged = (stage: string, subnet: Json) =>
      stack([fn("Fn", [subnet])], { prefix: `${stage}/S` });
    expect(placed([staged("Dev", ref("Priv")), staged("Prod", ref("Priv"))], logical)).toEqual({
      "S/Fn": { vpc: "S/Vpc", tier: "private" },
      "S/Vpc": { vpc: "S/Vpc", tier: undefined },
    });
    expect(
      placed([staged("Dev", ref("Priv")), staged("Prod", ref("Pub"))], logical)["S/Fn"],
    ).toEqual({ vpc: "S/Vpc", tier: undefined });
    expect(placed([staged("Dev", ref("Priv")), staged("Prod", "subnet-1")], logical)["S/Fn"]).toBe(
      undefined,
    );
  });
});
