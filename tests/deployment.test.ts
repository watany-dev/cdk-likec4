import { join } from "node:path";
import { LikeC4 } from "likec4";
import { describe, expect, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { InputError } from "../src/core/errors.js";
import { generate } from "../src/core/index.js";
import { stagedAssembly } from "./helpers.js";
import type { TestStack } from "./helpers.js";

const queue = (path = "Q/Resource", environment?: string): TestStack => ({
  resources: { Q: { type: "AWS::SQS::Queue", path } },
  ...(environment === undefined ? {} : { environment }),
});

const deploymentOf = (model: string) => /^deployment \{\n[\s\S]*?^\}\n/m.exec(model)?.[0];

async function errorsOf(source: string): Promise<string[]> {
  const likec4 = await LikeC4.fromSource(source);
  try {
    return likec4.getErrors().map((error) => `line ${error.line}: ${error.message}`);
  } finally {
    await likec4.dispose();
  }
}

/**
 * Per deployment view, the instances of its environment that LikeC4 does not draw, alarms and
 * keys left aside: the views exclude those on purpose.
 */
async function undrawnInstances(likec4: LikeC4): Promise<Record<string, string[]>> {
  try {
    expect(likec4.getErrors()).toEqual([]);
    const model = await likec4.computedModel();
    const instances = [...model.deployment.instances()].filter(
      (instance) => !["alarm", "key"].includes(instance.element.kind),
    );
    return Object.fromEntries(
      [...model.views()]
        .filter((view) => view.isDeploymentView())
        .map((view) => {
          const drawn = new Set<string>([...view.nodes()].map((node) => node.id));
          return [
            view.id,
            instances
              .map((instance): string => instance.id)
              .filter((id) => id.startsWith(`${view.id}.`) && !drawn.has(id)),
          ];
        }),
    );
  } finally {
    await likec4.dispose();
  }
}

describe("deployment model", () => {
  it("INV-43: each deployment view, as LikeC4 computes it, draws every instance of its environment but alarms and keys, related or not", async () => {
    for (const name of FIXTURE_NAMES) {
      const undrawn = await undrawnInstances(
        await LikeC4.fromWorkspace(join("fixtures", name, "expected")),
      );
      for (const instances of Object.values(undrawn)) expect(instances).toEqual([]);
    }
    const { model } = generate(
      stagedAssembly({
        "": { Tools: queue() },
        Dev: {
          Api: {
            resources: {
              ...queue().resources,
              T: { type: "AWS::DynamoDB::Table", path: "T/Resource" },
              A: { type: "AWS::CloudWatch::Alarm", path: "A/Resource" },
              K: { type: "AWS::KMS::Key", path: "K/Resource" },
            },
            environment: "aws://unknown-account/us-east-1",
          },
          Data: queue(),
        },
      }),
    );
    expect(await undrawnInstances(await LikeC4.fromSource(model))).toEqual({
      default: [],
      dev: [],
    });
  }, 120000);

  it("puts the stacks outside Stages in the environment default, beside one environment per Stage", async () => {
    const { model, warnings } = generate(
      stagedAssembly({
        "": {
          "cross-region-stack-123456789012:us-east-1": {
            ...queue("Q/Resource", "aws://123456789012/us-east-1"),
            stackName: "Tools-support-us-east-1",
          },
          Tools: queue("Q/Resource", "aws://123456789012/ap-northeast-1"),
        },
        "Tools/Prod/Eu": { Api: queue("Q/Resource", "aws://unknown-account/eu-west-1") },
        "Tools/Dev": { Api: queue() },
      }),
    );
    expect(warnings).toEqual([]);
    expect(deploymentOf(model)).toBe(
      [
        "deployment {",
        "  default = environment 'default' {",
        "    #generated",
        "",
        "    apNortheast1 = region 'ap-northeast-1' {",
        "      #generated",
        "",
        "      tools = cfnStack 'Tools' {",
        "        #generated",
        "        metadata {",
        "          cdkPath 'Tools'",
        "          stackName 'Tools'",
        "          account '************'",
        "        }",
        "        instanceOf tools.q",
        "      }",
        "    }",
        "",
        "    usEast1 = region 'us-east-1' {",
        "      #generated",
        "",
        "      crossRegionStackUsEast1 = cfnStack 'Tools-support-us-east-1' {",
        "        #generated",
        "        metadata {",
        "          cdkPath 'cross-region-stack-************:us-east-1'",
        "          stackName 'Tools-support-us-east-1'",
        "          account '************'",
        "        }",
        "        instanceOf crossRegionStackUsEast1.q",
        "      }",
        "    }",
        "  }",
        "",
        "  toolsDev = environment 'Dev' {",
        "    #generated",
        "    metadata {",
        "      cdkPath 'Tools/Dev'",
        "    }",
        "",
        "    api = cfnStack 'Api' {",
        "      #generated",
        "      metadata {",
        "        cdkPath 'Tools/Dev/Api'",
        "        stackName 'Api'",
        "      }",
        "      instanceOf api.q",
        "    }",
        "  }",
        "",
        "  toolsProdEu = environment 'Eu' {",
        "    #generated",
        "    metadata {",
        "      cdkPath 'Tools/Prod/Eu'",
        "    }",
        "",
        "    euWest1 = region 'eu-west-1' {",
        "      #generated",
        "",
        "      api = cfnStack 'Api' {",
        "        #generated",
        "        metadata {",
        "          cdkPath 'Tools/Prod/Eu/Api'",
        "          stackName 'Api'",
        "        }",
        "        instanceOf api.q",
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    expect(model).toContain(
      "  deploymentNode environment\n  deploymentNode region\n  deploymentNode cfnStack\n",
    );
    expect(model).toContain(
      [
        "",
        "  deployment view default {",
        "    title 'default'",
        "    include",
        "      default,",
        "      default.apNortheast1,",
        "      default.apNortheast1.tools,",
        "      default.apNortheast1.tools.*,",
        "      default.usEast1,",
        "      default.usEast1.crossRegionStackUsEast1,",
        "      default.usEast1.crossRegionStackUsEast1.*,",
        "      default.**",
        "  }",
        "",
        "  deployment view toolsDev {",
        "    title 'Dev'",
        "    include",
        "      toolsDev,",
        "      toolsDev.api,",
        "      toolsDev.api.*,",
        "      toolsDev.**",
        "  }",
        "",
        "  deployment view toolsProdEu {",
        "    title 'Eu'",
        "    include",
        "      toolsProdEu,",
        "      toolsProdEu.euWest1,",
        "      toolsProdEu.euWest1.api,",
        "      toolsProdEu.euWest1.api.*,",
        "      toolsProdEu.**",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    expect(await errorsOf(model)).toEqual([]);
  }, 60000);

  it("declares no region kind when no manifest names a region", () => {
    const { model } = generate(stagedAssembly({ Dev: { Api: queue() } }));
    expect(model).toContain("  deploymentNode environment\n  deploymentNode cfnStack\n");
    expect(model).not.toContain("region");
  });

  it("keeps alarms and keys out of a deployment view, as out of the module views", async () => {
    const { model } = generate(
      stagedAssembly({
        Dev: {
          Api: {
            resources: {
              A: { type: "AWS::CloudWatch::Alarm", path: "A/Resource" },
              K: { type: "AWS::KMS::Key", path: "K/Resource" },
            },
          },
        },
      }),
    );
    expect(model).toContain(
      "  deployment view dev {\n    title 'Dev'\n    include\n      dev,\n      dev.api,\n      dev.api.*,\n      dev.**\n" +
        "    exclude * where kind is alarm\n    exclude * where kind is key\n  }\n",
    );
    expect(model).toContain("      instanceOf api.a\n      instanceOf api.k\n");
    expect(await errorsOf(model)).toEqual([]);
  }, 60000);

  it("leaves out, with a warning, an element whose id instanceOf cannot reference", async () => {
    const { model, warnings } = generate(stagedAssembly({ Dev: { Api: queue("1Q/Resource") } }));
    expect(warnings).toEqual([
      "Construct Api/1Q has the LikeC4 id _1Q, which instanceOf cannot reference, so the " +
        "deployment model leaves it out. Rename the construct so that its stack-relative path " +
        "starts with a letter.",
    ]);
    expect(model).toContain("    _1Q = queue '1Q' {");
    expect(model).not.toContain("instanceOf");
    expect(await errorsOf(model)).toEqual([]);
  }, 60000);

  it("stops when two Stages, or a Stage and the stacks outside Stages, give one environment id", () => {
    const twoStages = () =>
      generate(stagedAssembly({ "My-Stage": { Api: queue() }, MyStage: { Api: queue() } }));
    expect(twoStages).toThrow(InputError);
    expect(twoStages).toThrow(
      /^Both Stage My-Stage and Stage MyStage have the LikeC4 deployment node id myStage\.\nFix: Rename the Stage/,
    );
    const outside = () =>
      generate(stagedAssembly({ "": { Tools: queue() }, Default: { Api: queue() } }));
    expect(outside).toThrow(
      /^Both Stage Default and stacks outside Stages have the LikeC4 deployment node id default\./,
    );
  });

  it("stops when a Stage's environment id names a view of the logical model", () => {
    expect(() => generate(stagedAssembly({ Alarms: { Api: queue() } }))).toThrow(
      /^Stage Alarms has the LikeC4 deployment node id alarms, which names a view of the logical model\.\nFix: Rename the Stage\./,
    );
    expect(() => generate(stagedAssembly({ Api: { Api: queue(), Data: queue() } }))).toThrow(
      /^Stage Api has the LikeC4 deployment node id api, which names a view/,
    );
    expect(() => generate(stagedAssembly({ "": { Default: queue(), Data: queue() } }))).toThrow(
      /^The stacks outside Stages have the LikeC4 deployment node id default, which names a view of the logical model\.\nFix: Rename the stack whose module id is default\./,
    );
    expect(generate(stagedAssembly({ Api: { Api: queue() } })).model).toContain(
      "  deployment view api {",
    );
  });

  it("stops on a stack environment that is not aws://<account>/<region>", () => {
    for (const environment of ["aws://x", "xaws://a/b", "aws://a/b/c"]) {
      const run = () => generate(stagedAssembly({ "": { Api: queue("Q/Resource", environment) } }));
      expect(run).toThrow(InputError);
      expect(run).toThrow(
        /^manifest\.json artifact Api environment must have the form aws:\/\/<account>\/<region>\./,
      );
    }
  });

  it("stops when a stack without a region has the id of a region node beside it", () => {
    const run = () =>
      generate(
        stagedAssembly({
          S: { UsEast1: queue(), Web: queue("Q/Resource", "aws://unknown-account/us-east-1") },
        }),
      );
    expect(run).toThrow(InputError);
    expect(run).toThrow(
      /^Stack S\/UsEast1 has the LikeC4 id usEast1, which names the node of the region us-east-1 beside it\.\nFix: Rename the stack, or give it a region\./,
    );
  });

  it("names no stack whose id starts with _ and a digit in a deployment view, which LikeC4 cannot resolve", async () => {
    const { model } = generate(stagedAssembly({ S: { "1Api": queue(), Data: queue() } }));
    expect(model).toContain("    include\n      s,\n      s.data,\n      s.data.*,\n      s.**\n");
    expect(model).toContain("      instanceOf _1Api.q\n");
    expect(await errorsOf(model)).toEqual([]);
  }, 60000);

  it("puts the stacks without a region before the region nodes, and default before the Stages", () => {
    const { model } = generate(
      stagedAssembly({
        "": { Zeta: queue("Q/Resource", "aws://unknown-account/ap-northeast-1") },
        A: { Api: queue("Q/Resource", "aws://unknown-account/ap-northeast-1"), Zed: queue() },
      }),
    );
    expect(model.match(/^ {2,6}\w+ = (?:environment|region|cfnStack) /gm)).toEqual([
      "  default = environment ",
      "    apNortheast1 = region ",
      "      zeta = cfnStack ",
      "  a = environment ",
      "    zed = cfnStack ",
      "    apNortheast1 = region ",
      "      api = cfnStack ",
    ]);
  });

  it("puts default first when its stacks come before a Stage's in construct path order", () => {
    const { model } = generate(stagedAssembly({ "": { Alpha: queue() }, Beta: { Api: queue() } }));
    expect(model.match(/^ {2}\w+ = environment /gm)).toEqual([
      "  default = environment ",
      "  beta = environment ",
    ]);
  });

  it("places elements in id order and names ids with _ and a digit inside them as any other", () => {
    const { model, warnings } = generate(
      stagedAssembly({
        S: {
          Data_1: {
            resources: {
              Z: { type: "AWS::SQS::Queue", path: "Zed/Resource" },
              A: { type: "AWS::SQS::Queue", path: "a_1/Resource" },
            },
          },
          Api: queue(),
        },
      }),
    );
    expect(warnings).toEqual([]);
    expect(model).toContain("      instanceOf data_1.a_1\n      instanceOf data_1.zed\n");
    expect(model).toContain(
      "    include\n      s,\n      s.api,\n      s.api.*,\n      s.data_1,\n      s.data_1.*,\n      s.**\n",
    );
  });
});
