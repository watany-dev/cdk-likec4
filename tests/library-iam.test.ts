import { mkdtempSync, rmSync } from "node:fs";
import { BUILD_THE_ARN, NAME_THE_RESOURCE } from "../src/core/infer-iam.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, NestedStack, Stack } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  ManagedPolicy,
  Policy,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import { Alias } from "aws-cdk-lib/aws-kms";
import { AgentRuntimeArtifact, Runtime as AgentRuntime } from "aws-cdk-lib/aws-bedrockagentcore";
import { CfnFunction, Code, Function, Runtime, Tracing } from "aws-cdk-lib/aws-lambda";
import { Topic } from "aws-cdk-lib/aws-sns";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { main } from "../src/cli/main.js";
import { generate } from "../src/core/index.js";
import { scopeTemplates } from "../src/core/extract.js";
import type { ScopedTemplate } from "../src/core/extract.js";
import { libraryIam } from "../src/core/internal.js";
import type { Template, TreeNode } from "../src/core/assembly.js";
import { constructPath } from "../src/core/ir.js";
import type { ConstructPath, Json, JsonObject } from "../src/core/ir.js";
import { assembly, foldOnly, inferAlone, onlyStack } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const xray = () =>
  new PolicyStatement({
    actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords"],
    resources: ["*"],
  });
const statement = (action: string, resource: string) =>
  new PolicyStatement({ actions: [action], resources: [resource] });
const lambda = {
  runtime: Runtime.NODEJS_22_X,
  handler: "index.handler",
  code: Code.fromInline("exports.handler = async () => {};"),
};
const env = { account: "123456789012", region: "us-east-1" };
const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
/** A function the user writes as an L1, so no library construct names its role. */
const rawFunction = (scope: Construct, id: string, role: Role) =>
  new CfnFunction(scope, id, {
    role: role.roleArn,
    runtime: "nodejs22.x",
    handler: "index.handler",
    code: { zipFile: "exports.handler = async () => {};" },
  });

/**
 * A traced function whose role CDK creates, with statements the user adds to it, next to roles and
 * policies the user writes with the same unspecific statements, and a topic on an AWS managed key.
 */
function synthApp(): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-library-iam-"));
  dirs.push(outdir);
  const app = new App({ outdir, analyticsReporting: false });
  const stack = new Stack(app, "S", { env });
  const fn = new Function(stack, "Fn", {
    ...lambda,
    tracing: Tracing.ACTIVE,
  });
  fn.addToRolePolicy(statement("kms:Decrypt", `arn:aws:kms:us-east-1:${env.account}:key/*`));
  fn.addToRolePolicy(statement("s3:GetObject", "*"));
  fn.addToRolePolicy(statement("s3:GetObject", "arn:aws:s3:::other-bucket/*"));
  const own = new Role(stack, "Own", {
    assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    inlinePolicies: { Inline: new PolicyDocument({ statements: [xray()] }) },
  });
  own.addToPolicy(statement("ecr:GetAuthorizationToken", "*"));
  own.addToPolicy(statement("kms:Decrypt", `arn:aws:kms:us-east-1:${env.account}:key/*`));
  new Function(stack, "Uses", {
    ...lambda,
    role: own,
  });
  new Policy(stack, "Extra", {
    roles: [fn.role as Role],
    statements: [statement("sts:GetCallerIdentity", "*")],
  });
  new ManagedPolicy(stack, "Managed", {
    roles: [fn.role as Role],
    statements: [statement("s3:ListAllMyBuckets", "*")],
  });
  const scope = new Construct(stack, "Group");
  const nested = new Role(scope, "Nested", {
    assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
  });
  nested.addToPolicy(statement("logs:CreateLogDelivery", "*"));
  new Function(scope, "Inner", {
    ...lambda,
    role: nested,
  });
  new Topic(stack, "Topic", { masterKey: Alias.fromAliasName(stack, "AwsSns", "alias/aws/sns") });
  app.synth();
  return outdir;
}

describe("warnings on roles that library constructs create", () => {
  const outdir = synthApp();
  const generated = () => generate(loadAssembly(outdir));
  const iam = (id: string, rest: string) =>
    `IAM policy ${id}: ${rest}; no relation inferred. ${rest.startsWith("Resource") ? NAME_THE_RESOURCE : BUILD_THE_ARN}`;

  it('sums up Resource "*" for actions that take no resource on any role, and wildcard ARNs on roles a library creates or is passed', () => {
    const { warnings, unlisted } = generated();
    expect(unlisted).toEqual([
      iam("Extra6C4EAC05", 'Resource "*" for sts:GetCallerIdentity'),
      iam(
        "FnServiceRoleDefaultPolicyC6A839BF",
        'Resource "*" for xray:PutTraceSegments, xray:PutTelemetryRecords',
      ),
      iam(
        "FnServiceRoleDefaultPolicyC6A839BF",
        'resource "arn:aws:kms:us-east-1:************:key/*" is not in this stack',
      ),
      iam("GroupNestedDefaultPolicy0DF8E5E1", 'Resource "*" for logs:CreateLogDelivery'),
      iam("Managed658ACE2E", 'Resource "*" for s3:ListAllMyBuckets'),
      iam("Own30425842/Inline", 'Resource "*" for xray:PutTraceSegments, xray:PutTelemetryRecords'),
      iam("OwnDefaultPolicy498E40D6", 'Resource "*" for ecr:GetAuthorizationToken'),
      iam(
        "OwnDefaultPolicy498E40D6",
        'resource "arn:aws:kms:us-east-1:************:key/*" is not in this stack',
      ),
      "Reference TopicBFC7AF6E (AWS::SNS::Topic): KmsMasterKeyId is not in this stack; no relation inferred.",
    ]);
    expect(warnings).toContain(
      "IAM warnings on statements that name no specific resource are not listed (8); they are " +
        'Resource "*" for actions that take no resource, on any role, and ARNs with a wildcard in ' +
        "the resource name, on roles that library constructs create or are given. Those actions " +
        'take only Resource "*", and those ARNs come from the constructs and from any such ' +
        "statement your code adds to those roles (addToRolePolicy, addToPolicy, " +
        "rolePolicyStatements, grants). Run with --verbose to list them.",
    );
    expect(warnings).toContain(
      "References to AWS managed KMS keys (alias/aws/*) are not listed (1); those keys are in no " +
        "stack. Run with --verbose to list them.",
    );
  });

  it("lists what names a resource or takes one", () => {
    expect(generated().warnings.filter((warning) => warning.startsWith("IAM policy"))).toEqual([
      iam("FnServiceRoleDefaultPolicyC6A839BF", 'Resource "*" for s3:GetObject'),
      iam(
        "FnServiceRoleDefaultPolicyC6A839BF",
        'resource "arn:aws:s3:::other-bucket/*" is not in this stack',
      ),
    ]);
  });

  it("prints the summed-up warnings, in order among the rest, only for --verbose", async () => {
    const { warnings, unlisted } = generated();
    const run = async (args: readonly string[]) => {
      const err: string[] = [];
      const out = join(outdir, "ws", "generated");
      const code = await main(["gen", "--assembly", outdir, "--out", out, ...args], {
        stdout: () => {},
        stderr: (line) => err.push(line),
      });
      expect(code).toBe(0);
      return err.map((line) => line.replace(/^cdk-likec4: warning: /, ""));
    };
    expect(await run([])).toEqual(warnings);
    expect(await run(["--verbose"])).toEqual([...warnings, ...unlisted].sort());
  });
});

describe("warnings on user roles that a library construct names", () => {
  /**
   * An AgentCore runtime on a role the user creates, which it adds statements to, next to the
   * role's inline policy, a policy the user attaches to it, and a user role only a user's L1 names.
   */
  function synthPassed(): string {
    const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-passed-iam-"));
    dirs.push(outdir);
    const app = new App({ outdir, analyticsReporting: false });
    const stack = new Stack(app, "S", { env });
    const wildcard = () => statement("kms:Decrypt", `arn:aws:kms:us-east-1:${env.account}:key/*`);
    const agent = new Construct(stack, "Agent");
    const role = new Role(agent, "Role", {
      assumedBy: new ServicePrincipal("bedrock-agentcore.amazonaws.com"),
      inlinePolicies: { Inline: new PolicyDocument({ statements: [wildcard()] }) },
    });
    role.addToPolicy(wildcard());
    new AgentRuntime(agent, "Runtime", {
      runtimeName: "agent",
      agentRuntimeArtifact: AgentRuntimeArtifact.fromImageUri(
        `${env.account}.dkr.ecr.us-east-1.amazonaws.com/agent:latest`,
      ),
      executionRole: role,
    });
    new Policy(agent, "Extra", { roles: [role], statements: [wildcard()] });
    const loose = new Role(stack, "Loose", {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    });
    loose.addToPolicy(wildcard());
    rawFunction(stack, "Raw", loose);
    app.synth();
    return outdir;
  }

  it("sums up wildcard ARNs in the DefaultPolicy of a role that a library construct names, and lists the user's own policies", () => {
    const { warnings, unlisted } = generate(loadAssembly(synthPassed()));
    const ids = (lines: readonly string[]) =>
      lines
        .filter((line) => line.startsWith("IAM policy") && line.includes(":key/*"))
        .map((line) => line.slice("IAM policy ".length, line.indexOf(":")));
    expect(ids(warnings)).toEqual([
      "AgentExtra19DAC8BB",
      "AgentRole9D587F56/Inline",
      "LooseDefaultPolicyF443A18C",
    ]);
    expect(ids(unlisted)).toEqual(["AgentRoleDefaultPolicyA34CCA36"]);
    expect(unlisted.join("\n")).toContain("log-group:/aws/bedrock-agentcore/runtimes/*");
  });
});

describe("the same warning text from two stacks", () => {
  it("is listed once, and not counted in the summary when one stack lists it", () => {
    const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-library-iam-twice-"));
    dirs.push(outdir);
    const app = new App({ outdir, analyticsReporting: false });
    const user = new Stack(app, "A", { env });
    const worker = new Construct(user, "Worker");
    const role = new Role(worker, "ServiceRole", {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    });
    const wildcard = () => statement("kms:Decrypt", `arn:aws:kms:us-east-1:${env.account}:key/*`);
    role.addToPolicy(wildcard());
    rawFunction(worker, "Fn", role);
    new Function(new Stack(app, "B", { env }), "Worker", lambda).addToRolePolicy(wildcard());
    app.synth();
    const { warnings, unlisted } = generate(loadAssembly(outdir));
    expect(warnings).toEqual([
      `IAM policy WorkerServiceRoleDefaultPolicyAE71B5FA: resource "arn:aws:kms:us-east-1:************:key/*" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
    expect(unlisted).toEqual([]);
  });
});

describe("libraryIam", () => {
  it("names the roles a library construct creates or is passed, their DefaultPolicy, and no user policy", () => {
    const outdir = synthApp();
    const { layout, tree, templates, template } = onlyStack(loadAssembly(outdir));
    const [scope] = scopeTemplates(layout, tree, templates);
    const { roles, passed, policies } = libraryIam(scope as ScopedTemplate, template);
    expect([...roles]).toEqual([`${layout.stackPath}/Fn/ServiceRole/Resource`]);
    expect([...passed].sort()).toEqual([
      `${layout.stackPath}/Group/Nested/Resource`,
      `${layout.stackPath}/Own/Resource`,
    ]);
    expect([...policies].sort()).toEqual([
      "FnServiceRoleDefaultPolicyC6A839BF",
      "GroupNestedDefaultPolicy0DF8E5E1",
      "OwnDefaultPolicy498E40D6",
    ]);
  });
});

const node = (
  path: string,
  fqn?: string,
  children: TreeNode[] = [],
  logicalId?: string,
): TreeNode => ({
  id: path.slice(path.lastIndexOf("/") + 1),
  path: constructPath(path),
  ...(fqn === undefined ? {} : { fqn }),
  ...(logicalId === undefined ? {} : { logicalId }),
  children,
});
const ROLE = "aws-cdk-lib.aws_iam.Role";
const POLICY = "aws-cdk-lib.aws_iam.Policy";
const cfn = (path: string, logicalId: string) => node(`${path}/Resource`, "x.Cfn", [], logicalId);
const all = (tree: TreeNode): TreeNode[] => [tree, ...tree.children.flatMap(all)];
/** The tree's L1 nodes by logical id, as `scopeTemplates` reads a template without path metadata. */
const scopeOf = (root: TreeNode) => ({
  root,
  paths: new Map(
    all(root).flatMap((each) =>
      each.logicalId === undefined ? [] : [[each.logicalId, each.path] as const],
    ),
  ),
});
const EMPTY = { exports: [], outputs: [], nestedStacks: [], products: [] } as const;
/** The template of the L1 nodes of a tree, as CDK writes it without path metadata. */
const templateOf = (tree: TreeNode): Template => ({
  resources: all(tree)
    .filter((each) => each.logicalId !== undefined)
    .map((each) => ({ logicalId: each.logicalId as string, type: "X", properties: {} })),
  ...EMPTY,
});

describe("libraryIam on construct trees", () => {
  const roleWithPolicy = (scope: string, scopeFqn: string | undefined, id: string) =>
    node(scope, scopeFqn, [
      node(`${scope}/${id}`, ROLE, [
        cfn(`${scope}/${id}`, `${id}Role`),
        node(`${scope}/${id}/DefaultPolicy`, POLICY, [
          cfn(`${scope}/${id}/DefaultPolicy`, `${id}Policy`),
        ]),
      ]),
    ]);

  it("takes a role and its DefaultPolicy under a library construct, and a policy a library creates itself", () => {
    const stack = node("S", "aws-cdk-lib.Stack", [
      roleWithPolicy("S/Fn", "aws-cdk-lib.aws_lambda.Function", "Lib"),
      node("S/Svc", "some-lib.Service", [
        node("S/Svc/Own", "aws-cdk-lib.aws_iam.ManagedPolicy", [cfn("S/Svc/Own", "SvcPolicy")]),
      ]),
    ]);
    const { roles, policies } = libraryIam(scopeOf(stack), templateOf(stack));
    expect([...roles]).toEqual(["S/Fn/Lib/Resource"]);
    expect([...policies].sort()).toEqual(["LibPolicy", "SvcPolicy"]);
  });

  it("takes a user role that a library construct's resource names in a role property, and only its DefaultPolicy", () => {
    const withMore = (scope: TreeNode, ...more: TreeNode[]) => ({
      ...scope,
      children: [...scope.children, ...more],
    });
    const stack = node("S", "aws-cdk-lib.Stack", [
      withMore(
        roleWithPolicy("S/Agent", "constructs.Construct", "Passed"),
        node("S/Agent/Runtime", "some-lib.Runtime", [cfn("S/Agent/Runtime", "Runtime")]),
        node("S/Agent/Extra", POLICY, [cfn("S/Agent/Extra", "ExtraPolicy")]),
      ),
      withMore(
        roleWithPolicy("S/Raw", "constructs.Construct", "Raw"),
        node("S/Raw/Fn", "x.Cfn", [], "RawFn"),
      ),
      withMore(roleWithPolicy("S/Fn", "aws-cdk-lib.aws_lambda.Function", "Lib"), cfn("S/Fn", "Fn")),
      node("S/Lib", "some-lib.Thing", [cfn("S/Lib", "Thing")]),
    ]);
    const named: Record<string, JsonObject> = {
      Runtime: { RoleArn: arn("PassedRole") },
      RawFn: { Role: arn("RawRole") },
      Fn: { Role: arn("LibRole") },
      Thing: { ExecutionRole: { Ref: "Runtime" }, TaskRoleArn: arn("Gone") },
    };
    const template = templateOf(stack);
    const { roles, passed, policies } = libraryIam(scopeOf(stack), {
      ...template,
      resources: template.resources.map((each) => ({
        ...each,
        properties: named[each.logicalId] ?? {},
      })),
    });
    expect([...roles]).toEqual(["S/Fn/Lib/Resource"]);
    expect([...passed]).toEqual(["S/Agent/Passed/Resource"]);
    expect([...policies].sort()).toEqual(["LibPolicy", "PassedPolicy"]);
  });

  it("leaves out roles and policies in an app, stage, stack, nested stack or plain construct", () => {
    for (const fqn of [
      "constructs.Construct",
      "aws-cdk-lib.App",
      "aws-cdk-lib.Stage",
      "aws-cdk-lib.Stack",
      "aws-cdk-lib.NestedStack",
      "aws-cdk-lib.aws_servicecatalog.ProductStack",
      "aws-cdk-lib.Resource",
      undefined,
    ]) {
      const stack = node("S", "aws-cdk-lib.Stack", [
        roleWithPolicy("S/Scope", fqn, "User"),
        node("S/Scope2", fqn, [node("S/Scope2/P", POLICY, [cfn("S/Scope2/P", "UserPolicy")])]),
        node("S/Lib", "some-lib.Thing", [
          node("S/Lib/Other", "some-lib.Policyish", [cfn("S/Lib/Other", "NotAPolicy")]),
        ]),
      ]);
      const { roles, policies } = libraryIam(scopeOf(stack), templateOf(stack));
      expect([...roles, ...policies]).toEqual([]);
    }
  });

  it("reads each resource at the construct path its template's scope gives, not a nested stack's namesake", () => {
    const user = roleWithPolicy("S/Worker", "constructs.Construct", "Same");
    const nested = node("S/Nested", "aws-cdk-lib.NestedStack", [
      roleWithPolicy("S/Nested/Worker", "aws-cdk-lib.aws_lambda.Function", "Same"),
    ]);
    const stack = node("S", "aws-cdk-lib.Stack", [user, nested]);
    const parent: Template = {
      resources: [
        {
          logicalId: "SameRole",
          type: "AWS::IAM::Role",
          properties: {},
        },
      ],
      ...EMPTY,
    };
    const at = (root: TreeNode, path: string) => ({
      root,
      paths: new Map([["SameRole", constructPath(path)]]),
    });
    expect(libraryIam(at(stack, "S/Worker/Same/Resource"), parent).roles.size).toBe(0);
    expect([...libraryIam(at(nested, "S/Nested/Worker/Same/Resource"), parent).roles]).toEqual([
      "S/Nested/Worker/Same/Resource",
    ]);
    // A resource the tree does not hold names no construct.
    expect(libraryIam(at(stack, "S/Gone/Resource"), parent).roles.size).toBe(0);
  });
});

const wildcardStatement: Json = {
  Effect: "Allow",
  Action: ["kms:Decrypt"],
  Resource: "arn:aws:kms:us-east-1:123456789012:key/*",
};

describe("inferIam with library roles", () => {
  const resources: Record<string, TestResource> = {
    Fn: {
      type: "AWS::Lambda::Function",
      path: "Fn/Resource",
      properties: { Role: arn("LibRole") },
    },
    LibRole: {
      type: "AWS::IAM::Role",
      path: "Fn/ServiceRole/Resource",
      properties: {
        Policies: [{ PolicyName: "Own", PolicyDocument: { Statement: [wildcardStatement] } }],
      },
    },
    UserRole: { type: "AWS::IAM::Role", path: "UserRole/Resource" },
    Shared: {
      type: "AWS::IAM::Policy",
      path: "Fn/ServiceRole/DefaultPolicy/Resource",
      properties: {
        PolicyDocument: { Statement: [wildcardStatement] },
        Roles: [{ Ref: "LibRole" }, { Ref: "UserRole" }],
      },
    },
  };
  const folded = () => foldOnly(assembly(resources));
  const library = {
    roles: new Set(["LibRole"].map(constructPath)),
    passed: new Set<ConstructPath>(),
    policies: new Set(["Shared"]),
  };
  const line = (id: string) =>
    `IAM policy ${id}: resource "arn:aws:kms:us-east-1:123456789012:key/*" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`;

  it("sums up a library role's inline policy, but not a policy that a user role shares", () => {
    const { template, absorbedBy } = folded();
    const result = inferAlone(template, absorbedBy, { library });
    expect(result.unspecificWarnings).toEqual([line("LibRole/Own")]);
    expect(result.warnings).toEqual([line("Shared")]);
  });

  it("lists a policy on library roles alone that no library construct created", () => {
    const { template, absorbedBy } = folded();
    const own = {
      roles: new Set(["LibRole", "UserRole"].map(constructPath)),
      passed: new Set<ConstructPath>(),
      policies: new Set<string>(),
    };
    const result = inferAlone(template, absorbedBy, { library: own });
    expect(result.unspecificWarnings).toEqual([line("LibRole/Own")]);
    expect(result.warnings).toEqual([line("Shared")]);
  });

  it('sums up Resource "*" for actions that take no resource on a user role too', () => {
    const user = foldOnly(
      assembly({
        Fn: {
          type: "AWS::Lambda::Function",
          path: "Fn/Resource",
          properties: { Role: arn("UserRole") },
        },
        UserRole: { type: "AWS::IAM::Role", path: "UserRole/Resource" },
        Grant: {
          type: "AWS::IAM::Policy",
          path: "Grant/Resource",
          properties: {
            PolicyDocument: {
              Statement: [
                { Effect: "Allow", Action: ["xray:PutTraceSegments"], Resource: "*" },
                {
                  Effect: "Allow",
                  Action: ["xray:PutTraceSegments", "s3:GetObject"],
                  Resource: "*",
                },
              ],
            },
            Roles: [{ Ref: "UserRole" }],
          },
        },
      }),
    );
    const result = inferAlone(user.template, user.absorbedBy);
    const star = (actions: string) =>
      `IAM policy Grant: Resource "*" for ${actions}; no relation inferred. ${NAME_THE_RESOURCE}`;
    expect(result.unspecificWarnings).toEqual([star("xray:PutTraceSegments")]);
    expect(result.warnings).toEqual([star("xray:PutTraceSegments, s3:GetObject")]);
  });

  it("sums up a library's managed policy that only library roles attach through ManagedPolicyArns", () => {
    const attached = (roles: string[]) =>
      foldOnly(
        assembly({
          ...resources,
          ...Object.fromEntries(
            roles.map((role) => [
              role,
              {
                ...(resources[role] as TestResource),
                properties: { ManagedPolicyArns: [{ Ref: "Managed" }] },
              },
            ]),
          ),
          Managed: {
            type: "AWS::IAM::ManagedPolicy",
            path: "Fn/Managed/Resource",
            properties: { PolicyDocument: { Statement: [wildcardStatement] } },
          },
        }),
      );
    const managed = {
      roles: new Set(["LibRole"].map(constructPath)),
      passed: new Set<ConstructPath>(),
      policies: new Set(["Managed", "Shared"]),
    };
    const lib = attached(["LibRole"]);
    expect(inferAlone(lib.template, lib.absorbedBy, { library: managed })).toMatchObject({
      unspecificWarnings: [line("Managed")],
      warnings: [line("Shared")],
    });
    const shared = attached(["LibRole", "UserRole"]);
    expect(inferAlone(shared.template, shared.absorbedBy, { library: managed })).toMatchObject({
      warnings: [line("Managed"), line("Shared")],
    });
  });

  it("sums up a library's managed policy that names only library roles in Roles", () => {
    const { template, absorbedBy } = foldOnly(
      assembly({
        ...resources,
        Managed: {
          type: "AWS::IAM::ManagedPolicy",
          path: "Fn/Managed/Resource",
          properties: {
            Roles: [{ Ref: "LibRole" }],
            PolicyDocument: { Statement: [wildcardStatement] },
          },
        },
      }),
    );
    const managed = {
      roles: new Set(["LibRole"].map(constructPath)),
      passed: new Set<ConstructPath>(),
      policies: new Set(["Managed", "Shared"]),
    };
    expect(inferAlone(template, absorbedBy, { library: managed })).toMatchObject({
      unspecificWarnings: [line("LibRole/Own"), line("Managed")],
      warnings: [line("Shared")],
    });
  });

  it("lists a library role's statements that name a resource type or are not inferred", () => {
    const own = (statement: Json) =>
      foldOnly(
        assembly({
          ...resources,
          LibRole: {
            ...(resources.LibRole as TestResource),
            properties: {
              Policies: [{ PolicyName: "Own", PolicyDocument: { Statement: [statement] } }],
            },
          },
        }),
      );
    const result = (statement: Json) => {
      const { template, absorbedBy } = own(statement);
      return inferAlone(template, absorbedBy, { library });
    };
    expect(
      result({ Effect: "Allow", Action: ["xray:PutTraceSegments", "s3:GetObject"], Resource: "*" }),
    ).toMatchObject({
      unspecificWarnings: [],
      warnings: [
        `IAM policy LibRole/Own: Resource "*" for xray:PutTraceSegments, s3:GetObject; no relation inferred. ${NAME_THE_RESOURCE}`,
        line("Shared"),
      ],
    });
    expect(result({ Effect: "Allow", NotAction: "s3:DeleteObject", Resource: "*" })).toMatchObject({
      unspecificWarnings: [],
      warnings: [
        "IAM policy LibRole/Own: NotAction/NotResource statements are not inferred.",
        line("Shared"),
      ],
    });
  });

  it("lists everything without library roles", () => {
    const { template, absorbedBy } = folded();
    const result = inferAlone(template, absorbedBy);
    expect(result.unspecificWarnings).toEqual([]);
    expect(result.warnings).toEqual([line("LibRole/Own"), line("Shared")]);
  });
});

describe("a user role whose logical id a nested stack's library role shares", () => {
  /**
   * `Worker/ServiceRole` is a user role in the stack and a Function's role in its nested stack,
   * which tree.json lists after `Worker`, so a lookup by logical id over both finds its namesake.
   */
  const synth = (pathMetadata: boolean) => {
    const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-library-iam-nested-"));
    dirs.push(outdir);
    const app = new App({
      outdir,
      analyticsReporting: false,
      context: {
        "aws:cdk:enable-path-metadata": pathMetadata,
        "aws:cdk:enable-asset-metadata": true,
      },
    });
    const stack = new Stack(app, "S", { env });
    const role = new Role(new Construct(stack, "Worker"), "ServiceRole", {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    });
    role.addToPolicy(statement("kms:Decrypt", `arn:aws:kms:us-east-1:${env.account}:key/*`));
    rawFunction(stack, "Fn", role);
    new Function(new NestedStack(stack, "Zone"), "Worker", lambda).addToRolePolicy(
      statement("kms:Decrypt", `arn:aws:kms:us-east-1:${env.account}:key/nested-*`),
    );
    app.synth();
    return generate(loadAssembly(outdir));
  };

  it("stays a user role without path metadata, so its warning is listed", () => {
    const expected = synth(true);
    expect(expected.warnings).toContain(
      `IAM policy WorkerServiceRoleDefaultPolicyAE71B5FA: resource "arn:aws:kms:us-east-1:************:key/*" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    );
    expect(synth(false)).toEqual(expected);
  });
});
