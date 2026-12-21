import { describe, expect, it } from "vite-plus/test";
import { parseConfig } from "../src/core/config.js";
import type { UserConfig } from "../src/core/config.js";
import { explainAssembly, explainIndexOf, generate, InputError } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const FILE = "conf/cdk-likec4.config.ts";
const config = (value: UserConfig) => parseConfig(value, FILE);
const groupId = (id: string): Json => ({ "Fn::GetAtt": [id, "GroupId"] });
const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });

const API: Record<string, TestResource> = {
  AppSg: { type: "AWS::EC2::SecurityGroup", path: "App/Sg/Resource" },
  Service: {
    type: "AWS::ECS::Service",
    path: "App/Service/Resource",
    properties: {
      NetworkConfiguration: { AwsvpcConfiguration: { SecurityGroups: [groupId("AppSg")] } },
    },
  },
  DbSg: { type: "AWS::EC2::SecurityGroup", path: "Db/Sg/Resource" },
  Db: {
    type: "AWS::RDS::DBCluster",
    path: "Db/Cluster/Resource",
    properties: { VpcSecurityGroupIds: [groupId("DbSg")] },
  },
  DbSgFromApp: {
    type: "AWS::EC2::SecurityGroupIngress",
    path: "Db/Sg/from App",
    properties: {
      IpProtocol: "tcp",
      FromPort: 5432,
      ToPort: 5432,
      GroupId: groupId("DbSg"),
      SourceSecurityGroupId: groupId("AppSg"),
    },
  },
  Fn: { type: "AWS::Lambda::Function", path: "Handler/Resource", properties: { Role: arn("R") } },
  R: { type: "AWS::IAM::Role", path: "Handler/ServiceRole/Resource" },
  P: {
    type: "AWS::IAM::Policy",
    path: "Handler/ServiceRole/DefaultPolicy/Resource",
    properties: {
      Roles: [{ Ref: "R" }],
      PolicyDocument: {
        Statement: [{ Effect: "Allow", Action: "dynamodb:PutItem", Resource: arn("T") }],
      },
    },
  },
  T: { type: "AWS::DynamoDB::Table", path: "Orders/Resource" },
};
const input = multiStackAssembly({
  Api: { resources: API },
  Web: { resources: { B: { type: "AWS::S3::Bucket", path: "Site/Bucket/Resource" } } },
});
const plain = generate(input).model;

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof InputError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
}

function block(model: string, head: string): string[] {
  const lines = model.split("\n");
  const start = lines.indexOf(head);
  if (start < 0) throw new Error(`no line ${head}`);
  const indent = /^ */.exec(head)?.[0] as string;
  return lines.slice(start, lines.indexOf(`${indent}}`, start) + 1);
}

describe("rename", () => {
  it("changes only the ids, wherever model.c4 writes them", () => {
    const { model } = generate(
      input,
      config({ rename: { Api: "shop", "Api/Handler": "shop.fn", "Web/Site/Bucket": "site" } }),
    );
    expect(model).toBe(
      plain
        .replace("  api = module 'Api' {", "  shop = module 'Api' {")
        .replace("  view api of api {", "  view shop of shop {")
        .replace("    api = cfnStack 'Api' {", "    shop = cfnStack 'Api' {")
        .replaceAll("instanceOf api.", "instanceOf shop.")
        .replace("default.api,", "default.shop,")
        .replace("default.api.*,", "default.shop.*,")
        .replaceAll("handler", "fn")
        .replaceAll("siteBucket", "site"),
    );
    expect(model).toContain("    fn = function 'Handler' {");
    expect(model).toContain("        cdkPath 'Api/Handler'");
    expect(model).toContain("    fn -[write]-> orders {");
  });

  it("gives the same model.c4 as no config when it renames to the default ids", () => {
    expect(
      generate(input, config({ rename: { Api: "api", "Api/Handler": "api.handler" } })).model,
    ).toBe(plain);
    expect(generate(input, config({ rename: { "Api/Orders": "orders" } })).model).toBe(plain);
  });

  it("takes a construct path with its account ID raw or masked", () => {
    const masked = multiStackAssembly({
      "Support-123456789012": { resources: { B: { type: "AWS::S3::Bucket", path: "B/Resource" } } },
    });
    for (const key of ["Support-123456789012", "Support-************"])
      expect(generate(masked, config({ rename: { [key]: "support" } })).model).toContain(
        "  view index of support {",
      );
    expect(
      generate(masked, config({ rename: { "Support-************/B": "bucket1" } })).model,
    ).toContain("    bucket1 = bucket 'B' {");
  });

  it("stops on a masked key that names several constructs, and on two keys for one construct", () => {
    const twins = multiStackAssembly({
      "S-111111111111": { resources: { B: { type: "AWS::S3::Bucket", path: "B/Resource" } } },
      "S-222222222222": { resources: { B: { type: "AWS::S3::Bucket", path: "B/Resource" } } },
    });
    expect(failure(() => generate(twins, config({ rename: { "S-************": "s" } })))).toBe(
      `${FILE} renames "S-************", which names 2 constructs whose paths differ only in ` +
        "account IDs.\nFix: Write the account ID in the key instead of ************.",
    );
    expect(
      generate(twins, config({ rename: { "S-111111111111": "one", "S-222222222222": "two" } }))
        .model,
    ).toContain("  two = module 'S-************' {");
    expect(
      failure(() =>
        generate(
          twins,
          config({
            rename: { "S-111111111111/B": "x", "S-************/B": "y", "S-222222222222": "t" },
          }),
        ),
      ),
    ).toMatch(/renames "S-\*{12}\/B", which names 2 constructs/);
    expect(
      failure(() =>
        generate(
          twins,
          config({
            rename: { "S-222222222222": "t", "S-111111111111": "u", "S-************/B": "y" },
          }),
        ),
      ),
    ).toMatch(/renames "S-\*{12}\/B", which names 2 constructs/);
    const support = multiStackAssembly({
      "Support-123456789012": { resources: { B: { type: "AWS::S3::Bucket", path: "B/Resource" } } },
    });
    expect(
      failure(() =>
        generate(
          support,
          config({ rename: { "Support-************/B": "y", "Support-123456789012/B": "x" } }),
        ),
      ),
    ).toBe(
      `${FILE} renames Support-123456789012/B twice, as "Support-************/B" and as ` +
        '"Support-123456789012/B".\nFix: Keep one of the two keys.',
    );
  });

  it("stops on a dotted id for a stack, and on an element's module that is not its stack's", () => {
    expect(failure(() => generate(input, config({ rename: { Api: "a.b" } })))).toBe(
      `${FILE} renames the stack "Api" to "a.b", but a module id has no dot.\n` +
        "Fix: Give the stack a module id alone; <module>.<id> is for an element.",
    );
    expect(failure(() => generate(input, config({ rename: { "Api/Handler": "web.put" } })))).toBe(
      `${FILE} renames "Api/Handler" to "web.put", but the element is in the module api.\n` +
        "Fix: Write api.put, or the element id alone.",
    );
    expect(
      failure(() =>
        generate(input, config({ rename: { Api: "orders", "Api/Handler": "api.put" } })),
      ),
    ).toMatch(/but the element is in the module orders\.\nFix: Write orders\.put, /);
  });

  it("lists every key that names nothing, sorted, with the names near each", () => {
    expect(
      failure(() =>
        generate(
          input,
          config({
            rename: { "Api/Handlr": "x", "Nope/Zzzzzzzz": "y", Api: "orders" },
            title: { "api.handler": "T", "orders.handler": "T" },
            describe: { webb: "D" },
          }),
        ),
      ),
    ).toBe(
      [
        `${FILE} has keys that name nothing in the cloud assembly:`,
        '  rename "Api/Handlr" (did you mean: Api/Handler?)',
        '  rename "Nope/Zzzzzzzz"',
        '  title "api.handler" (did you mean: orders.handler?)',
        '  describe "webb" (did you mean: web?)',
        "Fix: Key rename by a cdkPath of model.c4 (a stack or an element), and title and " +
          "describe by a LikeC4 id after rename: <module> or <module>.<element>.",
      ].join("\n"),
    );
  });

  it("goes through the collision errors, whose fix now names rename", () => {
    expect(failure(() => generate(input, config({ rename: { "Api/Handler": "orders" } })))).toBe(
      "Constructs Api/Handler and Api/Orders both normalize to the LikeC4 id orders.\n" +
        "Fix: Rename one of the constructs, or give one another id with rename in " +
        "cdk-likec4.config.ts; ids are never numbered because numbering would change with " +
        "construct order.",
    );
    expect(failure(() => generate(input, config({ rename: { Web: "api" } })))).toBe(
      "Stacks Api and Web both normalize to the LikeC4 module id api.\n" +
        "Fix: Rename one of the stacks, or give one another module id with rename in " +
        "cdk-likec4.config.ts; ids are never numbered because numbering would change with " +
        "stack order.",
    );
    expect(failure(() => generate(input, config({ rename: { Web: "index" } })))).toBe(
      "Stack Web has the LikeC4 module id index, which names a view of several stacks.\n" +
        "Fix: Rename the stack, or give it another module id with rename in cdk-likec4.config.ts.",
    );
  });

  it("gives an id to a construct whose path has no letters or digits", () => {
    const symbols = multiStackAssembly({
      S: { resources: { B: { type: "AWS::S3::Bucket", path: "--/Resource" } } },
    });
    expect(failure(() => generate(symbols))).toMatch(/has no letters or digits/);
    expect(generate(symbols, config({ rename: { "S/--": "dashes" } })).model).toContain(
      "    dashes = bucket '--' {",
    );
    expect(explainAssembly(symbols, ["s"], config({ rename: { "S/--": "dashes" } }))).toEqual([
      "module s",
      "  cdkPath: S",
      "  elements (1):",
      "    s.dashes",
    ]);
  });
});

describe("explain after rename", () => {
  it("points the default id of every renamed element and module to its new id", () => {
    const two = multiStackAssembly({
      A: { resources: { F: { type: "AWS::SQS::Queue", path: "F/Resource" } } },
      B: { resources: { F: { type: "AWS::SQS::Queue", path: "F/Resource" } } },
    });
    const renamed = config({ rename: { "A/F": "f1", "B/F": "f2", B: "bee" } });
    expect(failure(() => explainAssembly(two, ["f"], renamed))).toBe(
      '"f" is no id in model.c4: the config renames it to a.f1, bee.f2.\n' +
        "Fix: Pass the id after rename: a.f1, bee.f2.",
    );
    expect(failure(() => explainAssembly(two, ["b.f"], renamed))).toBe(
      '"b.f" is no id in model.c4: the config renames it to bee.f2.\n' +
        "Fix: Pass the id after rename: bee.f2.",
    );
    expect(failure(() => explainAssembly(two, ["b", "a.f1"], renamed))).toBe(
      '"b" is no id in model.c4: the config renames it to bee.\n' +
        "Fix: Pass the id after rename: bee.",
    );
  });
});

describe("title and describe", () => {
  it("replace the title and the description line of the named module or element only", () => {
    const { model } = generate(
      input,
      config({
        rename: { Api: "orders" },
        title: { "orders.handler": "注文ハンドラ", web: "Web site" },
        describe: {
          orders: "注文 API",
          "orders.dbCluster": "注文 DB",
          "web.siteBucket": "静的サイト",
        },
      }),
    );
    expect(block(model, "  orders = module 'Api' {").slice(0, 3)).toEqual([
      "  orders = module 'Api' {",
      "    #generated",
      "    description '注文 API'",
    ]);
    expect(block(model, "    handler = function '注文ハンドラ' {")).toEqual(
      block(plain, "    handler = function 'Handler' {").with(
        0,
        "    handler = function '注文ハンドラ' {",
      ),
    );
    expect(block(model, "    dbCluster = database 'Cluster' {")).toEqual(
      block(plain, "    dbCluster = database 'Cluster' {").with(2, "      description '注文 DB'"),
    );
    expect(block(model, "    siteBucket = bucket 'Bucket' {")).toEqual(
      block(plain, "    siteBucket = bucket 'Bucket' {").with(2, "      description '静的サイト'"),
    );
    expect(model).toContain("  web = module 'Web site' {\n    #generated\n    metadata {");
    expect(block(model, "    orders = database 'Orders' {")).toEqual(
      block(plain, "    orders = database 'Orders' {"),
    );
  });

  it("adds a description line to an element whose construct has no parent", () => {
    expect(
      block(
        generate(input, config({ describe: { "api.handler": "注文を受け付ける" } })).model,
        "    handler = function 'Handler' {",
      ).slice(0, 3),
    ).toEqual([
      "    handler = function 'Handler' {",
      "      #generated",
      "      description '注文を受け付ける'",
    ]);
  });

  it("write the text on one line, quoted, with account IDs masked", () => {
    const { model } = generate(
      input,
      config({
        title: { "api.handler": "It's\nthe\\handler 123456789012" },
        describe: { api: "a\tb" },
      }),
    );
    expect(model).toContain("    handler = function 'It\\'s the\\\\handler ************' {");
    expect(model).toContain("    description 'a b'");
    expect(model).not.toMatch(/[0-9]{12}/);
  });
});

describe("relations.minConfidence", () => {
  it("leaves the relations below it out of model.c4, and nothing else", () => {
    const high = generate(input, config({ relations: { minConfidence: "high" } })).model;
    expect(plain).toContain("    appService -[connect]-> dbCluster {");
    expect(high).not.toContain("-[connect]->");
    expect(high).not.toContain("  relationship connect {");
    expect(high).toContain("    handler -[write]-> orders {");
    for (const head of [
      "    appService = service 'Service' {",
      "    dbCluster = database 'Cluster' {",
    ])
      expect(block(high, head)).toEqual(block(plain, head));
    expect(generate(input, config({ relations: { minConfidence: "low" } })).model).toBe(plain);
    expect(generate(input, config({ relations: { minConfidence: "medium" } })).model).toBe(plain);
  });

  it("keeps the warnings as they are", () => {
    const shared = multiStackAssembly({
      S: { resources: { ...API, Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } },
    });
    expect(generate(shared, config({ relations: { minConfidence: "high" } })).warnings).toEqual(
      generate(shared).warnings,
    );
  });
});

describe("explain with a config", () => {
  const configured = config({
    rename: { Api: "shop", "Api/Handler": "put" },
    title: { "shop.put": "注文ハンドラ" },
    describe: { "shop.put": "注文を受け付ける", shop: "注文 API" },
    relations: { minConfidence: "high" },
  });

  it("finds the renamed ids and not the default ones", () => {
    expect(explainAssembly(input, ["shop.put"], configured).slice(0, 4)).toEqual([
      "element shop.put",
      "  cdkPath: Api/Handler",
      "  title: 注文ハンドラ",
      "  description: 注文を受け付ける",
    ]);
    expect(explainAssembly(input, ["Api/Handler"], configured)[0]).toBe("element shop.put");
    expect(explainAssembly(input, ["shop"], configured).slice(0, 4)).toEqual([
      "module shop",
      "  cdkPath: Api",
      "  description: 注文 API",
      "  elements (4):",
    ]);
    expect(failure(() => explainAssembly(input, ["api.handler"], configured))).toBe(
      '"api.handler" is no id in model.c4: the config renames it to shop.put.\n' +
        "Fix: Pass the id after rename: shop.put.",
    );
    expect(failure(() => explainAssembly(input, ["api"], configured))).toBe(
      '"api" is no id in model.c4: the config renames it to shop.\n' +
        "Fix: Pass the id after rename: shop.",
    );
  });

  it("prints no title or description line without a config", () => {
    expect(explainAssembly(input, ["api.handler"]).slice(0, 3)).toEqual([
      "element api.handler",
      "  cdkPath: Api/Handler",
      "  kind: function, from AWS::Lambda::Function",
    ]);
    expect(explainAssembly(input, ["api"]).slice(0, 3)).toEqual([
      "module api",
      "  cdkPath: Api",
      "  elements (4):",
    ]);
  });

  it("explains a relation below minConfidence and says why it is not drawn", () => {
    const drawn = explainAssembly(input, ["api.appService", "api.dbCluster"]);
    expect(explainAssembly(input, ["shop.appService", "shop.dbCluster"], configured)).toEqual([
      ...drawn.map((line) => line.replaceAll("api.", "shop.")),
      "  not drawn: confidence medium is below relations.minConfidence high",
    ]);
    expect(drawn.some((line) => line.includes("not drawn"))).toBe(false);
    const element = explainAssembly(input, ["shop.appService"], configured);
    expect(element.slice(element.indexOf("  relations (0):"))).toEqual(["  relations (0):"]);
    expect(explainAssembly(input, ["api.appService"])).toContain(
      "    -[connect]-> api.dbCluster (security-group, medium)",
    );
    expect(
      failure(() => explainAssembly(input, ["shop.dbCluster", "shop.appService"], configured)),
    ).toMatch(
      /^No relation from shop\.dbCluster to shop\.appService in model\.c4\. Did you mean: shop\.appService shop\.dbCluster\?/,
    );
  });

  it("indexes the drawn relations and the ones left out apart", () => {
    const index = explainIndexOf(input, configured);
    expect(index.relations.map(({ kind }) => kind)).toEqual(["write"]);
    expect(index.undrawn.map(({ kind, confidence }) => [kind, confidence])).toEqual([
      ["connect", "medium"],
    ]);
    expect(index.minConfidence).toBe("high");
    expect(explainIndexOf(input).undrawn).toEqual([]);
  });
});
