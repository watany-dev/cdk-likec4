import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import { assembly, stagedAssembly } from "./helpers.js";
import { framesOf, lambda, ref, viewBody, vpcResources } from "./vpcs.js";

const index = (model: string) => viewBody(model, "index of s");

describe("VPC frames", () => {
  it("frames a VPC around what is in its subnets, and each tier around its elements", () => {
    const { model } = generate(
      assembly({
        ...vpcResources(),
        Web: lambda("Web/Resource", [ref("publicSubnet")]),
        App: lambda("App/Resource", [ref("privateSubnet")]),
        Db: lambda("Db/Resource", [ref("isolatedSubnet")]),
        Both: lambda("Both/Resource", [ref("privateSubnet"), ref("isolatedSubnet")]),
        Outside: lambda("Outside/Resource", []),
      }),
    );
    expect(index(model)).toBe(
      [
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
        "        group 'Isolated subnets' {",
        "          include",
        "            s.db",
        "        }",
        "      }",
        "    }",
        "    include *",
        "    exclude s",
        "    autoLayout TopBottom 90 50",
      ].join("\n"),
    );
  });

  it("frames constructs inside a tier, and keeps the stack's frame beside a single frame of constructs", () => {
    const { model } = generate(
      assembly({
        ...vpcResources(),
        A: lambda("Api/A/Resource", [ref("privateSubnet")]),
        B: lambda("Api/B/Resource", [ref("privateSubnet")]),
        C: lambda("Jobs/C/Resource", []),
        D: lambda("Jobs/D/Resource", []),
      }),
    );
    expect(index(model)).toBe(
      [
        "    group 'S' {",
        "      group 'Jobs' {",
        "        include",
        "          s.jobsC,",
        "          s.jobsD",
        "      }",
        "      group 'Vpc' {",
        "        include",
        "          s.vpc",
        "        group 'Private subnets' {",
        "          group 'Api' {",
        "            include",
        "              s.apiA,",
        "              s.apiB",
        "          }",
        "        }",
        "      }",
        "    }",
        "    include *",
        "    exclude s",
        "    autoLayout TopBottom 90 50",
      ].join("\n"),
    );
  });

  it("puts what a security group or target group VpcId places directly in the VPC's frame", () => {
    const { model } = generate(
      assembly({
        ...vpcResources(),
        Sg: {
          type: "AWS::EC2::SecurityGroup",
          path: "Sg/Resource",
          properties: { VpcId: ref("Vpc") },
        },
        Tg: {
          type: "AWS::ElasticLoadBalancingV2::TargetGroup",
          path: "Tg/Resource",
          properties: { VpcId: ref("Vpc") },
        },
      }),
    );
    expect(framesOf(index(model))).toEqual(
      new Map([
        ["s.sg", ["S", "Vpc"]],
        ["s.tg", ["S", "Vpc"]],
        ["s.vpc", ["S", "Vpc"]],
      ]),
    );
  });

  it("leaves out an element in two VPCs, one whose placing value is no subnet of the assembly, and one that only passes a subnet along", () => {
    const { model } = generate(
      assembly({
        ...vpcResources(),
        ...vpcResources("Other"),
        Two: lambda("Two/Resource", [ref("privateSubnet"), ref("OtherprivateSubnet")]),
        Literal: lambda("Literal/Resource", [ref("privateSubnet"), "subnet-1"]),
        Param: {
          type: "AWS::SSM::Parameter",
          path: "Param/Resource",
          properties: { Type: "String", Value: ref("privateSubnet") },
        },
      }),
    );
    expect(framesOf(index(model))).toEqual(
      new Map([
        ["s.literal", ["S"]],
        ["s.param", ["S"]],
        ["s.two", ["S"]],
        ["s.otherVpc", ["S", "OtherVpc"]],
        ["s.vpc", ["S", "Vpc"]],
      ]),
    );
  });

  it("orders the frames of VPCs by title, and frames what each Stage places like one stack", () => {
    const resources = {
      ...vpcResources("B"),
      ...vpcResources("A"),
      A0: lambda("A0/Resource", [ref("BprivateSubnet")]),
      Zed: lambda("Zed/Resource", [ref("AprivateSubnet")]),
    };
    const view = index(generate(assembly(resources)).model);
    expect([...view.matchAll(/group '(\w+Vpc)'/g)].map(([, title]) => title)).toEqual([
      "AVpc",
      "BVpc",
    ]);
    const staged = generate(
      stagedAssembly({ Dev: { S: { resources } }, Prod: { S: { resources } } }),
    ).model;
    expect(index(staged)).toBe(view);
  });

  it("titles a VPC of another stack by its logical path, and resolves subnets through imports and nested stacks", () => {
    const { model } = generate(
      stagedAssembly({
        Prod: {
          Network: {
            resources: vpcResources(),
            outputs: {
              Private: { Value: ref("privateSubnet"), Export: { Name: "private" } },
              Public: { Value: ref("publicSubnet"), Export: { Name: "public" } },
            },
          },
          App: {
            resources: { App: lambda("App/Resource", [{ "Fn::ImportValue": "private" }]) },
            nested: {
              Inner: {
                parameters: { Subnet: { "Fn::ImportValue": "public" } },
                resources: { Web: lambda("Web/Resource", [ref("Subnet")]) },
              },
            },
          },
        },
      }),
    );
    expect(framesOf(viewBody(model, "app of app"))).toEqual(
      new Map([
        ["app.app", ["App", "Network/Vpc", "Private subnets"]],
        ["app.innerWeb", ["App", "Network/Vpc", "Public subnets"]],
      ]),
    );
  });

  it("changes nothing for a stack with no placing reference", () => {
    const resources = {
      A: lambda("Api/A/Resource", []),
      B: lambda("Api/B/Resource", []),
      C: lambda("C/Resource", []),
    };
    expect(index(generate(assembly(resources)).model)).toBe(
      [
        "    group 'S' {",
        "      include",
        "        s.c",
        "      group 'Api' {",
        "        include",
        "          s.apiA,",
        "          s.apiB",
        "      }",
        "    }",
        "    include *",
        "    exclude s",
        "    autoLayout TopBottom 90 50",
      ].join("\n"),
    );
  });
});
