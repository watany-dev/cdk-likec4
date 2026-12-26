import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { loadPlan } from "../src/cli/load.js";
import { main } from "../src/cli/main.js";
import { generateFromPlan } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";

const SAMPLE = "terraform-samples/orders";

interface TestBlock {
  readonly expressions?: { readonly [key: string]: Json };
  readonly values?: { readonly [key: string]: Json };
  readonly forEach?: Json;
  /** Instance keys, e.g. `["a"]`; none for a block that is not planned. */
  readonly instances?: readonly string[];
}

const refs = (...references: string[]): Json => ({ references });
const constant = (value: Json): Json => ({ constant_value: value });

/** A plan of one root module; keys are addresses, with `data.` for data blocks. */
function planOf(blocks: Record<string, TestBlock>): Json {
  const entries = Object.entries(blocks).map(([address, block]) => {
    const parts = address.replace(/^data\./, "").split(".");
    return { address, block, type: parts[0]!, name: parts[1]!, data: address.startsWith("data.") };
  });
  return {
    format_version: "1.2",
    configuration: {
      root_module: {
        resources: entries.map(({ address, block, type, name, data }) => ({
          address,
          type,
          name,
          mode: data ? "data" : "managed",
          expressions: block.expressions ?? {},
          ...(block.forEach === undefined ? {} : { for_each_expression: block.forEach }),
        })),
      },
    },
    planned_values: {
      root_module: {
        resources: entries
          .filter(({ data }) => !data)
          .flatMap(({ address, block }) =>
            (block.instances ?? [""]).map((key) => ({
              address: address + key,
              values: block.values ?? {},
            })),
          ),
      },
    },
  };
}

const generate = (blocks: Record<string, TestBlock>) =>
  generateFromPlan(planOf(blocks), "plan.json");

/** `from -[kind]-> to (confidence)` of each relation in the model. */
const relations = (model: string) =>
  [...model.matchAll(/^ +(\S+ -\[\w+\]-> \S+) \{\n.*\n.*\n +confidence '(\w+)'/gm)].map(
    ([, relation, confidence]) => `${relation} (${confidence})`,
  );

describe("the sample plan", () => {
  const plan = loadPlan(join(SAMPLE, "plan.json"));

  it("generates expected/model.c4 byte for byte", () => {
    const { model } = generateFromPlan(plan, "plan.json");
    expect(model).toBe(readFileSync(join(SAMPLE, "expected", "model.c4"), "utf8"));
  });

  it("warns about the two things that the plan JSON leaves out", () => {
    const { warnings } = generateFromPlan(plan, "plan.json");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("policy built with jsonencode");
    expect(warnings[1]).toContain("event_source_arn refers to local.sources");
  });
});

describe("elements", () => {
  it("draws one box for a block with several instances, and none for a block with no instance", () => {
    const { model } = generate({
      "aws_sqs_queue.jobs": { instances: ['["a.b"]', '["c"]'] },
      "aws_sns_topic.off": { instances: [] },
    });
    expect(model.match(/= queue /g)).toHaveLength(1);
    expect(model).not.toContain("aws_sns_topic");
  });

  it("draws an unknown aws type as a plain box and leaves other providers out, with warnings", () => {
    const { model, warnings } = generate({
      "aws_unheard_of.x": {},
      "random_id.y": {},
    });
    expect(model).toContain("= resource 'x'");
    expect(model).not.toContain("random_id");
    expect(warnings).toEqual([
      "Resources of providers other than aws are not drawn (1): random_id.",
      "aws_unheard_of has no kind yet; it is drawn as a plain box.",
    ]);
  });

  it("warns when the owner of a setting is not in the plan", () => {
    const { warnings } = generate({
      "aws_sns_topic_policy.p": { expressions: { arn: constant("arn:aws:sns:x") } },
    });
    expect(warnings).toEqual([
      "aws_sns_topic_policy.p: its owner is not in the plan, or cannot be followed; not drawn.",
    ]);
  });

  it("titles a generic name at the root by its type", () => {
    expect(generate({ "aws_vpc.main": {} }).model).toContain("= network 'vpc'");
  });
});

describe("relations", () => {
  const lambda = {
    "aws_iam_role.r": {},
    "aws_lambda_function.f": { expressions: { role: refs("aws_iam_role.r.arn") } },
  };

  it("lowers the confidence of a reference through each.value", () => {
    const { model } = generate({
      "aws_sns_topic.t": {},
      "aws_sqs_queue.q": {},
      "aws_sns_topic_subscription.s": {
        forEach: refs("aws_sqs_queue.q.arn", "aws_sqs_queue.q"),
        expressions: { topic_arn: refs("aws_sns_topic.t.arn"), endpoint: refs("each.value") },
      },
    });
    expect(relations(model)).toEqual(["aws_sns_topicT -[trigger]-> aws_sqs_queueQ (medium)"]);
  });

  it("matches a policy that the plan knows by the planned ARNs", () => {
    const arn = "arn:aws:s3:::b";
    const statement = (Effect: string, Action: Json, Resource: Json) => ({
      Effect,
      Action,
      Resource,
    });
    const { model, unlisted } = generate({
      ...lambda,
      "aws_s3_bucket.b": { values: { arn } },
      "aws_sqs_queue.denied": { values: { arn: "arn:aws:sqs:::denied" } },
      "aws_iam_role_policy.p": {
        expressions: { role: refs("aws_iam_role.r.id"), policy: refs("aws_s3_bucket.b.arn") },
        values: {
          policy: JSON.stringify({
            Statement: [
              statement("Allow", "s3:GetObject", `${arn}/*`),
              statement("Allow", ["s3:PutObject"], [arn, "*"]),
              statement("Deny", "sqs:*", "arn:aws:sqs:::denied"),
            ],
          }),
        },
      },
    });
    expect(relations(model)).toEqual(["aws_lambda_functionF -[readwrite]-> aws_s3_bucketB (high)"]);
    expect(unlisted).toEqual(['aws_iam_role_policy.p: Resource "*" names no element.']);
  });

  it("warns about a policy that is not JSON", () => {
    const { warnings } = generate({
      ...lambda,
      "aws_iam_role_policy.p": {
        expressions: { role: refs("aws_iam_role.r.id") },
        values: { policy: "{" },
      },
    });
    expect(warnings).toEqual([
      "aws_iam_role_policy.p: its policy is not JSON; no relation inferred.",
    ]);
  });

  it("reads policy documents: sources, Deny, *, locals and unknown actions", () => {
    const { model, warnings, unlisted } = generate({
      ...lambda,
      "aws_dynamodb_table.t": {},
      "aws_sqs_queue.q": {},
      "aws_kms_key.k": {},
      "aws_sns_topic.n": {},
      "aws_iam_role_policy.p": {
        expressions: {
          role: refs("aws_iam_role.r.id"),
          policy: refs("data.aws_iam_policy_document.d.json", "data.aws_iam_policy_document.d"),
        },
      },
      "data.aws_iam_policy_document.d": {
        expressions: {
          source_policy_documents: refs(
            "data.aws_iam_policy_document.base.json",
            "data.aws_iam_policy_document.d.json",
          ),
          statement: [
            { actions: constant(["dynamodb:PutItem"]), resources: refs("aws_dynamodb_table.t") },
            { actions: refs("var.actions"), resources: refs("aws_sqs_queue.q.arn") },
            { actions: constant(["logs:Get"]), resources: constant(["*"]) },
            { actions: constant(["s3:GetObject"]), resources: refs("local.arn") },
            {
              effect: constant("Deny"),
              actions: constant(["sns:Publish"]),
              resources: refs("aws_sns_topic.n.arn"),
            },
            {
              not_actions: constant(["sns:Publish"]),
              resources: refs("aws_sns_topic.n.arn"),
            },
            {
              actions: constant(["sns:Publish"]),
              not_resources: refs("aws_sns_topic.n.arn"),
            },
          ],
        },
      },
      "data.aws_iam_policy_document.base": {
        expressions: {
          statement: [
            { actions: constant(["dynamodb:GetItem"]), resources: refs("aws_dynamodb_table.t") },
          ],
        },
      },
    });
    expect(relations(model)).toEqual([
      "aws_lambda_functionF -[readwrite]-> aws_dynamodb_tableT (high)",
      "aws_lambda_functionF -[uses]-> aws_sqs_queueQ (medium)",
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("resources refer to local.arn");
    expect(unlisted).toHaveLength(1);
  });

  it("follows inline policies, instance profiles and policy attachments", () => {
    const policy = JSON.stringify({
      Statement: [{ Effect: "Allow", Action: "sqs:SendMessage", Resource: "arn:q" }],
    });
    const { model } = generate({
      "aws_iam_role.r": {
        expressions: { inline_policy: [{ policy: refs("aws_sqs_queue.q.arn") }] },
        values: { inline_policy: [{ policy }] },
      },
      "aws_iam_instance_profile.p": { expressions: { role: refs("aws_iam_role.r.name") } },
      "aws_instance.i": {
        expressions: { iam_instance_profile: refs("aws_iam_instance_profile.p.name") },
      },
      "aws_sqs_queue.q": { values: { arn: "arn:q" } },
      "aws_sns_topic.t": {},
      "aws_iam_policy.m": { expressions: { policy: refs("aws_sns_topic.t.arn") } },
      "aws_iam_policy_attachment.a": {
        expressions: { roles: refs("aws_iam_role.r.name"), policy_arn: refs("aws_iam_policy.m") },
      },
    });
    expect(relations(model)).toEqual([
      "aws_instanceI -[uses]-> aws_sns_topicT (medium)",
      "aws_instanceI -[write]-> aws_sqs_queueQ (high)",
    ]);
  });
});

describe("invalid plans", () => {
  it.each([
    [{ values: {} }, "is not the JSON of a Terraform plan"],
    [{ configuration: {}, planned_values: {}, format_version: "2.0" }, 'format version "2.0"'],
    [{ configuration: {}, planned_values: {} }, "format version null"],
  ])("rejects %j", (plan, message) => {
    expect(() => generateFromPlan(plan, "plan.json")).toThrow(message);
  });
});

describe("cdk-likec4 --plan", () => {
  let dir: string;
  let err: string[];
  const run = (...args: string[]) =>
    main(args, { stdout: () => undefined, stderr: (line) => err.push(line) });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cdk-likec4-tf-"));
    err = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes model.c4 that check accepts, and check names the gen command when it is stale", async () => {
    const plan = join(SAMPLE, "plan.json");
    const out = join(dir, "generated");
    expect(await run("check", "--plan", plan, "--out", out)).toBe(1);
    expect(err.at(-1)).toContain(`gen --plan ${plan}`);
    expect(await run("gen", "--plan", plan, "--out", out)).toBe(0);
    expect(await run("check", "--plan", plan, "--out", out)).toBe(0);
  });

  it("explains a plan that it cannot read", async () => {
    expect(await run("gen", "--plan", join(dir, "none.json"))).toBe(2);
    expect(err.at(-1)).toContain("ENOENT");
    writeFileSync(join(dir, "plan.bin"), "PK");
    expect(await run("gen", "--plan", join(dir, "plan.bin"))).toBe(2);
    expect(err.at(-1)).toContain("is not valid JSON");
  });

  it("rejects --plan with another source, and explain", async () => {
    expect(await run("gen", "--plan", "p", "--root", ".")).toBe(2);
    expect(await run("gen", "--plan", "p", "--assembly", "a")).toBe(2);
    expect(await run("explain", "x", "--plan", "p")).toBe(2);
  });
});
