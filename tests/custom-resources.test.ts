import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, nestedStackId } from "./helpers.js";
import type { TestResource, TestStack } from "./helpers.js";

const ref = (id: string): Json => ({ Ref: id });
const cluster: TestResource = {
  type: "Custom::AWSCDK-EKS-Cluster",
  path: "Cluster/Resource/Resource/Default",
};
const nodegroup = (clusterName: Json): TestResource => ({
  type: "AWS::EKS::Nodegroup",
  path: "Cluster/Nodegroup/Resource",
  properties: { ClusterName: clusterName },
});
const element = "    clusterResourceResource = resource 'Resource' {";

describe("custom resources named by Ref", () => {
  it("draws a custom resource that a resource of another type names with Ref", () => {
    const { model, warnings } = generate(
      multiStackAssembly({ S: { resources: { C: cluster, N: nodegroup(ref("C")) } } }),
    );
    expect(warnings).toEqual([]);
    expect(model).toContain(
      `${element}\n      #generated\n      description 'Cluster/Resource'\n      icon aws:elastic-kubernetes-service\n`,
    );
    expect(model).toContain("        cfnTypes 'Custom::AWSCDK-EKS-Cluster'\n");
  });

  it("leaves out a custom resource named only by Fn::GetAtt, by auxiliary or custom types, or by no one", () => {
    const named = (by: Record<string, TestResource>) =>
      generate(multiStackAssembly({ S: { resources: { C: cluster, ...by } } })).model;
    const policy: TestResource = {
      type: "AWS::IAM::Policy",
      path: "P/Resource",
      properties: { PolicyName: ref("C") },
    };
    const profile: TestResource = {
      type: "Custom::AWSCDK-EKS-FargateProfile",
      path: "Profile/Resource/Default",
      properties: { Config: { clusterName: ref("C") } },
    };
    for (const by of [
      {},
      { N: nodegroup({ "Fn::GetAtt": ["C", "Arn"] }) },
      { N: nodegroup({ "Fn::Join": ["", [{ "Fn::GetAtt": ["C", "Name"] }]] }) },
      { P: policy },
      { F: profile },
      { N: nodegroup({ "Fn::Sub": "${C.Arn}" }) },
      { N: nodegroup({ "Fn::Sub": "${!C}" }) },
      { N: nodegroup({ "Fn::Sub": ["${C}", { C: "literal" }] }) },
    ])
      expect(named(by)).not.toContain(element);
    expect(named({ N: nodegroup([{ "Fn::Join": ["", [ref("C")]] }]) })).toContain(element);
    // CloudFormation reads `${C}` in `Fn::Sub` as `Ref C`.
    expect(named({ N: nodegroup({ "Fn::Sub": "${C}-q" }) })).toContain(element);
    expect(named({ N: nodegroup({ "Fn::Sub": ["${X}-q", { X: ref("C") }] }) })).toContain(element);
    const legacy = { type: "AWS::CloudFormation::CustomResource", path: "Cluster/Resource" };
    expect(
      generate(multiStackAssembly({ S: { resources: { C: legacy, N: nodegroup(ref("C")) } } }))
        .model,
    ).toContain("    cluster = resource 'Cluster' {");
  });

  it("draws one named through a nested stack's Parameters and Outputs as if it were direct (INV-22)", () => {
    const flat = generate(
      multiStackAssembly({
        S: {
          resources: {
            C: cluster,
            N: nodegroup(ref("C")),
            N2: { ...nodegroup(ref("C")), path: "Inner/Nodegroup/Resource" },
          },
        },
      }),
    );
    const throughParametersAndOutputs: TestStack = {
      resources: {
        C: cluster,
        N: nodegroup({ "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.Name"] }),
      },
      nested: {
        Inner: {
          parameters: { Name: ref("C") },
          resources: { N2: { ...nodegroup(ref("Name")), path: "Nodegroup/Resource" } },
          outputs: {
            Name: { Value: { "Fn::GetAtt": [nestedStackId("Deeper"), "Outputs.Name"] } },
          },
          nested: {
            Deeper: {
              parameters: { Name: ref("Name") },
              resources: {},
              outputs: { Name: { Value: ref("Name") } },
            },
          },
        },
      },
    };
    expect(generate(multiStackAssembly({ S: throughParametersAndOutputs }))).toEqual(flat);
    const bySub: TestStack = {
      resources: {
        C: cluster,
        N: nodegroup({ "Fn::Sub": `\${${nestedStackId("Inner")}.Outputs.Name}` }),
      },
      nested: {
        Inner: {
          parameters: { Name: { "Fn::Sub": "${C}" } },
          resources: { N2: { ...nodegroup({ "Fn::Sub": "${Name}" }), path: "Nodegroup/Resource" } },
          outputs: { Name: { Value: { "Fn::Sub": "${Name}" } } },
        },
      },
    };
    expect(generate(multiStackAssembly({ S: bySub }))).toEqual(flat);
  });

  it("draws one that a nested stack hands back through Outputs alone, and not one passed to a nested stack that leaves it unused", () => {
    const handedBack = generate(
      multiStackAssembly({
        S: {
          resources: { N: nodegroup({ "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.Name"] }) },
          nested: { Inner: { resources: { C: cluster }, outputs: { Name: { Value: ref("C") } } } },
        },
      }),
    );
    expect(handedBack.model).toContain("    innerClusterResourceResource = resource 'Resource' {");
    expect(
      generate(
        multiStackAssembly({
          S: {
            resources: {
              N: nodegroup({ "Fn::Sub": `\${${nestedStackId("Inner")}.Outputs.Name}` }),
            },
            nested: {
              Inner: {
                resources: { C: cluster },
                outputs: { Name: { Value: { "Fn::Sub": "${C}" } } },
              },
            },
          },
        }),
      ),
    ).toEqual(handedBack);
    const unused = generate(
      multiStackAssembly({
        S: {
          resources: { C: cluster },
          nested: { Inner: { parameters: { Name: ref("C") }, resources: {} } },
        },
      }),
    );
    expect(unused.model).not.toContain(element);
  });

  it("leaves out one behind an Outputs attribute that no nested stack's output defines", () => {
    const leftOut = (name: Json, nested: TestStack["nested"] = {}) => {
      const result = generate(
        multiStackAssembly({
          S: {
            resources: {
              C: cluster,
              Other: { type: "AWS::SQS::Queue", path: "Other/Resource" },
              N: nodegroup(name),
            },
            nested,
          },
        }),
      );
      expect(result.model).not.toContain("resource 'Resource'");
    };
    leftOut({ "Fn::GetAtt": ["Other", "Outputs.Name"] });
    leftOut(
      { "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.Missing"] },
      {
        Inner: { resources: { C: cluster }, outputs: { Name: { Value: ref("C") } } },
      },
    );
  });

  it("leaves out one that a Fn::GetAtt names with its attribute name given by Ref", () => {
    const { model } = generate(
      multiStackAssembly({
        S: { resources: { C: cluster, N: nodegroup({ "Fn::GetAtt": ["C", ref("Attribute")] }) } },
      }),
    );
    expect(model).not.toContain(element);
  });

  it("follows only an attribute spelled exactly Outputs.<key> into a nested stack's output", () => {
    const drawn = (attribute: string) =>
      generate(
        multiStackAssembly({
          S: {
            resources: { N: nodegroup({ "Fn::GetAtt": [nestedStackId("Inner"), attribute] }) },
            nested: {
              Inner: { resources: { C: cluster }, outputs: { Name: { Value: ref("C") } } },
            },
          },
        }),
      ).model.includes("    innerClusterResourceResource = resource 'Resource' {");
    expect(drawn("Outputs.Name")).toBe(true);
    expect(drawn("outputs.Name")).toBe(false);
    expect(drawn("Outputs:Name")).toBe(false);
  });

  it("follows a Ref that a nested stack's Parameters or Outputs wrap in another function", () => {
    const join: Json = { "Fn::Join": ["-", [ref("C"), "q"]] };
    const flat = generate(
      multiStackAssembly({
        S: {
          resources: { C: cluster, N2: { ...nodegroup(join), path: "Inner/Nodegroup/Resource" } },
        },
      }),
    );
    const throughParameters = generate(
      multiStackAssembly({
        S: {
          resources: { C: cluster },
          nested: {
            Inner: {
              parameters: { Name: join },
              resources: { N2: { ...nodegroup(ref("Name")), path: "Nodegroup/Resource" } },
            },
          },
        },
      }),
    );
    expect(throughParameters).toEqual(flat);
    const throughOutputs = generate(
      multiStackAssembly({
        S: {
          resources: { N: nodegroup({ "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.Name"] }) },
          nested: {
            Inner: {
              resources: { C: cluster },
              outputs: { Name: { Value: { "Fn::Join": ["-", [ref("C"), "q"]] } } },
            },
          },
        },
      }),
    );
    expect(throughOutputs.model).toContain(
      "    innerClusterResourceResource = resource 'Resource' {",
    );
  });

  it("leaves an auxiliary resource that is not a custom resource auxiliary, even when named with Ref", () => {
    const { model } = generate(
      multiStackAssembly({
        S: {
          resources: {
            R: { type: "AWS::IAM::Role", path: "R/Resource" },
            Q: { type: "AWS::SQS::Queue", path: "Q/Resource", properties: { X: ref("R") } },
          },
        },
      }),
    );
    expect(model).not.toContain("cfnTypes 'AWS::IAM::Role'");
  });

  it("stops following names that loop through a nested stack's Parameters and Outputs, and the loop stops gen as a cycle", () => {
    const loop: TestStack = {
      resources: {
        C: cluster,
        N: nodegroup({ "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.O"] }),
      },
      nested: {
        Inner: {
          parameters: { P: { "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.O"] } },
          resources: {},
          outputs: { O: { Value: ref("P") }, Unknown: { Value: ref("Missing") } },
        },
      },
    };
    // Extract follows the names before the cycle is found, so reaching the error shows it stops.
    expect(() => generate(multiStackAssembly({ S: loop }))).toThrow(
      /^Parameters, Outputs or exports reference each other in a cycle\./,
    );
  });
});
