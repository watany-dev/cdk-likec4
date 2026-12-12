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

describe("custom resources in use", () => {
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
    ])
      expect(named(by)).not.toContain(element);
    expect(named({ N: nodegroup([{ "Fn::Join": ["", [ref("C")]] }]) })).toContain(element);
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
    // Inner reads the cluster from a parameter; the parent reads it back from Deeper, through Inner.
    const input: TestStack = {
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
    expect(generate(multiStackAssembly({ S: input }))).toEqual(flat);
  });

  it("stops following names that loop through a nested stack's Parameters and Outputs", () => {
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
    expect(generate(multiStackAssembly({ S: loop })).model).not.toContain(element);
  });
});
