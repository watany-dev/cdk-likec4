import { readFileSync } from "node:fs";
import { BUILD_THE_ARN } from "../src/core/infer-iam.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { LikeC4 } from "likec4";
import { describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { loadAssembly } from "../src/cli/load.js";
import { RESERVED_IDS, toId } from "../src/core/naming.js";
import { InputError } from "../src/core/errors.js";
import { inferEventPatterns, inferEvents } from "../src/core/infer-events.js";
import { inferIntegrations } from "../src/core/infer-integrations.js";
import { inferNetwork } from "../src/core/infer-network.js";
import { referencedIds } from "../src/core/cfn-values.js";
import { kindFor, POLLERS } from "../src/core/infer-iam.js";
import { inferRefs } from "../src/core/infer-refs.js";
import { explainIndexOf, maskAccountIds } from "../src/core/index.js";
import { generate } from "./output-contract.js";
import type { GenerateInput } from "../src/core/index.js";
import { constructPath, isJsonObject } from "../src/core/ir.js";
import {
  attachRuleOf,
  CDK_PROVIDER_FQN,
  iconOf,
  isAuxiliary,
  matches,
  PART_RULES,
} from "../src/core/registry.js";
import type { AttachRule } from "../src/core/registry.js";
import type { Json } from "../src/core/ir.js";
import { foldPlaced, foldViolations } from "./fold-contract.js";
import type { PlacedResource, Violation } from "./fold-contract.js";
import {
  assembly,
  attachOnly,
  foldOnly,
  multiStackAssembly,
  stagedAssembly,
  emitText,
  logicalPart,
  withoutInternals,
  inferAlone,
} from "./helpers.js";
import { relations } from "./relations.js";
import type { TestResource, TestStack } from "./helpers.js";
import { ref, TIER_NAMES, vpcResources } from "./vpcs.js";

const BUCKET_DEPLOYMENT_HANDLER = "Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C";

function shuffleKeys(value: Json, seed: number): Json {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
  const visit = (inner: Json): Json => {
    if (Array.isArray(inner)) return inner.map(visit);
    if (!isJsonObject(inner)) return inner;
    const entries = Object.entries(inner);
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [entries[i], entries[j]] = [entries[j] as [string, Json], entries[i] as [string, Json]];
    }
    return Object.fromEntries(entries.map(([key, child]) => [key, visit(child)]));
  };
  return visit(value);
}

describe("generator invariants", () => {
  it("INV-6: same bytes across runs and under shuffled JSON key and resource order", async () => {
    const assemblies = inject("assemblies");
    const inputs = FIXTURE_NAMES.map((name) => ({
      name,
      input: loadAssembly(join(assemblies, name)),
      golden: readFileSync(join("fixtures", name, "expected", "model.c4"), "utf8"),
    }));
    for (const { input, golden } of inputs) {
      const first = generate(input).model;
      expect(generate(input).model).toBe(first);
      expect(first).toBe(golden);
      expect(first).not.toMatch(/\r|\d{12}/);
      expect(first).not.toContain(assemblies);
      expect(first).not.toContain(tmpdir());
      expect(first).not.toContain(process.cwd());
    }
    await fc.assert(
      fc.property(fc.constantFrom(...inputs), fc.integer(), ({ input, golden }, seed) => {
        const shuffled: GenerateInput = {
          files: shuffleKeys(input.files, seed) as GenerateInput["files"],
        };
        expect(generate(shuffled).model).toBe(golden);
      }),
    );
  });

  it("INV-6: an account ID in a construct id is masked everywhere, also where CDK appends the logical id hash", async () => {
    const assemblies = inject("assemblies");
    const texts = new Map(
      FIXTURE_NAMES.map((name) => [
        name,
        JSON.stringify(loadAssembly(join(assemblies, name)).files),
      ]),
    );
    const idsOf = (text: string) =>
      [
        ...new Set(
          [...text.matchAll(/"path":"([^"]+)"/g)]
            .flatMap((match) => (match[1] as string).split("/"))
            .filter((id) => /^[A-Za-z][A-Za-z0-9]*$/.test(id)),
        ),
      ].sort();
    const input = fc
      .constantFrom(...FIXTURE_NAMES)
      .chain((name) =>
        fc.tuple(fc.constant(name), fc.constantFrom(...idsOf(texts.get(name) as string))),
      );
    const account = fc.stringMatching(/^[1-9][0-9]{11}$/);
    await fc.assert(
      fc.property(input, account, ([name, id], digits) => {
        const text = texts.get(name) as string;
        // CDK keeps the construct id in every logical id below it, followed by an 8-digit hex hash.
        const files = JSON.parse(
          text.replace(new RegExp(`(?<![A-Za-z0-9])${id}`, "g"), `${id}${digits}`),
        ) as GenerateInput["files"];
        let shown: string;
        try {
          const { model, warnings } = generate({ files });
          shown = [model, ...warnings].join("\n");
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
          shown = error.message;
        }
        expect(shown).not.toContain(digits);
      }),
    );
  });

  it("INV-6: maskAccountIds hides every run of 12 digits and changes nothing but digits", async () => {
    const unit = fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom("0", "1", "9") },
      { weight: 1, arbitrary: fc.constantFrom("a", "Z", "-", " ", "*", "/") },
    );
    const text = fc.string({ unit, maxLength: 40, size: "max" });
    await fc.assert(
      fc.property(text, (raw) => {
        const shown = maskAccountIds(raw);
        expect(shown).not.toMatch(/[0-9]{12}/);
        expect(shown).toHaveLength(raw.length);
        for (let i = 0; i < raw.length; i++) {
          const char = raw[i] as string;
          if (/[0-9]/.test(char)) expect([char, "*"]).toContain(shown[i]);
          else expect(shown[i]).toBe(char);
        }
        expect(maskAccountIds(shown)).toBe(shown);
      }),
    );
  });

  it("INV-6: an account ID next to other digits, or split by separators or construct ids, never reaches the output as 12 digits", async () => {
    const id = fc
      .tuple(
        fc.constantFrom("Acct", "S3", "Ec2", "Svc0"),
        fc.stringMatching(/^[1-9][0-9]{11}$/),
        fc.integer({ min: 0, max: 11 }),
        fc.constantFrom("", "-", "_", ".", " "),
        fc.constantFrom("", "1", "9Role"),
      )
      .map(([head, digits, at, sep, tail]) => ({
        name: `${head}${digits.slice(0, at)}${sep}${digits.slice(at)}${tail}`,
        // Separators keep the digits from being masked in the path, so the id drops them instead.
        // Next to other digits, which 12 digits go is a choice, so compare only between letters.
        // An id keeps `_`, so the digits around it never join.
        without:
          sep === "" || sep === "_" || /[0-9]$/.test(head) || /^[0-9]/.test(tail)
            ? undefined
            : `${head}${sep}${tail}`,
      }));
    const ids = (model: string) =>
      [...model.matchAll(/^ *(\w+) = (?:module|queue) /gm)].map(([, i]) => i);
    await fc.assert(
      fc.property(id, fc.boolean(), fc.boolean(), ({ name, without }, asStack, nestUnder) => {
        const run = (each: string) => {
          const path = nestUnder ? `Group/${each}/Resource` : `${each}/Resource`;
          const queue = { Q: { type: "AWS::SQS::Queue", path: asStack ? "Q/Resource" : path } };
          return generate(multiStackAssembly({ [asStack ? each : "S"]: { resources: queue } }));
        };
        const { model, warnings } = run(name);
        expect([model, ...warnings].join("\n")).not.toMatch(/[0-9]{12}/);
        if (without !== undefined) expect(ids(model)).toEqual(ids(run(without).model));
      }),
    );
  });

  const segment = fc.constantFrom("A", "B", "Resource", "Default", "Svc");
  const type = fc.constantFrom(
    "AWS::Lambda::Function",
    "AWS::S3::Bucket",
    "AWS::SQS::Queue",
    "AWS::EC2::Subnet",
    "AWS::EC2::SecurityGroup",
    "AWS::IAM::Role",
    "AWS::IAM::Policy",
    "AWS::Logs::LogGroup",
    "AWS::Lambda::Permission",
    "AWS::LakeFormation::PrincipalPermissions",
    "AWS::CDK::Metadata",
    "Custom::Thing",
  );
  const resourcesArb = fc.uniqueArray(
    fc.record({
      path: fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/")),
      type,
    }),
    { selector: (resource) => resource.path, maxLength: 12 },
  );

  const providersArb = fc.uniqueArray(
    fc.array(segment, { minLength: 1, maxLength: 3 }).map((s) => s.join("/")),
    { maxLength: 3 },
  );

  const violations = (
    list: readonly PlacedResource[],
    inv: Violation["inv"],
    providers: readonly string[] = [],
  ) =>
    foldViolations(list, foldPlaced(list, undefined, providers), providers).filter(
      (violation) => violation.inv === inv,
    );

  it("INV-7: every non-auxiliary resource is absorbed into exactly one element", async () => {
    await fc.assert(
      fc.property(resourcesArb, providersArb, (list, providers) => {
        expect(violations(list, "INV-7", providers)).toEqual([]);
      }),
    );
  });

  it("INV-10: rule-1 constructs are never split, and every element is a rule-1 construct, a Provider or a non-auxiliary resource", async () => {
    await fc.assert(
      fc.property(resourcesArb, providersArb, (list, providers) => {
        expect(violations(list, "INV-10", providers)).toEqual([]);
      }),
    );
  });

  it("INV-26: a custom_resources.Provider with a non-auxiliary resource below it is never split", async () => {
    await fc.assert(
      fc.property(resourcesArb, providersArb, (list, providers) => {
        expect(violations(list, "INV-26", providers)).toEqual([]);
      }),
    );
  });

  it("INV-54: the Assets of CDK Pipelines with a non-auxiliary resource below it are never split", async () => {
    const below = fc.constantFrom("A", "Assets", "Resource", "Default");
    const pathArb = (max: number) =>
      fc.array(below, { minLength: 1, maxLength: max }).map((s) => s.join("/"));
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({ path: pathArb(4), type }), {
          selector: (resource) => resource.path,
          maxLength: 12,
        }),
        fc.uniqueArray(pathArb(2), { maxLength: 2 }),
        (list, pipelines) => {
          const folded = foldPlaced(list, undefined, [], pipelines);
          expect(foldViolations(list, folded, [], pipelines)).toEqual([]);
        },
      ),
    );
  });

  it("INV-17: an element's icon comes from the resource that decides its kind, and model.c4 writes exactly that icon", async () => {
    await fc.assert(
      fc.property(resourcesArb, providersArb, (list, providers) => {
        const folded = foldPlaced(list, undefined, providers);
        const text = emitText([folded], []);
        for (const element of folded.elements) {
          const below = list
            .filter((r) => !isAuxiliary(r.type) && r.path.startsWith(`${element.path}/`))
            .sort((a, b) => (a.path < b.path ? -1 : 1));
          const primary =
            ["Resource", "Default"]
              .map((id) => list.find((r) => r.path === `${element.path}/${id}`))
              .find((r) => r !== undefined && !isAuxiliary(r.type)) ??
            list.find((r) => r.path === element.path) ??
            (providers.includes(element.path) ? below[0] : undefined);
          expect(primary).toBeDefined();
          expect(element.icon).toBe(iconOf((primary as PlacedResource).type));
          const block = text
            .split(`\n    ${toId(element.path)} = ${element.kind} '`)[1]
            ?.split("\n    }")[0];
          const lines =
            block?.split("\n").filter((line) => line.trimStart().startsWith("icon ")) ?? [];
          expect(lines).toEqual(element.icon === undefined ? [] : [`      icon ${element.icon}`]);
        }
      }),
    );
  });

  const word = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);
  const capital = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

  it("INV-8: ids that collide after normalization are an error, never numbered", async () => {
    await fc.assert(
      fc.property(
        fc.array(word, { minLength: 1, maxLength: 4 }),
        fc.constantFrom("/", "-", ".", " ", "/-"),
        (words, separator) => {
          const slash = words.map(capital).join("/");
          const other = words.map(capital).join(separator);
          const elements = (paths: string[]) => ({
            stackPath: constructPath("Stack"),
            elements: paths.map((path) => ({
              path: constructPath(path),
              primaryType: "T",
              kind: "resource" as const,
              icon: undefined,
              cfnTypes: ["AWS::SQS::Queue"],
            })),
            absorbedBy: new Map(),
          });
          const id = toId(slash);
          expect(id).toMatch(/^[A-Za-z0-9_]+$/);
          expect(id).not.toMatch(/^[0-9]/);
          expect(RESERVED_IDS.has(id)).toBe(false);
          expect(toId(other)).toBe(id);
          if (other === slash)
            expect(emitText([elements([slash])], [])).toContain(` ${id} = resource `);
          else expect(() => emitText([elements([slash, other])], [])).toThrow(InputError);
          expect(() => emitText([elements([slash, `${slash}/Extra`])], [])).not.toThrow();
        },
      ),
    );
    expect(() =>
      generate(
        assembly({
          A: { type: "AWS::SQS::Queue", path: "My-Queue/Resource" },
          B: { type: "AWS::SQS::Queue", path: "MyQueue/Resource" },
        }),
      ),
    ).toThrow(/both normalize to the LikeC4 id myQueue/);
  });

  const targetTypes = [
    "AWS::DynamoDB::Table",
    "AWS::S3::Bucket",
    "AWS::SQS::Queue",
    "AWS::SNS::Topic",
  ];
  const actions = fc.subarray(
    [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "s3:GetObject*",
      "sqs:SendMessage",
      "sns:Publish",
      "kms:Decrypt",
      "*",
    ],
    { minLength: 1 },
  );
  const grantArb = fc.record({
    principal: fc.nat(2),
    target: fc.nat(4),
    actions,
    form: fc.constantFrom("getatt", "ref", "join", "sub", "star"),
  });

  it("INV-9: every edge has evidence and confidence and points principal → target", async () => {
    await fc.assert(
      fc.property(fc.array(grantArb, { maxLength: 8 }), (grants) => {
        const resources: Record<string, TestResource> = {};
        targetTypes.forEach((t, i) => (resources[`T${i}`] = { type: t, path: `T${i}/Resource` }));
        const fnRole = (i: number): Json => ({ "Fn::GetAtt": [`F${i}Role`, "Arn"] });
        for (let i = 0; i < 3; i++) {
          resources[`F${i}`] = {
            type: "AWS::Lambda::Function",
            path: `F${i}/Resource`,
            properties: { Role: fnRole(i) },
          };
          resources[`F${i}Role`] = { type: "AWS::IAM::Role", path: `F${i}/Role/Resource` };
        }
        resources.T4 = {
          type: "AWS::Lambda::Function",
          path: "T4/Resource",
          properties: { Role: fnRole(9) },
        };
        const ref = (form: string, id: string): Json =>
          form === "getatt"
            ? { "Fn::GetAtt": [id, "Arn"] }
            : form === "ref"
              ? { Ref: id }
              : form === "join"
                ? { "Fn::Join": ["", [{ "Fn::GetAtt": [id, "Arn"] }, "/*"]] }
                : form === "sub"
                  ? { "Fn::Sub": `\${${id}.Arn}/*` }
                  : "*";
        grants.forEach((grant, g) => {
          resources[`P${g}`] = {
            type: "AWS::IAM::Policy",
            path: `F${grant.principal}/Role/P${g}/Resource`,
            properties: {
              Roles: [{ Ref: `F${grant.principal}Role` }],
              PolicyDocument: {
                Statement: [
                  {
                    Effect: "Allow",
                    Action: grant.actions,
                    Resource: ref(grant.form, `T${grant.target}`),
                  },
                ],
              },
            },
          };
        });
        const { template, folded, absorbedBy } = foldOnly(assembly(resources));
        const { edges } = inferAlone(template, absorbedBy);
        const expected = new Map<string, Set<string>>();
        grants.forEach((grant, g) => {
          if (grant.form === "star") return;
          const key = `F${grant.principal}->T${grant.target}`;
          expected.set(key, new Set([...(expected.get(key) ?? []), `P${g}`]));
        });
        expect(new Set(edges.map((e) => `${e.from}->${e.to}`))).toEqual(new Set(expected.keys()));
        for (const edge of edges) {
          expect(edge.confidence).toBe("high");
          expect(edge.via).toBe("iam");
          expect(edge.from).not.toBe(edge.to);
          const policies = expected.get(`${edge.from}->${edge.to}`) as Set<string>;
          expect(edge.evidence.map((e) => e.split(":")[0])).toEqual([...policies].sort());
          for (const evidence of edge.evidence) expect(evidence).toMatch(/^P\d+: \S/);
        }
        const qualified = edges.map((edge) => ({
          ...edge,
          from: constructPath(`S/${edge.from}`),
          to: constructPath(`S/${edge.to}`),
        }));
        const text = emitText([folded], qualified);
        const blocks = text.split(/\n(?=    \S+ -\[)/).slice(1);
        expect(blocks).toHaveLength(edges.length);
        for (const block of blocks) {
          expect(block).toContain(
            "        via 'iam'\n        confidence 'high'\n        evidence '",
          );
        }
      }),
    );
  });

  const ELEMENTS = ["Fn0", "Fn1", "Q", "T"] as const;
  const elementTypes: Record<(typeof ELEMENTS)[number], string> = {
    Fn0: "AWS::Lambda::Function",
    Fn1: "AWS::Lambda::Function",
    Q: "AWS::SQS::Queue",
    T: "AWS::SNS::Topic",
  };
  const endArb = fc.option(fc.constantFrom(...ELEMENTS), { nil: undefined });
  const sourceArb = fc.record({
    type: fc.constantFrom("esm", "subscription", "s3-custom", "s3-inline", "rule"),
    from: endArb,
    to: endArb,
  });

  it("INV-13: event sources point emitter → receiver with trigger, high confidence and evidence", async () => {
    await fc.assert(
      fc.property(fc.array(sourceArb, { maxLength: 6 }), (sources) => {
        const resources: Record<string, TestResource> = {};
        for (const id of ELEMENTS)
          resources[id] = { type: elementTypes[id], path: `${id}/Resource` };
        const arn = (end: string | undefined): Json =>
          end === undefined
            ? "arn:aws:sqs:us-east-1:123456789012:outside"
            : { "Fn::GetAtt": [end, "Arn"] };
        const expected = new Map<string, string[]>();
        let outside = 0;
        sources.forEach((source, g) => {
          const id = `Src${g}`;
          const selfEmits = source.type === "s3-inline" || source.type === "rule";
          const from = selfEmits ? id : source.from;
          const path =
            selfEmits || source.to === undefined ? `${id}/Resource` : `${source.to}/${id}/Resource`;
          const properties: Record<string, Json> = {
            esm: { EventSourceArn: arn(source.from), FunctionName: arn(source.to) },
            subscription: { TopicArn: arn(source.from), Endpoint: arn(source.to) },
            "s3-custom": {
              BucketName: arn(source.from),
              NotificationConfiguration: { QueueConfigurations: [{ QueueArn: arn(source.to) }] },
            },
            "s3-inline": {
              NotificationConfiguration: {
                LambdaFunctionConfigurations: [{ Function: arn(source.to) }],
              },
            },
            rule: { Targets: [{ Arn: arn(source.to), Id: "T0" }] },
          }[source.type] as Record<string, Json>;
          const type = {
            esm: "AWS::Lambda::EventSourceMapping",
            subscription: "AWS::SNS::Subscription",
            "s3-custom": "Custom::S3BucketNotifications",
            "s3-inline": "AWS::S3::Bucket",
            rule: "AWS::Events::Rule",
          }[source.type];
          resources[id] = { type, path, properties };
          if (from === undefined || source.to === undefined) {
            outside++;
            return;
          }
          if (from === source.to) return;
          const key = `${from}->${source.to}`;
          expected.set(key, [...(expected.get(key) ?? []), `${id}: ${type}`].sort());
        });
        const { template, absorbedBy } = foldOnly(assembly(resources));
        const { edges, warnings } = inferEvents(template, absorbedBy);
        expect(new Map(edges.map((e) => [`${e.from}->${e.to}`, [...e.evidence]]))).toEqual(
          expected,
        );
        expect(edges).toHaveLength(expected.size);
        for (const edge of edges) {
          expect(edge).toMatchObject({ kind: "trigger", via: "event-source", confidence: "high" });
        }
        expect(warnings).toHaveLength(outside);
        for (const warning of warnings) expect(warning).not.toMatch(/arn:|\d{12}/);
      }),
    );
  });

  const EMITTER_TYPES: Readonly<Record<string, string>> = {
    "aws.guardduty": "AWS::GuardDuty::Detector",
    "aws.securityhub": "AWS::SecurityHub::Hub",
  };
  const CLOUDTRAIL_API_CALL = "AWS API Call via CloudTrail";
  const emitterArb = fc.record({
    source: fc.constantFrom(...Object.keys(EMITTER_TYPES)),
    slot: fc.nat(2),
  });
  const patternRuleArb = fc.record({
    sources: fc.subarray<Json>([...Object.keys(EMITTER_TYPES), "aws.health", { prefix: "aws." }]),
    oneString: fc.boolean(),
    bus: fc.oneof(
      fc.constantFrom(undefined, "default", "audit"),
      fc.record({
        region: fc.constantFrom("${AWS::Region}", "us-east-1", "eu-west-1"),
        account: fc.constantFrom("${AWS::AccountId}", "123456789012", "999999999999"),
      }),
    ),
    detailTypes: fc.subarray(["GuardDuty Finding", CLOUDTRAIL_API_CALL]),
    slot: fc.option(fc.nat(2), { nil: undefined }),
  });

  const busName = (bus: string | { region: string; account: string }): Json =>
    typeof bus === "string"
      ? bus
      : {
          "Fn::Sub": `arn:\${AWS::Partition}:events:${bus.region}:${bus.account}:event-bus/default`,
        };
  const placeArb = fc.record({
    region: fc.constantFrom(undefined, "us-east-1"),
    account: fc.constantFrom(undefined, "123456789012"),
  });

  it("INV-55: a rule on the default bus of the stack's own account and region whose EventPattern.source names GuardDuty or Security Hub starts at the stack's one element of that service's type, with trigger, medium confidence, evidence and no warning", async () => {
    await fc.assert(
      fc.property(
        fc.array(emitterArb, { maxLength: 3 }),
        fc.array(patternRuleArb, { minLength: 1, maxLength: 3 }),
        placeArb,
        (emitters, rules, place) => {
          const resources: Record<string, TestResource> = {};
          const primaryTaken = new Set<number>();
          emitters.forEach(({ source, slot }, i) => {
            resources[`Em${i}`] = {
              type: EMITTER_TYPES[source] as string,
              path: primaryTaken.has(slot) ? `E${slot}/Em${i}` : `E${slot}/Resource`,
            };
            primaryTaken.add(slot);
          });
          const expected = new Map<string, string[]>();
          rules.forEach((rule, j) => {
            const id = `Rule${j}`;
            const [only] = rule.sources;
            resources[id] = {
              type: "AWS::Events::Rule",
              path: rule.slot === undefined ? `${id}/Resource` : `E${rule.slot}/${id}/Resource`,
              properties: {
                EventPattern: {
                  source:
                    rule.oneString && rule.sources.length === 1 ? (only as Json) : rule.sources,
                  ...(rule.detailTypes.length > 0 ? { "detail-type": rule.detailTypes } : {}),
                },
                ...(rule.bus === undefined ? {} : { EventBusName: busName(rule.bus) }),
              },
            };
            const to =
              rule.slot === undefined
                ? id
                : primaryTaken.has(rule.slot)
                  ? `E${rule.slot}`
                  : `E${rule.slot}/${id}`;
            if (rule.bus === "audit") return;
            if (
              typeof rule.bus === "object" &&
              !(
                ["${AWS::Region}", place.region].includes(rule.bus.region) &&
                ["${AWS::AccountId}", place.account].includes(rule.bus.account)
              )
            )
              return;
            if (
              rule.detailTypes.length > 0 &&
              rule.detailTypes.every((t) => t === CLOUDTRAIL_API_CALL)
            )
              return;
            for (const source of Object.keys(EMITTER_TYPES)) {
              if (!rule.sources.includes(source)) continue;
              const matched = emitters.flatMap((each, i) => (each.source === source ? [i] : []));
              const slots = new Set(matched.map((i) => emitters[i]?.slot));
              if (slots.size !== 1) continue;
              const from = `E${[...slots][0]}`;
              if (from === to) continue;
              const key = `${from}->${to}`;
              expected.set(
                key,
                [
                  ...new Set([
                    ...(expected.get(key) ?? []),
                    `${id}: AWS::Events::Rule`,
                    ...matched.map((i) => `Em${i}: ${EMITTER_TYPES[source]} source ${source}`),
                  ]),
                ].sort(),
              );
            }
          });
          const input = assembly(resources);
          const { template, absorbedBy } = foldOnly(input);
          const { edges, warnings } = inferEventPatterns([
            {
              file: "S.template.json",
              template,
              refs: absorbedBy,
              hidden: new Set(),
              place: { deployGroup: "S", ...place },
            },
          ]);
          expect(new Map(edges.map((e) => [`${e.from}->${e.to}`, [...e.evidence]]))).toEqual(
            expected,
          );
          expect(edges).toHaveLength(expected.size);
          for (const edge of edges)
            expect(edge).toMatchObject({
              kind: "trigger",
              via: "event-source",
              confidence: "medium",
            });
          expect(warnings).toEqual([]);
          expect(generate(input).warnings).toEqual([]);
        },
      ),
    );
  });

  it("INV-13, INV-14: no two generated relationships share a direction between the same elements", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(6), fc.nat(6)), { maxLength: 4 }),
        fc.array(grantArb, { maxLength: 4 }),
        fc.array(fc.tuple(fc.nat(6), fc.nat(6)), { maxLength: 4 }),
        (mappings, grants, integrations) => {
          const resources: Record<string, TestResource> = {};
          for (let i = 0; i < 3; i++) {
            resources[`F${i}`] = {
              type: "AWS::Lambda::Function",
              path: `F${i}/Resource`,
              properties: { Role: { "Fn::GetAtt": [`F${i}Role`, "Arn"] } },
            };
            resources[`F${i}Role`] = { type: "AWS::IAM::Role", path: `F${i}/Role/Resource` };
          }
          targetTypes.forEach((t, i) => (resources[`T${i}`] = { type: t, path: `T${i}/Resource` }));
          const ids = ["F0", "F1", "F2", "T0", "T1", "T2", "T3"];
          grants.forEach((grant, g) => {
            resources[`P${g}`] = {
              type: "AWS::IAM::Policy",
              path: `F${grant.principal}/Role/P${g}/Resource`,
              properties: {
                Roles: [{ Ref: `F${grant.principal}Role` }],
                PolicyDocument: {
                  Statement: [
                    {
                      Effect: "Allow",
                      Action: grant.actions,
                      Resource: { Ref: `T${grant.target}` },
                    },
                  ],
                },
              },
            };
          });
          mappings.forEach(([from, to], g) => {
            resources[`E${g}`] = {
              type: "AWS::Lambda::EventSourceMapping",
              path: `E${g}/Resource`,
              properties: {
                EventSourceArn: { Ref: ids[from] as string },
                FunctionName: { Ref: ids[to] as string },
              },
            };
          });
          integrations.forEach(([from, to], g) => {
            resources[`I${g}`] = {
              type: "AWS::ApiGatewayV2::Integration",
              path: `I${g}/Resource`,
              properties: {
                ApiId: { Ref: ids[from] as string },
                IntegrationUri: { Ref: ids[to] as string },
              },
            };
          });
          const { model } = generate(assembly(resources));
          const arrows = [...model.matchAll(/^ {4}(\S+) -\[(\w+)\]-> (\S+) \{$/gm)];
          const directions = arrows.map((m) => `${m[1]}->${m[3]}`);
          expect(new Set(directions).size).toBe(directions.length);
          const kinds = new Map(arrows.map((m) => [`${m[1]}->${m[3]}`, m[2]]));
          const direction = (from: number, to: number) =>
            `${toId(ids[from] as string)}->${toId(ids[to] as string)}`;
          const triggered = new Set(mappings.map(([from, to]) => direction(from, to)));
          for (const [from, to] of integrations) {
            if (from === to || triggered.has(direction(from, to))) continue;
            expect(kinds.get(direction(from, to))).toBe("route");
          }
        },
      ),
    );
  });

  const POLLED = POLLERS["AWS::Lambda::EventSourceMapping"]?.actions ?? [];
  const pollSourceTypes = {
    sqs: "AWS::SQS::Queue",
    dynamodb: "AWS::DynamoDB::Table",
    kinesis: "AWS::Kinesis::Stream",
  } as const;
  const receiverArb = fc.record({
    mapped: fc.boolean(),
    actions: fc.subarray(
      [...POLLED, "sqs:SendMessage", "dynamodb:PutItem", "dynamodb:GetItem", "kinesis:PutRecord"],
      { minLength: 1 },
    ),
  });

  it("INV-13: a receiver's grants that only its event source mapping's poller uses become evidence of the trigger, never a relation back to the source", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...(Object.keys(pollSourceTypes) as (keyof typeof pollSourceTypes)[])),
        fc.array(receiverArb, { minLength: 1, maxLength: 3 }),
        (service, receivers) => {
          const resources: Record<string, TestResource> = {
            Src: { type: pollSourceTypes[service], path: "Src/Resource" },
          };
          receivers.forEach(({ mapped, actions }, i) => {
            resources[`F${i}`] = {
              type: "AWS::Lambda::Function",
              path: `F${i}/Resource`,
              properties: { Role: { "Fn::GetAtt": [`F${i}Role`, "Arn"] } },
            };
            resources[`F${i}Role`] = { type: "AWS::IAM::Role", path: `F${i}/Role/Resource` };
            resources[`F${i}Policy`] = {
              type: "AWS::IAM::Policy",
              path: `F${i}/Role/Policy/Resource`,
              properties: {
                Roles: [{ Ref: `F${i}Role` }],
                PolicyDocument: {
                  Statement: [
                    {
                      Effect: "Allow",
                      Action: actions,
                      Resource: { "Fn::GetAtt": ["Src", "Arn"] },
                    },
                  ],
                },
              },
            };
            if (mapped)
              resources[`F${i}Esm`] = {
                type: "AWS::Lambda::EventSourceMapping",
                path: `F${i}/Esm/Resource`,
                properties: {
                  EventSourceArn: { "Fn::GetAtt": ["Src", "Arn"] },
                  FunctionName: { Ref: `F${i}` },
                },
              };
          });
          const { model } = generate(assembly(resources));
          const blocks = new Map(
            [...model.matchAll(/^ {4}(\S+) -\[(\w+)\]-> (\S+) \{\n((?: {6}.*\n)*)/gm)].map((m) => [
              `${m[1]}->${m[3]}`,
              {
                kind: m[2],
                evidence: [...(m[4] as string).matchAll(/evidence '(.*)'/g)].map((e) => e[1]),
              },
            ]),
          );
          receivers.forEach(({ mapped, actions }, i) => {
            const polled = mapped ? actions.filter((action) => POLLED.includes(action)) : [];
            const rest = actions.filter((action) => !polled.includes(action));
            const back = blocks.get(`f${i}->src`);
            if (rest.length === 0) expect(back).toBeUndefined();
            else
              expect(back).toEqual({
                kind: kindFor(rest),
                evidence: [`F${i}Policy: ${[...rest].sort().join(", ")}`],
              });
            const trigger = blocks.get(`src->f${i}`);
            if (!mapped) expect(trigger).toBeUndefined();
            else
              expect(trigger).toEqual({
                kind: "trigger",
                evidence: [
                  `F${i}Esm: AWS::Lambda::EventSourceMapping`,
                  ...(polled.length > 0 ? [`F${i}Policy: ${[...polled].sort().join(", ")}`] : []),
                ],
              });
          });
        },
      ),
    );
  });

  const integrationArb = fc.record({
    type: fc.constantFrom("rest", "http", "cdn", "listener", "service", "asg", "targets"),
    from: endArb,
    to: endArb,
  });

  it("INV-14: integrations point the routing side → its target with route, high confidence and evidence", async () => {
    await fc.assert(
      fc.property(fc.array(integrationArb, { maxLength: 6 }), (integrations) => {
        const resources: Record<string, TestResource> = {};
        for (const id of ELEMENTS)
          resources[id] = { type: elementTypes[id], path: `${id}/Resource` };
        const ref = (end: string | undefined): Json =>
          end === undefined ? "https://outside.example.com" : { "Fn::GetAtt": [end, "Arn"] };
        const expected = new Map<string, string[]>();
        let outside = 0;
        integrations.forEach((integration, g) => {
          const id = `Int${g}`;
          const selfRoutes = integration.type === "cdn" || integration.type === "targets";
          const selfTarget = integration.type === "service" || integration.type === "asg";
          const from = selfRoutes ? id : integration.from;
          const to = selfTarget ? id : integration.to;
          const path =
            selfRoutes || selfTarget || to === undefined
              ? `${id}/Resource`
              : `${to}/${id}/Resource`;
          const properties: Record<string, Json> = {
            rest: { RestApiId: ref(integration.from), Integration: { Uri: ref(integration.to) } },
            http: { ApiId: ref(integration.from), IntegrationUri: ref(integration.to) },
            cdn: { DistributionConfig: { Origins: [{ DomainName: ref(integration.to) }] } },
            listener: {
              LoadBalancerArn: ref(integration.from),
              DefaultActions: [{ TargetGroupArn: ref(integration.to) }],
            },
            service: { LoadBalancers: [{ TargetGroupArn: ref(integration.from) }] },
            asg: { TargetGroupARNs: [ref(integration.from)] },
            targets: { Targets: [{ Id: ref(integration.to) }] },
          }[integration.type] as Record<string, Json>;
          const type = {
            rest: "AWS::ApiGateway::Method",
            http: "AWS::ApiGatewayV2::Integration",
            cdn: "AWS::CloudFront::Distribution",
            listener: "AWS::ElasticLoadBalancingV2::Listener",
            service: "AWS::ECS::Service",
            asg: "AWS::AutoScaling::AutoScalingGroup",
            targets: "AWS::ElasticLoadBalancingV2::TargetGroup",
          }[integration.type];
          resources[id] = { type, path, properties };
          if (from === undefined || to === undefined) {
            outside++;
            return;
          }
          if (from === to) return;
          const key = `${from}->${to}`;
          expected.set(key, [...(expected.get(key) ?? []), `${id}: ${type}`].sort());
        });
        const { template, absorbedBy } = foldOnly(assembly(resources));
        const { edges, warnings } = inferIntegrations(template, absorbedBy);
        expect(new Map(edges.map((e) => [`${e.from}->${e.to}`, [...e.evidence]]))).toEqual(
          expected,
        );
        expect(edges).toHaveLength(expected.size);
        for (const edge of edges) {
          expect(edge).toMatchObject({ kind: "route", via: "integration", confidence: "high" });
        }
        expect(warnings).toHaveLength(outside);
        for (const warning of warnings) expect(warning).not.toMatch(/example\.com/);
      }),
    );
  });

  const STACK_NAMES = ["Api", "Data", "Edge", "API"];
  const EXPORT_NAMES = ["X0", "X1", "X2"];
  const getAtt = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
  /** Export values, with the element of the exporting stack each one names (if exactly one). */
  const EXPORT_VALUES: Record<string, readonly [value: Json, element?: string]> = {
    fn: [getAtt("Fn"), "Fn"],
    queue: [getAtt("Q"), "Q"],
    table: [{ Ref: "T" }, "T"],
    role: [getAtt("FnRole"), "Fn"],
    sub: [{ "Fn::Sub": "${Q.Arn}:${AWS::Region}" }, "Q"],
    two: [{ "Fn::Join": [",", [getAtt("Q"), { Ref: "T" }]] }],
    loose: [getAtt("Loose")],
    literal: ["arn:aws:sqs:us-east-1:123456789012:q"],
  };
  const exportArb = fc.record({
    stack: fc.nat(2),
    name: fc.constantFrom(...EXPORT_NAMES),
    value: fc.constantFrom(...Object.keys(EXPORT_VALUES)),
  });
  const importArb = fc.record({
    stack: fc.nat(2),
    name: fc.constantFrom(...EXPORT_NAMES, "Missing"),
  });

  const REF_TARGETS = ["Fn0", "Key", "Logs", "T"] as const;
  const refTargetTypes: Record<(typeof REF_TARGETS)[number], string> = {
    Fn0: "AWS::Lambda::Function",
    Key: "AWS::KMS::Key",
    Logs: "AWS::S3::Bucket",
    T: "AWS::SNS::Topic",
  };
  const namesOnlyStackResources = new Set(["canary", "dimension", "ssm"]);
  /** Referrer shapes: the type, the table's kind, the property paths that may hold the reference. */
  const REFERRERS = {
    alarm: {
      type: "AWS::CloudWatch::Alarm",
      kind: "trigger",
      paths: ["AlarmActions", "OKActions", "InsufficientDataActions"],
      wrap: (value: Json): Json => [value],
    },
    db: {
      type: "AWS::RDS::DBInstance",
      kind: "uses",
      paths: ["KmsKeyId", "PerformanceInsightsKMSKeyId", "MasterUserSecret.KmsKeyId"],
    },
    cluster: {
      type: "AWS::RDS::DBCluster",
      kind: "uses",
      paths: ["KmsKeyId", "PerformanceInsightsKmsKeyId", "MasterUserSecret.KmsKeyId"],
    },
    queue: { type: "AWS::SQS::Queue", kind: "uses", paths: ["KmsMasterKeyId"] },
    dlq: { type: "AWS::SQS::Queue", kind: "write", paths: ["RedrivePolicy.deadLetterTargetArn"] },
    bucket: {
      type: "AWS::S3::Bucket",
      kind: "write",
      paths: ["LoggingConfiguration.DestinationBucketName"],
    },
    chat: {
      type: "AWS::Chatbot::SlackChannelConfiguration",
      kind: "trigger",
      paths: ["SnsTopicArns"],
      wrap: (value: Json): Json => [value],
    },
    ssm: {
      type: "AWS::SSM::Parameter",
      kind: "uses",
      paths: ["Value"],
      extra: { Type: "String" },
    },
    described: {
      type: "AWS::SSM::Parameter",
      kind: undefined,
      paths: ["Description"],
      extra: { Type: "String", Value: "v1" },
    },
    dimension: {
      type: "AWS::CloudWatch::Alarm",
      kind: "monitor",
      paths: ["Dimensions"],
      wrap: (value: Json): Json => [{ Name: "Id", Value: value }],
      extra: { Namespace: "AWS/X", MetricName: "Y" },
    },
    trail: { type: "AWS::CloudTrail::Trail", kind: "write", paths: ["S3BucketName"] },
    service: { type: "AWS::ECS::Service", kind: "hosts", paths: ["Cluster"] },
    canary: {
      type: "AWS::Synthetics::Canary",
      kind: "uses",
      paths: ["RunConfig.EnvironmentVariables"],
      wrap: (value: Json): Json => ({ TARGETHOST: value, MODE: "probe" }),
    },
  } satisfies Record<
    string,
    {
      type: string;
      kind: string | undefined;
      paths: readonly string[];
      wrap?: (value: Json) => Json;
      extra?: Record<string, Json>;
    }
  >;
  const nest = (path: string, value: Json): Record<string, Json> => {
    const [head, ...rest] = path.split(".") as [string, ...string[]];
    return { [head]: rest.length === 0 ? value : nest(rest.join("."), value) };
  };
  const referrerArb = fc.record({
    type: fc.constantFrom(...(Object.keys(REFERRERS) as (keyof typeof REFERRERS)[])),
    target: fc.option(fc.constantFrom(...REF_TARGETS), { nil: undefined }),
    held: fc.subarray([0, 1, 2], { minLength: 1 }),
  });

  it("INV-20: listed property references point the owner of the relation → the other end with the table's kind, high confidence and evidence; canary environment variables with medium; unlisted ones make nothing; one outside the stack warns once for each property that holds it, by that property's name", async () => {
    await fc.assert(
      fc.property(fc.array(referrerArb, { maxLength: 6 }), (referrers) => {
        const resources: Record<string, TestResource> = {};
        for (const id of REF_TARGETS)
          resources[id] = { type: refTargetTypes[id], path: `${id}/Resource` };
        const expected = new Map<
          string,
          { kind: string; via: string; confidence: string; evidence: string[] }
        >();
        const expectedWarnings: string[] = [];
        referrers.forEach(({ type: shape, target, held }, g) => {
          const id = `Ref${g}`;
          const value: Json =
            target === undefined ? "arn:aws:sns:us-east-1:123456789012:outside" : { Ref: target };
          const referrer: (typeof REFERRERS)[keyof typeof REFERRERS] = REFERRERS[shape];
          const { type, kind, paths } = referrer;
          const wrap = "wrap" in referrer ? referrer.wrap : (each: Json) => each;
          const used = [...new Set(held.map((i) => paths[i % paths.length] as string))];
          const properties = Object.assign(
            { ...("extra" in referrer ? referrer.extra : {}) },
            ...used.map((path) => nest(path, wrap(value))),
          ) as Record<string, Json>;
          resources[id] = { type, path: `${id}/Resource`, properties };
          if (kind === undefined) return;
          if (target === undefined) {
            if (!namesOnlyStackResources.has(shape))
              for (const path of used)
                expectedWarnings.push(
                  `Reference ${id} (${type}): ${path} is not in this stack; no relation inferred.`,
                );
            return;
          }
          const [from, to] = shape === "chat" || shape === "service" ? [target, id] : [id, target];
          const [via, confidence] = shape === "canary" ? ["env", "medium"] : ["ref", "high"];
          expected.set(`${from}->${to}`, { kind, via, confidence, evidence: [`${id}: ${type}`] });
        });
        const { template, absorbedBy } = foldOnly(assembly(resources));
        const { edges, warnings } = inferRefs(template, absorbedBy);
        expect(
          new Map(
            edges.map((e) => [
              `${e.from}->${e.to}`,
              { kind: e.kind, via: e.via, confidence: e.confidence, evidence: [...e.evidence] },
            ]),
          ),
        ).toEqual(expected);
        expect(edges).toHaveLength(expected.size);
        expect([...warnings].sort()).toEqual(expectedWarnings.sort());
      }),
    );
  });

  // CloudWatch allows "/" in both parts, so Trail + Root/Keys and Trail/Root + Keys must differ.
  const metricArb = fc.record({
    namespace: fc.constantFrom("Trail", "Trail/Root", "Other", undefined),
    name: fc.constantFrom("Root", "Keys", "Root/Keys"),
  });
  const filterArb = fc.record({
    metrics: fc.array(metricArb, { minLength: 1, maxLength: 2 }),
    group: fc.constantFrom("G0", "G1", "G2", "/named"),
  });
  const alarmArb = fc.record({ metric: metricArb, math: fc.boolean() });

  it("INV-30: a metric filter starts at the one trail that writes its log group and publishes to every alarm on a literal metric it puts; nothing else, and no warnings", async () => {
    await fc.assert(
      fc.property(
        fc.array(filterArb, { maxLength: 4 }),
        fc.array(alarmArb, { maxLength: 4 }),
        // A trail in the nested stack Audit gets the parent's log group through its Parameters.
        fc.array(fc.record({ group: fc.constantFrom("G0", "G1", "G2"), nested: fc.boolean() }), {
          maxLength: 3,
        }),
        (filters, alarms, trails) => {
          const namespaceOf = (namespace: string | undefined): Json =>
            namespace ?? { "Fn::Join": ["", ["Tr", "ail"]] };
          const resources: Record<string, TestResource> = {};
          const audit: Record<string, TestResource> = {};
          for (const group of ["G0", "G1", "G2"])
            resources[group] = { type: "AWS::Logs::LogGroup", path: `${group}/Resource` };
          const writers = new Map<string, string[]>();
          trails.forEach(({ group, nested }, t) => {
            const [into, logs, element]: [Record<string, TestResource>, Json, string] = nested
              ? [audit, { Ref: `${group}Arn` }, `Audit/Trail${t}`]
              : [resources, { "Fn::GetAtt": [group, "Arn"] }, `Trail${t}`];
            into[`Trail${t}`] = {
              type: "AWS::CloudTrail::Trail",
              path: `Trail${t}/Resource`,
              properties: { CloudWatchLogsLogGroupArn: logs },
            };
            writers.set(group, [...(writers.get(group) ?? []), element]);
          });
          const expected = new Map<
            string,
            Omit<ReturnType<typeof relations>[number], "from" | "to">
          >();
          filters.forEach(({ metrics, group }, f) => {
            const id = `Filter${f}`;
            resources[id] = {
              type: "AWS::Logs::MetricFilter",
              path: `${id}/Resource`,
              properties: {
                LogGroupName: group.startsWith("/") ? group : { Ref: group },
                MetricTransformations: metrics.map(({ namespace, name }) => ({
                  MetricNamespace: namespaceOf(namespace),
                  MetricName: name,
                  MetricValue: "1",
                })),
              },
            };
            const [writer, ...others] = writers.get(group) ?? [];
            if (writer !== undefined && others.length === 0)
              expected.set(`${toId(writer)}->${toId(id)}`, {
                kind: "write",
                via: "ref",
                confidence: "high",
                evidence: [`${id}: AWS::Logs::MetricFilter`],
              });
          });
          alarms.forEach(({ metric, math }, a) => {
            const id = `Alarm${a}`;
            const stat = { Namespace: namespaceOf(metric.namespace), MetricName: metric.name };
            resources[id] = {
              type: "AWS::CloudWatch::Alarm",
              path: `${id}/Resource`,
              properties: math ? { Metrics: [{ Id: "m", MetricStat: { Metric: stat } }] } : stat,
            };
            filters.forEach(({ metrics }, f) => {
              const filter = `Filter${f}`;
              if (
                metric.namespace !== undefined &&
                metrics.some(
                  (each) => each.namespace === metric.namespace && each.name === metric.name,
                )
              )
                expected.set(`${toId(filter)}->${toId(id)}`, {
                  kind: "publish",
                  via: "metric",
                  confidence: "medium",
                  evidence: [`${id}: AWS::CloudWatch::Alarm`, `${filter}: AWS::Logs::MetricFilter`],
                });
            });
          });
          const { model, warnings } = generate(
            multiStackAssembly({
              S: {
                resources,
                ...(Object.keys(audit).length === 0
                  ? {}
                  : {
                      nested: {
                        Audit: {
                          parameters: Object.fromEntries(
                            ["G0", "G1", "G2"].map((g) => [
                              `${g}Arn`,
                              { "Fn::GetAtt": [g, "Arn"] },
                            ]),
                          ),
                          resources: audit,
                        },
                      },
                    }),
              },
            }),
          );
          const found = relations(model);
          expect(new Map(found.map(({ from, to, ...rest }) => [`${from}->${to}`, rest]))).toEqual(
            expected,
          );
          expect(found).toHaveLength(expected.size);
          expect(warnings).toEqual([]);
        },
      ),
    );
  });

  it("INV-53: a pull through cache rule writes to each repository that only its literal namespace holds; nothing else, and no warnings", async () => {
    const intrinsic: Json = { "Fn::Join": ["", ["a/", "x"]] };
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom("a", "a/", "a/b", "ab", "ROOT", undefined), { maxLength: 3 }),
        fc.array(fc.constantFrom("a/x", "a/b/x", "a/b", "a", "ab/x", "b/x", undefined), {
          maxLength: 4,
        }),
        (prefixes, names) => {
          const segments = (name: string) => name.split("/").filter((part) => part !== "");
          const holds = (prefix: string, name: string) =>
            prefix !== "ROOT" &&
            segments(name).length > segments(prefix).length &&
            segments(prefix).every((part, index) => segments(name)[index] === part);
          const resources: Record<string, TestResource> = {};
          prefixes.forEach((prefix, r) => {
            resources[`Rule${r}`] = {
              type: "AWS::ECR::PullThroughCacheRule",
              path: `Rule${r}`,
              properties: { EcrRepositoryPrefix: prefix ?? intrinsic },
            };
          });
          const expected = new Map<
            string,
            Omit<ReturnType<typeof relations>[number], "from" | "to">
          >();
          names.forEach((name, n) => {
            const id = `Repo${n}`;
            resources[id] = {
              type: "AWS::ECR::Repository",
              path: `${id}/Resource`,
              properties: { RepositoryName: name ?? intrinsic },
            };
            const owners = prefixes.flatMap((prefix, r) =>
              prefix !== undefined && name !== undefined && holds(prefix, name)
                ? [{ rule: `Rule${r}`, prefix }]
                : [],
            );
            const [owner, ...others] = owners;
            if (owner === undefined || others.length > 0 || name === undefined) return;
            expected.set(`${toId(owner.rule)}->${toId(id)}`, {
              kind: "write",
              via: "cache",
              confidence: "medium",
              evidence: [
                `${id}: AWS::ECR::Repository RepositoryName ${name}`,
                `${owner.rule}: AWS::ECR::PullThroughCacheRule EcrRepositoryPrefix ${owner.prefix}`,
              ],
            });
          });
          const { model, warnings } = generate(assembly(resources));
          const found = relations(model);
          expect(new Map(found.map(({ from, to, ...rest }) => [`${from}->${to}`, rest]))).toEqual(
            expected,
          );
          expect(found).toHaveLength(expected.size);
          expect(warnings).toEqual([]);
        },
      ),
    );
  });

  /**
   * INV-16 with `Outputs` exports and `Fn::ImportValue`; INV-23 with the same specs written as
   * `crossRegionReferences` writer exports and reader attributes, named by SSM parameter path.
   */
  async function checkImports(crossRegion: boolean) {
    const nameOf = (name: string) => (crossRegion ? `/cdk/exports/Edge/${name}` : name);
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...STACK_NAMES), { minLength: 2, maxLength: 3 }),
        fc.array(exportArb, { maxLength: 5 }),
        fc.array(importArb, { maxLength: 5 }),
        (names, exportSpecs, importSpecs) => {
          const stackOf = (index: number) => names[index % names.length] as string;
          const resources = new Map<string, Record<string, TestResource>>();
          const outputs = new Map<string, Record<string, Json>>();
          for (const name of names) {
            resources.set(name, {
              Fn: {
                type: "AWS::Lambda::Function",
                path: "Fn/Resource",
                properties: { Role: getAtt("FnRole") },
              },
              FnRole: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
              Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
              T: { type: "AWS::DynamoDB::Table", path: "T/Resource" },
              Loose: { type: "AWS::IAM::Role", path: "Loose/Resource" },
              ...(crossRegion
                ? {
                    ExportsReader8B249524: {
                      type: "Custom::CrossRegionExportReader",
                      path: "ExportsReader/Resource/Default",
                    },
                  }
                : {}),
            });
            outputs.set(name, {});
          }
          exportSpecs.forEach((spec, k) => {
            const [value] = EXPORT_VALUES[spec.value] as readonly [Json];
            if (crossRegion)
              (resources.get(stackOf(spec.stack)) as Record<string, TestResource>)[`W${k}`] = {
                type: "Custom::CrossRegionExportWriter",
                path: `ExportsWriter${k}/Resource/Default`,
                properties: {
                  WriterProps: { region: "us-east-1", exports: { [nameOf(spec.name)]: value } },
                },
              };
            else
              (outputs.get(stackOf(spec.stack)) as Record<string, Json>)[`O${k}`] = {
                Value: value,
                Export: { Name: spec.name },
              };
          });
          const expected = new Set<string>();
          const expectedWarnings: string[] = [];
          importSpecs.forEach((spec, g) => {
            const consumer = stackOf(spec.stack);
            const resource: Json = crossRegion
              ? { "Fn::GetAtt": ["ExportsReader8B249524", nameOf(spec.name)] }
              : { "Fn::ImportValue": spec.name };
            (resources.get(consumer) as Record<string, TestResource>)[`P${g}`] = {
              type: "AWS::IAM::Policy",
              path: `Fn/Role/P${g}/Resource`,
              properties: {
                Roles: [{ Ref: "FnRole" }],
                PolicyDocument: {
                  Statement: [{ Effect: "Allow", Action: "sqs:SendMessage", Resource: resource }],
                },
              },
            };
            const exporters = exportSpecs.filter((each) => each.name === spec.name);
            const [only] = exporters.length === 1 ? exporters : [];
            const element = only && EXPORT_VALUES[only.value]?.[1];
            // A stack's own role is in it, though no element holds the role.
            const producer = only && stackOf(only.stack);
            if (only?.value === "loose" && producer === consumer) return;
            if (only === undefined || element === undefined) {
              expectedWarnings.push(
                `IAM policy P${g}: resource ${JSON.stringify(resource)} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
              );
              return;
            }
            if (producer !== consumer || element !== "Fn")
              expected.add(`${consumer}/Fn -> ${producer}/${element}`);
          });
          const input = multiStackAssembly(
            Object.fromEntries(
              names.map((name): [string, TestStack] => [
                name,
                {
                  resources: resources.get(name) as Record<string, TestResource>,
                  outputs: outputs.get(name) as Record<string, Json>,
                },
              ]),
            ),
          );
          if (names.includes("Api") && names.includes("API")) {
            expect(() => generate(input)).toThrow(InputError);
            expect(() => generate(input)).toThrow(
              /^Stacks API and Api both normalize to the LikeC4 module id api\./,
            );
            return;
          }
          const { model: all, warnings } = generate(input);
          expect(warnings).toEqual(expectedWarnings.sort());
          // The cross-region reader is CDK's (INV-42); this compares what the other views draw.
          const model = withoutInternals(all);

          const stackOfModule = new Map<string, string>();
          const elementsOf = new Map<string, string[]>();
          const arrows = new Set<string>();
          let current = "";
          for (const line of logicalPart(model).split("\n")) {
            const module = /^ {2}(\S+) = module '([^']*)' \{$/.exec(line);
            if (module !== null) {
              current = module[2] as string;
              stackOfModule.set(module[1] as string, current);
              elementsOf.set(current, []);
            }
            const cdkPath = /^ {8}cdkPath '([^']*)'$/.exec(line)?.[1];
            if (cdkPath !== undefined) {
              expect(cdkPath.startsWith(`${current}/`)).toBe(true);
              elementsOf.get(current)?.push(cdkPath.slice(current.length + 1));
            }
            const inner = /^ {4}(\w+) -\[\w+\]-> (\w+) \{$/.exec(line);
            if (inner !== null)
              arrows.add(
                `${current}/${capital(inner[1] as string)} -> ${current}/${capital(inner[2] as string)}`,
              );
            const cross = /^ {2}(\w+)\.(\w+) -\[\w+\]-> (\w+)\.(\w+) \{$/.exec(line);
            if (cross !== null) {
              const [from, to] = [
                stackOfModule.get(cross[1] as string),
                stackOfModule.get(cross[3] as string),
              ];
              expect(from).not.toBe(to);
              arrows.add(
                `${from}/${capital(cross[2] as string)} -> ${to}/${capital(cross[4] as string)}`,
              );
            }
          }
          expect([...stackOfModule.values()]).toEqual([...names].sort());
          for (const name of names) expect(elementsOf.get(name)).toEqual(["Fn", "Q", "T"]);
          expect(arrows).toEqual(expected);
          expect(model).toContain("\n  view index {\n");
          for (const id of stackOfModule.keys())
            expect(model).toContain(`\n  view ${id} of ${id} {\n`);
        },
      ),
    );
  }

  it("INV-16: one module per stack holding only its own elements; an import resolves only to the one element exactly one export names", async () => {
    await checkImports(false);
  });

  it("INV-23: a cross-region reader attribute resolves, as an import, only to the one element exactly one writer export of its SSM path names", async () => {
    await checkImports(true);
  });

  it("INV-9: every relationship in the fixture goldens carries via, confidence and evidence", async () => {
    for (const name of FIXTURE_NAMES) {
      const workspace = await LikeC4.fromWorkspace(join("fixtures", name, "expected"));
      try {
        const model = await workspace.computedModel();
        for (const relation of model.relationships()) {
          const metadata = relation.getMetadata();
          const evidence = [metadata.evidence].flat();
          const byPattern =
            metadata.via === "event-source" &&
            evidence.some((each) => / source aws\./.test(String(each)));
          expect(metadata.confidence).toBe(
            ["security-group", "metric"].includes(metadata.via as string) || byPattern
              ? "medium"
              : "high",
          );
          expect(evidence.length).toBeGreaterThan(0);
          if (metadata.via === "iam") {
            expect(relation.source.kind).toMatch(/^(function|ecs|service)$/);
          } else {
            expect([metadata.via, relation.kind].join(" ")).toMatch(
              /^(event-source trigger|integration route|ref (trigger|uses|read|write|monitor|hosts|depends|deploy|invoke)|metric publish|security-group connect|service-token invoke|product deploy)$/,
            );
          }
        }
      } finally {
        await workspace.dispose();
      }
    }
  });

  it("INV-18: handlers CDK adds directly under a stack, policies attached only to their roles, layers only they load, and a user's references to them change neither warnings nor model.c4 apart from its internals", async () => {
    const hex = fc.stringMatching(/^[0-9a-f]{32}$/);
    const internalId = fc.oneof(
      fc
        .stringMatching(/^(\d{3,5}MiB){0,2}([0-9a-f]{42})?$/)
        .map((suffix) => `${BUCKET_DEPLOYMENT_HANDLER}${suffix}`),
      hex.map((h) => `LogRetention${h}`),
      hex.map((h) => `BucketNotificationsHandler${h}`),
      fc.constant("AWS679f53fac002430cb0da5b7982bd2287"),
      fc
        .tuple(
          fc.constantFrom("Custom::", "AWSCDK", "AWSCDK."),
          fc.stringMatching(/^[A-Za-z0-9]{1,8}$/),
        )
        .map(([prefix, name]) => `${prefix}${name}CustomResourceProvider`),
    );
    const target = fc.constantFrom("Bucket", "Queue", "*");
    const handlerArb = fc.record({
      id: internalId,
      target,
      userPolicy: fc.option(target, { nil: undefined }),
      primary: fc.constantFrom("Resource", "Handler"),
      layer: fc.boolean(),
      pointer: fc.option(fc.constantFrom("rule", "grant"), { nil: undefined }),
      // How the user's value names the handler: pseudo parameters are not resources (#182).
      form: fc.constantFrom("getAtt", "join", "sub"),
    });
    const getAtt = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
    const named = (form: string, id: string): Json =>
      form === "getAtt"
        ? getAtt(id)
        : form === "join"
          ? {
              "Fn::Join": [
                ":",
                ["arn", { Ref: "AWS::Partition" }, "lambda", { Ref: "AWS::Region" }, { Ref: id }],
              ],
            }
          : { "Fn::Sub": `arn:\${AWS::Partition}:lambda:\${AWS::AccountId}:function:\${${id}}` };
    const policy = (path: string, role: string, to: string | Json[]): TestResource => ({
      type: "AWS::IAM::Policy",
      path,
      properties: {
        Roles: [{ Ref: role }],
        PolicyDocument: {
          Statement: [
            {
              Effect: "Allow",
              Action: "s3:PutObject",
              Resource: typeof to !== "string" ? to : to === "*" ? "*" : getAtt(to),
            },
          ],
        },
      },
    });
    const pointers = (
      handlers: readonly { pointer: string | undefined; form: string }[],
      targetsOf: (i: number, form: string) => Json[],
    ) =>
      Object.fromEntries(
        handlers.flatMap(({ pointer, form }, i): [string, TestResource][] => {
          const to = targetsOf(i, form);
          if (pointer === "rule")
            return [
              [
                `P${i}Rule`,
                {
                  type: "AWS::Events::Rule",
                  path: `Rule${i}/Resource`,
                  properties: { Targets: to.map((Arn) => ({ Id: "t", Arn })) },
                },
              ],
            ];
          if (pointer === "grant")
            return [[`P${i}Grant`, policy(`Fn/Grant${i}/Resource`, "FnRole", to)]];
          return [];
        }),
      );
    await fc.assert(
      fc.property(
        fc.uniqueArray(handlerArb, { selector: (handler) => handler.id, maxLength: 4 }),
        fc.option(target, { nil: undefined }),
        (handlers, userGrant) => {
          const user: Record<string, TestResource> = {
            Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
            Queue: { type: "AWS::SQS::Queue", path: "Queue/Resource" },
            Fn: {
              type: "AWS::Lambda::Function",
              path: "Fn/Resource",
              properties: { Role: getAtt("FnRole") },
            },
            FnRole: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
            ...(userGrant === undefined
              ? {}
              : { FnPolicy: policy("Fn/ServiceRole/DefaultPolicy/Resource", "FnRole", userGrant) }),
          };
          const withHandlers = (rename: (id: string, i: number) => string) => {
            const resources = {
              ...user,
              ...pointers(handlers, (i, form) => [named(form, `H${i}Fn`)]),
            };
            handlers.forEach(({ id, target: to, userPolicy, primary, layer }, i) => {
              const at = rename(id, i);
              resources[`H${i}Fn`] = {
                type: "AWS::Lambda::Function",
                path: `${at}/${primary}`,
                properties: {
                  Role: getAtt(`H${i}Role`),
                  ...(layer ? { Layers: [{ Ref: `H${i}Layer` }] } : {}),
                },
              };
              if (layer)
                resources[`H${i}Layer`] = {
                  type: "AWS::Lambda::LayerVersion",
                  path: `Deploy${i}/AwsCliLayer/Resource`,
                };
              resources[`H${i}Role`] = { type: "AWS::IAM::Role", path: `${at}/Role/Resource` };
              resources[`H${i}Policy`] = policy(
                `${at}/Role/DefaultPolicy/Resource`,
                `H${i}Role`,
                to,
              );
              if (userPolicy !== undefined)
                resources[`H${i}UserPolicy`] = policy(
                  `Bucket/Handler${i}Policy/Resource`,
                  `H${i}Role`,
                  userPolicy,
                );
            });
            const fqns = Object.fromEntries(
              handlers.map(({ id }, i) => [
                rename(id, i),
                id.endsWith("CustomResourceProvider")
                  ? CDK_PROVIDER_FQN
                  : id.startsWith(BUCKET_DEPLOYMENT_HANDLER)
                    ? "aws-cdk-lib.aws_lambda.Function"
                    : "constructs.Construct",
              ]),
            );
            return generate(assembly(resources, "S", fqns));
          };
          const hidden = withHandlers((id) => id);
          expect({ ...hidden, model: withoutInternals(hidden.model) }).toEqual(
            generate(assembly({ ...user, ...pointers(handlers, () => []) })),
          );
          const shown = withoutInternals(withHandlers((_, i) => `Shown${i}`).model);
          handlers.forEach((_, i) => expect(shown).toContain(`'Shown${i}`));
        },
      ),
    );
  });

  describe("INV-42", () => {
    const HANDLERS = [
      "LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a",
      "Custom::S3AutoDeleteObjectsCustomResourceProvider",
      BUCKET_DEPLOYMENT_HANDLER,
    ] as const;
    const HANDLER_FQNS = Object.fromEntries(
      HANDLERS.map((id, k) => [
        id,
        ["constructs.Construct", CDK_PROVIDER_FQN, "aws-cdk-lib.aws_lambda.Function"][k] as string,
      ]),
    );
    const handlerArb = fc.option(fc.boolean(), { nil: undefined });
    const placeArb = fc.constantFrom("bucket", "own", "group", "groupDeep", "h0", "h1", "h2");
    const customArb = fc.record({
      type: fc.constantFrom("Custom::Thing", "AWS::CloudFormation::CustomResource"),
      at: placeArb,
      token: fc.constantFrom("none", "fn", "bucket", "h0", "h1", "h2"),
    });
    type Custom = typeof customArb extends fc.Arbitrary<infer T> ? T : never;
    const casesArb = fc.record({
      // Per handler: absent, a role only, or a Lambda function with its role.
      handlers: fc.tuple(handlerArb, handlerArb, handlerArb),
      store: fc.boolean(),
      // A policy outside the handler, attached only to its role: hidden, and drawn nowhere.
      policy: fc.boolean(),
      customs: fc.array(customArb, { maxLength: 4 }),
    });
    type Cases = typeof casesArb extends fc.Arbitrary<infer T> ? T : never;

    /** The resources of one stack, and the internal elements and relations INV-42 expects of it. */
    function stackOf({ handlers, store, policy, customs }: Cases) {
      const resources: Record<string, TestResource> = {
        Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
        Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
        ...(store ? { Store: { type: "AWS::S3::Bucket", path: "Group/Store/Resource" } } : {}),
      };
      const typesAt = new Map<string, Set<string>>();
      const add = (at: string, type: string) =>
        typesAt.set(at, (typesAt.get(at) ?? new Set()).add(type));
      handlers.forEach((lambda, k) => {
        const id = HANDLERS[k] as string;
        if (lambda === undefined) return;
        resources[`H${k}Role`] = { type: "AWS::IAM::Role", path: `${id}/Role/Resource` };
        add(id, "AWS::IAM::Role");
        if (policy)
          resources[`H${k}Policy`] = {
            type: "AWS::IAM::Policy",
            path: `Bucket/H${k}Policy/Resource`,
            properties: { Roles: [{ Ref: `H${k}Role` }] },
          };
        if (!lambda) return;
        resources[`H${k}Fn`] = {
          type: "AWS::Lambda::Function",
          path: `${id}/Handler`,
          properties: { Role: { "Fn::GetAtt": [`H${k}Role`, "Arn"] } },
        };
        add(id, "AWS::Lambda::Function");
      });
      const pathOf = ({ at }: Custom, i: number) =>
        (
          {
            bucket: `Bucket/Cr${i}/Default`,
            own: `Cr${i}/Default`,
            group: `Group/Cr${i}/Default`,
            groupDeep: `Group/Deep/Cr${i}/Default`,
          } as Record<string, string>
        )[at] ?? `${HANDLERS[Number(at.slice(1))] as string}/Cr${i}/Default`;
      const elementOf = ({ at }: Custom, i: number) =>
        (
          {
            bucket: "Bucket",
            own: `Cr${i}`,
            group: store ? `Group/Cr${i}` : "Group",
            groupDeep: store ? "Group/Deep" : "Group",
          } as Record<string, string>
        )[at] ?? (HANDLERS[Number(at.slice(1))] as string);
      const targetOf = ({ token }: Custom) => {
        if (token === "fn") return ["Fn", { "Fn::GetAtt": ["Fn", "Arn"] }] as const;
        if (token === "bucket") return ["Bucket", { Ref: "Bucket" }] as const;
        const k = Number(token.slice(1));
        return token !== "none" && handlers[k] === true
          ? ([HANDLERS[k] as string, { "Fn::GetAtt": [`H${k}Fn`, "Arn"] }] as const)
          : undefined;
      };
      customs.forEach((custom, i) => {
        const target = targetOf(custom);
        resources[`Cr${i}`] = {
          type: custom.type,
          path: pathOf(custom, i),
          ...(target === undefined ? {} : { properties: { ServiceToken: target[1] as Json } }),
        };
        if (custom.at !== "bucket") add(elementOf(custom, i), custom.type);
      });
      const evidence = new Map<string, string[]>();
      customs.forEach((custom, i) => {
        const [from, to] = [elementOf(custom, i), targetOf(custom)?.[0]];
        if (to === undefined || from === to || !(typesAt.has(from) || typesAt.has(to))) return;
        const key = `${from} -> ${to}`;
        evidence.set(key, [...(evidence.get(key) ?? []), `Cr${i}: ${custom.type}`].sort());
      });
      return {
        resources,
        internals: [...typesAt]
          .map(([at, types]) => {
            const sorted = [...types].sort();
            return `${at} [${sorted.join(", ")}] ${types.has("AWS::Lambda::Function") ? "aws:lambda" : "-"}`;
          })
          .sort(),
        relations: [...evidence].map(([key, list]) => `${key}: ${list.join(", ")}`).sort(),
      };
    }

    /** Each element of a module by id: its kind, stack-relative cdkPath, cfnTypes and icon. */
    function elementsOf(model: string, stack: string) {
      return new Map(
        [
          ...model.matchAll(
            /^ {4}(\w+) = (\w+) '[^']*' \{\n(?: {6}(?:#generated|description .*)\n)*(?: {6}icon (\S+)\n)? {6}metadata \{\n {8}cdkPath '([^']*)'\n {8}cfnTypes '([^']*)'/gm,
          ),
        ]
          .filter(([, , , , cdkPath]) => (cdkPath as string).startsWith(`${stack}/`))
          .map(([, id, kind, icon, cdkPath, cfnTypes]) => [
            id as string,
            {
              kind,
              path: (cdkPath as string).slice(stack.length + 1),
              text: `${(cdkPath as string).slice(stack.length + 1)} [${cfnTypes}] ${icon ?? "-"}`,
            },
          ]),
      );
    }

    it("INV-42: one internal element per construct CDK adds for itself and per outermost free construct of the custom resources no element absorbs, and a ServiceToken relation only with an internal end", async () => {
      await fc.assert(
        fc.property(casesArb, fc.integer(), (cases, seed) => {
          const { resources, internals, relations: expected } = stackOf(cases);
          const input = assembly(resources, "S", HANDLER_FQNS);
          const { model } = generate(input);
          const elements = elementsOf(model, "S");
          const internal = [...elements.values()].filter(({ kind }) => kind === "internal");
          expect(internal.map(({ text }) => text).sort()).toEqual(internals);
          const pathOf = (id: string | undefined) => elements.get(id as string)?.path;
          const drawn = relations(model).filter(({ via }) => via === "service-token");
          for (const { from, to, kind, confidence } of drawn) {
            expect([kind, confidence]).toEqual(["invoke", "high"]);
            expect([from, to].some((id) => elements.get(id as string)?.kind === "internal")).toBe(
              true,
            );
          }
          expect(
            drawn
              .map(
                ({ from, to, evidence }) =>
                  `${pathOf(from)} -> ${pathOf(to)}: ${evidence.join(", ")}`,
              )
              .sort(),
          ).toEqual(expected);
          // Determinism: the same assembly with its JSON keys in another order.
          const files = Object.fromEntries(
            Object.entries(input.files).map(([file, json]) => [file, shuffleKeys(json, seed)]),
          );
          expect(generate({ files }).model).toBe(model);
        }),
      );
    });

    it("INV-42: the internals view draws the internal elements framed by their stack and their ServiceToken relations, and every other view draws what it draws without them", async () => {
      const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / 10);
      await fc.assert(
        fc.property(casesArb, fc.option(casesArb, { nil: undefined }), async (first, second) => {
          const stacks = [["S", first] as const, ...(second ? [["T", second] as const] : [])];
          const { model: text } = generate(
            multiStackAssembly(
              Object.fromEntries(
                stacks.map(([name, cases]) => [
                  name,
                  { resources: stackOf(cases).resources, fqns: HANDLER_FQNS },
                ]),
              ),
            ),
          );
          const internal = new Map<string, string>(
            stacks.flatMap(([name]) =>
              [...elementsOf(text, name)]
                .filter(([, { kind }]) => kind === "internal")
                .map(([id]) => [`${toId(name)}.${id}`, name] as const),
            ),
          );
          const likec4 = await LikeC4.fromSource(text);
          const plain = await LikeC4.fromSource(withoutInternals(text));
          try {
            expect(likec4.getErrors()).toEqual([]);
            const model = await likec4.computedModel();
            // In the order LikeC4 lays them out, which a relation the view excludes can change.
            const drawing = (view: NonNullable<ReturnType<typeof model.findView>>) => ({
              nodes: [...view.nodes()].map((node) => `${node.id} in ${node.parent?.id ?? ""}`),
              edges: [...view.edges()].map((edge) => `${edge.source.id}->${edge.target.id}`),
            });
            const before = [...(await plain.computedModel()).views()];
            expect(
              [...model.views()].map(({ id }) => id).filter((id) => id !== "internals"),
            ).toEqual(before.map(({ id }) => id));
            for (const view of before)
              expect(drawing(model.findView(view.id) as typeof view)).toEqual(drawing(view));
            const tokens = [...model.relationships()]
              .filter((relation) => relation.getMetadata().via === "service-token")
              .map((relation) => [relation.source.id, relation.target.id] as const);
            const drawn = (view: NonNullable<ReturnType<typeof model.findView>>) =>
              [...view.edges()]
                .flatMap((edge) => [...edge.relationships()])
                .map((relation) => `${relation.source.id}->${relation.target.id}`)
                .sort();
            const tokenText = tokens.map(([from, to]) => `${from}->${to}`).sort();
            for (const view of model.views()) {
              if (view.id === "internals") continue;
              for (const node of view.nodes()) expect(internal.has(node.id)).toBe(false);
              for (const relation of drawn(view)) expect(tokenText).not.toContain(relation);
            }
            const view = model.findView("internals");
            expect(view !== null).toBe(internal.size > 0);
            if (view === null) return;
            const elements = [...view.nodes()].filter((node) => !node.isGroup());
            expect(elements.map((node) => node.id).sort()).toEqual(
              [...new Set([...internal.keys(), ...tokens.flat()])].sort(),
            );
            for (const node of elements)
              expect(node.parent?.isGroup() === true ? node.parent.title : undefined).toBe(
                stacks.find(([name]) => node.id.startsWith(`${toId(name)}.`))?.[0],
              );
            expect(drawn(view)).toEqual(tokenText);
          } finally {
            await likec4.dispose();
            await plain.dispose();
          }
        }),
        { numRuns },
      );
    });
  });

  it("INV-15: alarms, dashboards and their relations stay out of each module's default view and the index, and fill one view of their own with what their actions and metrics reach, which exists only when there are alarms or dashboards", async () => {
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / 10);
    const listArb = fc.uniqueArray(
      fc.record({
        name: fc.constantFrom("A", "B", "C", "D", "E"),
        stack: fc.constantFrom("S", "T"),
        type: fc.constantFrom(
          "AWS::CloudWatch::Alarm",
          "AWS::CloudWatch::CompositeAlarm",
          "AWS::CloudWatch::Dashboard",
          "AWS::Lambda::Function",
          "AWS::SQS::Queue",
        ),
        action: fc.option(fc.constantFrom("A", "B", "C", "D", "E"), { nil: undefined }),
      }),
      { selector: (resource) => resource.name, minLength: 1, maxLength: 5 },
    );
    type List = typeof listArb extends fc.Arbitrary<infer T> ? T : never;
    const alarmActionInAnotherStack: [List] = [
      [
        { name: "C", stack: "S", type: "AWS::CloudWatch::Alarm", action: "A" },
        { name: "A", stack: "T", type: "AWS::SQS::Queue", action: undefined },
      ],
    ];
    const alarmBesideAKeyInAnotherStack: [List] = [
      [
        { name: "C", stack: "S", type: "AWS::CloudWatch::Alarm", action: "A" },
        { name: "A", stack: "T", type: "AWS::SQS::Queue", action: "B" },
        { name: "B", stack: "S", type: "AWS::Lambda::Function", action: undefined },
      ],
    ];
    await fc.assert(
      fc.property(listArb, async (list) => {
        const stacks = [...new Set(list.map(({ stack }) => stack))].sort();
        const stackOf = (name: string) => list.find((other) => other.name === name)?.stack;
        const watches = (type: string) =>
          type.endsWith("Alarm") || type === "AWS::CloudWatch::Dashboard";
        const isAlarm = (name: string) =>
          watches(list.find((other) => other.name === name)?.type ?? "");
        const actionOf = ({ name, type, action }: (typeof list)[number]) =>
          watches(type) && action !== name && action !== undefined && stackOf(action)
            ? action
            : undefined;
        const keyOf = ({ name, type, action }: (typeof list)[number]) =>
          type === "AWS::SQS::Queue" &&
          action !== name &&
          action !== undefined &&
          stackOf(action) &&
          !isAlarm(action)
            ? action
            : undefined;
        const resourcesOf = (stack: string): Record<string, TestResource> =>
          Object.fromEntries(
            list
              .filter((resource) => resource.stack === stack)
              .map((resource) => {
                const refTo = (name: string): Json =>
                  stackOf(name) === stack ? { Ref: name } : { "Fn::ImportValue": `X:${name}` };
                const action = actionOf(resource);
                const key = keyOf(resource);
                const properties =
                  action !== undefined
                    ? resource.type === "AWS::CloudWatch::Dashboard"
                      ? {
                          DashboardBody: {
                            "Fn::Join": ["", ['{"metrics":["', refTo(action), '"]}']],
                          },
                        }
                      : { AlarmActions: [refTo(action)] }
                    : key !== undefined
                      ? { KmsMasterKeyId: refTo(key) }
                      : undefined;
                return [
                  resource.name,
                  {
                    type: resource.type,
                    path: `${resource.name}/Resource`,
                    ...(properties === undefined ? {} : { properties }),
                  },
                ];
              }),
          );
        const outputsOf = (stack: string) =>
          Object.fromEntries(
            list
              .filter((resource) => resource.stack === stack)
              .map(({ name }) => [name, { Value: { Ref: name }, Export: { Name: `X:${name}` } }]),
          );
        const input = multiStackAssembly(
          Object.fromEntries(
            stacks.map((stack) => [
              stack,
              { resources: resourcesOf(stack), outputs: outputsOf(stack) },
            ]),
          ),
        );
        const likec4 = await LikeC4.fromSource(generate(input).model);
        try {
          expect(likec4.getErrors()).toEqual([]);
          const model = await likec4.computedModel();
          const nodes = (id: string, scope?: string) =>
            [...(model.findView(id)?.nodes() ?? [])]
              .map((node) => node.id)
              .filter((node) => node !== scope && (scope !== undefined || node.includes(".")))
              .sort();
          const ids = (alarm: boolean, stack?: string) =>
            list
              .filter((resource) => stack === undefined || resource.stack === stack)
              .filter(({ type }) => watches(type) === alarm)
              .map(({ name, stack: own }) => `${toId(own)}.${toId(name)}`)
              .sort();
          const keyed = list.flatMap((resource) => {
            const key = keyOf(resource);
            return key === undefined || stackOf(key) === resource.stack
              ? []
              : [[resource.stack, stackOf(key) as string] as const];
          });
          for (const stack of stacks) {
            const linked = keyed.flatMap(([from, to]) =>
              from === stack ? [toId(to)] : to === stack ? [toId(from)] : [],
            );
            expect(nodes(stacks.length === 1 ? "index" : toId(stack), toId(stack))).toEqual(
              [...new Set([...ids(false, stack), ...linked])].sort(),
            );
          }
          if (stacks.length > 1)
            expect(
              [...(model.findView("index")?.edges() ?? [])]
                .map((edge) => `${edge.source.id}->${edge.target.id}`)
                .sort(),
            ).toEqual([...new Set(keyed.map(([from, to]) => `${toId(from)}->${toId(to)}`))].sort());
          const reached = list.flatMap((resource) => {
            const action = actionOf(resource);
            return action === undefined
              ? []
              : [`${toId(stackOf(action) as string)}.${toId(action)}`];
          });
          expect(nodes("alarms")).toEqual([...new Set([...ids(true), ...reached])].sort());
          expect(model.findView("alarms") !== null).toBe(ids(true).length > 0);
        } finally {
          await likec4.dispose();
        }
      }),
      {
        numRuns,
        examples: [alarmActionInAnotherStack, alarmBesideAKeyInAnotherStack],
      },
    );
  }, 120000);

  it("INV-36: the alarms view draws the relations with an alarm at either end and the relations into each element that is neither an alarm nor a key and has a relation into an alarm; nothing else, and no module boxes it would not draw without them", async () => {
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / 10);
    const names = ["A", "B", "C", "D", "E", "F"] as const;
    const elementArb = fc.uniqueArray(
      fc.record({
        name: fc.constantFrom(...names),
        stack: fc.constantFrom("S", "T"),
        kind: fc.constantFrom("alarm", "management", "function", "key", "topic"),
      }),
      { selector: (element) => element.name, minLength: 1, maxLength: 6 },
    );
    const relationArb = fc.uniqueArray(
      fc.record({
        from: fc.constantFrom(...names),
        to: fc.constantFrom(...names),
        kind: fc.constantFrom("write", "publish", "trigger", "uses"),
      }),
      { selector: ({ from, to }) => `${from}->${to}`, maxLength: 10 },
    );
    type Elements = typeof elementArb extends fc.Arbitrary<infer T> ? T : never;
    type Relations = typeof relationArb extends fc.Arbitrary<infer T> ? T : never;
    const trailToFilterToAlarmAcrossStacks: [Elements, Relations] = [
      [
        { name: "A", stack: "S", kind: "management" },
        { name: "B", stack: "T", kind: "management" },
        { name: "C", stack: "T", kind: "alarm" },
        { name: "D", stack: "T", kind: "topic" },
        { name: "E", stack: "S", kind: "function" },
      ],
      [
        { from: "A", to: "B", kind: "write" },
        { from: "B", to: "C", kind: "publish" },
        { from: "C", to: "D", kind: "trigger" },
        { from: "E", to: "A", kind: "write" },
        { from: "E", to: "D", kind: "publish" },
      ],
    ];
    const keyAndAlarmFeedingAnAlarm: [Elements, Relations] = [
      [
        { name: "A", stack: "S", kind: "key" },
        { name: "B", stack: "S", kind: "alarm" },
        { name: "C", stack: "S", kind: "alarm" },
        { name: "D", stack: "S", kind: "function" },
        { name: "E", stack: "S", kind: "management" },
      ],
      [
        { from: "A", to: "C", kind: "uses" },
        { from: "B", to: "C", kind: "trigger" },
        { from: "D", to: "A", kind: "uses" },
        { from: "E", to: "B", kind: "write" },
      ],
    ];
    // Two includes match a relation between modules, so LikeC4 draws both module boxes with or without feeders.
    const alarmToAlarmAcrossStacks: [Elements, Relations] = [
      [
        { name: "A", stack: "T", kind: "alarm" },
        { name: "B", stack: "S", kind: "alarm" },
      ],
      [{ from: "A", to: "B", kind: "write" }],
    ];
    await fc.assert(
      fc.property(elementArb, relationArb, async (elements, candidates) => {
        const byName = new Map(elements.map((element) => [element.name, element]));
        const stacks = [...new Set(elements.map(({ stack }) => stack))].sort();
        const listed = candidates.filter(
          ({ from, to }) => from !== to && byName.has(from) && byName.has(to),
        );
        const text = emitText(
          stacks.map((stack) => ({
            stackPath: constructPath(stack),
            elements: elements
              .filter((element) => element.stack === stack)
              .map(({ name, kind }) => ({
                path: constructPath(name),
                primaryType: "T",
                kind,
                icon: undefined,
                cfnTypes: [],
              })),
          })),
          listed.map(({ from, to, kind }) => ({
            from: constructPath(`${byName.get(from)?.stack}/${from}`),
            to: constructPath(`${byName.get(to)?.stack}/${to}`),
            kind,
            via: "ref",
            confidence: "high",
            evidence: [`${from}: T`],
          })),
        );
        const kindOf = (name: (typeof names)[number]) => byName.get(name)?.kind;
        const at = (name: (typeof names)[number]) =>
          `${toId(byName.get(name)?.stack as string)}.${toId(name)}`;
        const touching = listed.filter(
          ({ from, to }) => kindOf(from) === "alarm" || kindOf(to) === "alarm",
        );
        const feeders = new Set(
          touching
            .filter(
              ({ from, to }) =>
                kindOf(to) === "alarm" && !["alarm", "key"].includes(kindOf(from) as string),
            )
            .map(({ from }) => from),
        );
        const fed = listed.filter(({ to }) => feeders.has(to));
        const expected = [
          ...new Set([...touching, ...fed].map(({ from, to }) => `${at(from)}->${at(to)}`)),
        ].sort();
        // The same model without the lines that name a feeder: the view as it was before them.
        const unfed = text.replace(/^ {4}include \w+\.\* -> \w+\.\w+\n/gm, "");
        expect(unfed === text).toBe(fed.length === 0);
        const likec4 = await LikeC4.fromSource(text);
        const before = await LikeC4.fromSource(unfed);
        try {
          expect(likec4.getErrors()).toEqual([]);
          const view = (await likec4.computedModel()).findView("alarms");
          expect(view !== null).toBe(elements.some(({ kind }) => kind === "alarm"));
          if (view === null) return;
          expect(
            [...view.edges()]
              .flatMap((edge) => [...edge.relationships()])
              .map((relation) => `${relation.source.id}->${relation.target.id}`)
              .sort(),
          ).toEqual(expected);
          const ends = [
            ...elements.filter(({ kind }) => kind === "alarm").map(({ name }) => at(name)),
            ...expected.flatMap((relation) => relation.split("->")),
          ];
          const ids = (nodes: Iterable<{ id: string }>) => [...nodes].map(({ id }) => id).sort();
          const [shown, boxes] = [true, false].map((dotted) =>
            ids(view.nodes()).filter((id) => id.includes(".") === dotted),
          );
          expect(shown).toEqual([...new Set(ends)].sort());
          const earlier = (await before.computedModel()).findView("alarms");
          expect(boxes).toEqual(ids(earlier?.nodes() ?? []).filter((id) => !id.includes(".")));
        } finally {
          await likec4.dispose();
          await before.dispose();
        }
      }),
      {
        numRuns,
        examples: [
          trailToFilterToAlarmAcrossStacks,
          keyAndAlarmFeedingAnAlarm,
          alarmToAlarmAcrossStacks,
        ],
      },
    );
  }, 120000);

  it("INV-28: KMS keys and the relations into or out of them stay out of each module's default view and the index, and fill one view of their own with every such relation that has no alarm at either end, which exists only when there are keys", async () => {
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / 10);
    const listArb = fc.uniqueArray(
      fc.record({
        name: fc.constantFrom("A", "B", "C", "D", "E"),
        stack: fc.constantFrom("S", "T"),
        type: fc.constantFrom(
          "AWS::KMS::Key",
          "KeyFoldingQueue",
          "AWS::SQS::Queue",
          "AWS::Lambda::Function",
          "AWS::CloudWatch::Alarm",
        ),
        ref: fc.option(fc.constantFrom("A", "B", "C", "D", "E"), { nil: undefined }),
      }),
      { selector: (resource) => resource.name, minLength: 1, maxLength: 5 },
    );
    type List = typeof listArb extends fc.Arbitrary<infer T> ? T : never;
    const keyInAnotherStack: [List] = [
      [
        { name: "A", stack: "S", type: "AWS::SQS::Queue", ref: "B" },
        { name: "B", stack: "T", type: "AWS::KMS::Key", ref: undefined },
        { name: "C", stack: "T", type: "AWS::SQS::Queue", ref: "B" },
      ],
    ];
    const keyAsSource: [List] = [
      [
        { name: "A", stack: "S", type: "KeyFoldingQueue", ref: "B" },
        { name: "B", stack: "S", type: "AWS::SQS::Queue", ref: "C" },
        { name: "C", stack: "T", type: "AWS::SQS::Queue", ref: undefined },
        { name: "D", stack: "T", type: "KeyFoldingQueue", ref: "C" },
      ],
    ];
    const keyToKeyInAnotherStackAndAnAlarmOnAKey: [List] = [
      [
        { name: "A", stack: "S", type: "KeyFoldingQueue", ref: "B" },
        { name: "B", stack: "T", type: "AWS::KMS::Key", ref: undefined },
        { name: "C", stack: "S", type: "AWS::CloudWatch::Alarm", ref: "A" },
      ],
    ];
    await fc.assert(
      fc.property(listArb, async (list) => {
        const stacks = [...new Set(list.map(({ stack }) => stack))].sort();
        const byName = (name: string) => list.find((other) => other.name === name);
        const isKey = (name: string) =>
          ["AWS::KMS::Key", "KeyFoldingQueue"].includes(byName(name)?.type as string);
        const isAlarm = (name: string) => byName(name)?.type === "AWS::CloudWatch::Alarm";
        const refOf = ({ name, type, ref }: (typeof list)[number]) =>
          ["AWS::SQS::Queue", "KeyFoldingQueue", "AWS::CloudWatch::Alarm"].includes(type) &&
          ref !== undefined &&
          ref !== name &&
          byName(ref) &&
          !isAlarm(ref)
            ? ref
            : undefined;
        const at = (name: string) => `${toId(byName(name)?.stack as string)}.${toId(name)}`;
        const relations = list.flatMap((resource) => {
          const ref = refOf(resource);
          return ref === undefined ? [] : [{ from: resource.name, to: ref }];
        });
        const input = multiStackAssembly(
          Object.fromEntries(
            stacks.map((stack) => [
              stack,
              {
                resources: Object.fromEntries(
                  list
                    .filter((resource) => resource.stack === stack)
                    .flatMap((resource) => {
                      const ref = refOf(resource);
                      const value: Json | undefined =
                        ref === undefined
                          ? undefined
                          : byName(ref)?.stack === stack
                            ? { Ref: ref }
                            : { "Fn::ImportValue": `X:${ref}` };
                      const properties =
                        value === undefined
                          ? {}
                          : isAlarm(resource.name)
                            ? { properties: { AlarmActions: [value] } }
                            : { properties: { KmsMasterKeyId: value } };
                      return resource.type === "KeyFoldingQueue"
                        ? [
                            [
                              resource.name,
                              { type: "AWS::KMS::Key", path: `${resource.name}/Resource` },
                            ],
                            [
                              `${resource.name}Q`,
                              {
                                type: "AWS::SQS::Queue",
                                path: `${resource.name}/Q/Resource`,
                                ...properties,
                              },
                            ],
                          ]
                        : [
                            [
                              resource.name,
                              {
                                type: resource.type,
                                path: `${resource.name}/Resource`,
                                ...properties,
                              },
                            ],
                          ];
                    }),
                ),
                outputs: Object.fromEntries(
                  list
                    .filter((resource) => resource.stack === stack)
                    .map(({ name }) => [
                      name,
                      { Value: { Ref: name }, Export: { Name: `X:${name}` } },
                    ]),
                ),
              },
            ]),
          ),
        );
        const { model: text } = generate(input);
        const likec4 = await LikeC4.fromSource(text);
        try {
          expect(likec4.getErrors()).toEqual([]);
          const model = await likec4.computedModel();
          const view = (id: string) => model.findView(id);
          const nodes = (id: string, scope?: string) =>
            [...(view(id)?.nodes() ?? [])]
              .map((node) => node.id)
              .filter((node) => node !== scope && (scope !== undefined || node.includes(".")))
              .sort();
          const edges = (id: string) =>
            [...(view(id)?.edges() ?? [])]
              .map((edge) => `${edge.source.id}->${edge.target.id}`)
              .sort();
          // Each drawn relation, so that one merged into an edge between modules is seen too.
          const drawn = (id: string) =>
            [...(view(id)?.edges() ?? [])]
              .flatMap((edge) => [...edge.relationships()])
              .map((relation) => `${relation.source.id}->${relation.target.id}`)
              .sort();
          const touching = (relation: { from: string; to: string }) =>
            isKey(relation.from) || isKey(relation.to);
          const shown = relations.filter(({ from }) => !isAlarm(from));
          const withKeys = shown.filter(touching);
          const others = shown.filter((relation) => !touching(relation));
          const crossing = others
            .map(({ from, to }) => [byName(from)?.stack, byName(to)?.stack] as const)
            .filter(([from, to]) => from !== to) as (readonly [string, string])[];
          for (const stack of stacks) {
            const id = stacks.length === 1 ? "index" : toId(stack);
            const linked = crossing.flatMap(([from, to]) =>
              from === stack ? [toId(to)] : to === stack ? [toId(from)] : [],
            );
            expect(nodes(id, toId(stack))).toEqual(
              [
                ...new Set([
                  ...list
                    .filter(
                      ({ name, stack: own }) => own === stack && !isKey(name) && !isAlarm(name),
                    )
                    .map(({ name }) => at(name)),
                  ...linked,
                ]),
              ].sort(),
            );
            expect(drawn(id)).toEqual(
              others
                .filter(({ from, to }) => [byName(from)?.stack, byName(to)?.stack].includes(stack))
                .map(({ from, to }) => `${at(from)}->${at(to)}`)
                .sort(),
            );
          }
          if (stacks.length > 1)
            expect(edges("index")).toEqual(
              [...new Set(crossing.map(([from, to]) => `${toId(from)}->${toId(to)}`))].sort(),
            );
          const encryption = "encryption";
          expect(view(encryption) !== null).toBe(list.some(({ name }) => isKey(name)));
          expect([...(view(encryption)?.nodes() ?? [])].map((node) => node.id).sort()).toEqual(
            [
              ...new Set([
                ...list.filter(({ name }) => isKey(name)).map(({ name }) => at(name)),
                ...withKeys.flatMap(({ from, to }) => [at(from), at(to)]),
              ]),
            ].sort(),
          );
          expect(drawn(encryption)).toEqual(
            withKeys.map(({ from, to }) => `${at(from)}->${at(to)}`).sort(),
          );
          for (const { from, to } of relations.filter(touching))
            expect(text).toMatch(
              byName(from)?.stack === byName(to)?.stack
                ? new RegExp(`^ {4}${toId(from)} -\\[\\w+\\]-> ${toId(to)} \\{$`, "m")
                : new RegExp(`^ {2}${at(from)} -\\[\\w+\\]-> ${at(to)} \\{$`, "m"),
            );
        } finally {
          await likec4.dispose();
        }
      }),
      {
        numRuns,
        examples: [keyInAnotherStack, keyAsSource, keyToKeyInAnotherStackAndAnAlarmOnAKey],
      },
    );
  }, 120000);

  it("INV-29: each module's default view frames its shown elements by construct path, and leaves every element id, node and edge as it was", async () => {
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / 10);
    const names = ["A", "B", "C", "D", "E", "F"] as const;
    const listArb = fc.uniqueArray(
      fc.record({
        name: fc.constantFrom(...names),
        stack: fc.constantFrom("S", "T"),
        parents: fc.array(fc.constantFrom("G", "H", "2G"), { maxLength: 3 }),
        type: fc.constantFrom(
          "AWS::S3::Bucket",
          "AWS::S3::Bucket",
          "AWS::CloudWatch::Alarm",
          "AWS::KMS::Key",
        ),
        ref: fc.option(fc.constantFrom(...names), { nil: undefined }),
      }),
      { selector: (resource) => resource.name, minLength: 1, maxLength: 6 },
    );
    type List = typeof listArb extends fc.Arbitrary<infer T> ? T : never;
    type Resource = List[number];
    const bucket = (
      name: Resource["name"],
      parents: Resource["parents"],
      ref?: Resource["name"],
    ): Resource => ({
      name,
      stack: "S",
      parents,
      type: "AWS::S3::Bucket",
      ref,
    });
    const likeBleaEcsApp: [List] = [
      [
        bucket("A", ["G"], "C"),
        bucket("B", ["G"]),
        bucket("C", ["H", "G"]),
        bucket("D", ["H", "G"]),
        { ...bucket("E", ["H"]), type: "AWS::CloudWatch::Alarm", ref: "A" },
        { ...bucket("F", []), type: "AWS::KMS::Key", ref: undefined },
      ],
    ];
    const oneConstructHoldsAll: [List] = [
      [
        bucket("A", ["G", "H", "G"]),
        bucket("B", ["G", "H", "G"]),
        bucket("C", ["G", "G"]),
        bucket("D", ["G", "G"], "A"),
        { ...bucket("E", ["G"]), stack: "T", ref: "A" },
      ],
    ];
    const digitFirst: [List] = [[bucket("A", ["2G"]), bucket("B", ["H"]), bucket("C", ["H"])]];
    await fc.assert(
      fc.property(listArb, async (list) => {
        const stacks = [...new Set(list.map(({ stack }) => stack))].sort();
        const byName = (name: string) => list.find((other) => other.name === name);
        const property = (resource: List[number]): Record<string, Json> | undefined => {
          const target = resource.ref === undefined ? undefined : byName(resource.ref);
          if (target === undefined || target.name === resource.name) return undefined;
          const value: Json =
            target.stack === resource.stack
              ? { Ref: target.name }
              : { "Fn::ImportValue": `X:${target.name}` };
          if (resource.type === "AWS::CloudWatch::Alarm")
            return target.type === "AWS::CloudWatch::Alarm" ? undefined : { AlarmActions: [value] };
          if (resource.type !== "AWS::S3::Bucket") return undefined;
          if (target.type === "AWS::S3::Bucket")
            return { LoggingConfiguration: { DestinationBucketName: value } };
          return target.type === "AWS::KMS::Key"
            ? {
                BucketEncryption: {
                  ServerSideEncryptionConfiguration: [
                    { ServerSideEncryptionByDefault: { KMSMasterKeyID: value } },
                  ],
                },
              }
            : undefined;
        };
        const input = multiStackAssembly(
          Object.fromEntries(
            stacks.map((stack) => [
              stack,
              {
                resources: Object.fromEntries(
                  list
                    .filter((resource) => resource.stack === stack)
                    .map((resource) => {
                      const properties = property(resource);
                      return [
                        resource.name,
                        {
                          type: resource.type,
                          path: [...resource.parents, resource.name, "Resource"].join("/"),
                          ...(properties === undefined ? {} : { properties }),
                        },
                      ];
                    }),
                ),
                outputs: Object.fromEntries(
                  list
                    .filter((resource) => resource.stack === stack)
                    .map(({ name }) => [
                      name,
                      { Value: { Ref: name }, Export: { Name: `X:${name}` } },
                    ]),
                ),
              },
            ]),
          ),
        );
        const digitLed = ({ parents, name }: Resource) => /^[0-9]/.test(parents[0] ?? name);
        const crossesDigitLed = list.some((resource) => {
          const target = resource.ref === undefined ? undefined : byName(resource.ref);
          return (
            target !== undefined &&
            target.stack !== resource.stack &&
            property(resource) !== undefined &&
            (digitLed(resource) || digitLed(target))
          );
        });
        if (crossesDigitLed) {
          expect(() => generate(input)).toThrow(InputError);
          return;
        }
        const { model: text } = generate(input);
        // The same file with every frame and the `exclude <module>` that goes with them taken out.
        const unframed: string[] = [];
        let inFrame = false;
        for (const line of text.split("\n")) {
          if (/^ {4}group '/.test(line)) inFrame = true;
          else if (inFrame) inFrame = line !== "    }";
          else if (!/^ {4}exclude \w+$/.test(line)) unframed.push(line);
        }
        expect(text.slice(0, text.indexOf("\nviews {"))).toBe(
          unframed.join("\n").slice(0, text.indexOf("\nviews {")),
        );
        const framed = await LikeC4.fromSource(text);
        const plain = await LikeC4.fromSource(unframed.join("\n"));
        try {
          expect(framed.getErrors()).toEqual([]);
          expect(plain.getErrors()).toEqual([]);
          const framedModel = await framed.computedModel();
          const plainModel = await plain.computedModel();
          const defaultViews = new Map(
            stacks.map((stack) => [stacks.length === 1 ? "index" : toId(stack), stack]),
          );
          const viewIds = [...plainModel.views()].map((view) => view.id).sort();
          expect([...framedModel.views()].map((view) => view.id).sort()).toEqual(viewIds);
          for (const id of viewIds) {
            const stack = defaultViews.get(id);
            const own = stack === undefined ? undefined : toId(stack);
            const framedView = framedModel.findView(id)?.$view;
            const plainView = plainModel.findView(id)?.$view;
            const nodesOf = (view: typeof framedView) =>
              (view?.nodes ?? [])
                .filter((node) => node.kind !== "@group" && node.id !== own)
                .map((node) => node.id)
                .sort();
            const edgesOf = (view: typeof framedView) =>
              (view?.edges ?? [])
                .map((edge) => `${edge.source}->${edge.target}:${edge.relations.length}`)
                .sort();
            expect(nodesOf(framedView)).toEqual(nodesOf(plainView));
            expect(edgesOf(framedView)).toEqual(edgesOf(plainView));
            const nodes = new Map(
              (framedView?.nodes ?? []).map((node) => [node.id as string, node] as const),
            );
            if (stack === undefined || own === undefined) {
              expect([...nodes.values()].filter((node) => node.kind === "@group")).toEqual([]);
              continue;
            }
            const shown = list.filter(
              (resource) => resource.stack === stack && resource.type === "AWS::S3::Bucket",
            );
            const under = (resource: List[number], depth: number) =>
              shown.filter(
                (other) =>
                  other.parents.length >= depth &&
                  other.parents.slice(0, depth).join("/") ===
                    resource.parents.slice(0, depth).join("/"),
              ).length;
            // A construct with two or more shown elements is framed unless its frame would hold the
            // same elements as the stack or as the frame of the construct below it; its name then
            // goes in front of the next frame's title.
            const framesOf = (resource: List[number]) => {
              const titles: string[] = [];
              let pending: string[] = [];
              resource.parents.forEach((segment, index) => {
                const depth = index + 1;
                const count = under(resource, depth);
                pending.push(segment);
                if (
                  count >= 2 &&
                  count !== shown.length &&
                  !(depth < resource.parents.length && under(resource, depth + 1) === count)
                ) {
                  titles.push(pending.join("/"));
                  pending = [];
                }
              });
              return titles;
            };
            // LikeC4 does not resolve an id that starts with _ and a digit after a dot, which the
            // `include` of a frame needs, so a view with an element whose path starts with a digit
            // draws the module's box.
            const referable = !shown.some(digitLed);
            const anyFrame = referable && shown.some((resource) => framesOf(resource).length > 0);
            expect(nodes.has(own)).toBe(!anyFrame);
            for (const resource of shown) {
              const titles: string[] = [];
              for (
                let parent = nodes.get(
                  `${own}.${toId([...resource.parents, resource.name].join("/"))}`,
                )?.parent;
                parent !== null && parent !== undefined;
                parent = nodes.get(parent)?.parent
              ) {
                const node = nodes.get(parent);
                titles.unshift(node?.kind === "@group" ? `#${node.title}` : (node?.id as string));
              }
              expect(titles).toEqual(
                anyFrame ? [`#${stack}`, ...framesOf(resource).map((title) => `#${title}`)] : [own],
              );
            }
          }
        } finally {
          await framed.dispose();
          await plain.dispose();
        }
      }),
      { numRuns, examples: [likeBleaEcsApp, oneConstructHoldsAll, digitFirst] },
    );
  }, 120000);

  const ATTACH_TYPES = [
    "AWS::Lambda::Function",
    "AWS::SNS::Topic",
    "AWS::SNS::Subscription",
    "AWS::EC2::SecurityGroup",
    "AWS::EC2::VPC",
    "AWS::EC2::NetworkAcl",
    "AWS::EC2::VPCEndpoint",
    "AWS::ECS::Service",
    "AWS::ECS::Cluster",
    "AWS::ECS::TaskDefinition",
    "AWS::ApplicationAutoScaling::ScalableTarget",
    "AWS::WAFv2::WebACLAssociation",
    "AWS::KMS::Alias",
    "AWS::KMS::Key",
    "AWS::IAM::Role",
    "AWS::AutoScaling::AutoScalingGroup",
    "AWS::AutoScaling::LaunchConfiguration",
    "AWS::AutoScaling::ScalingPolicy",
    "AWS::EC2::LaunchTemplate",
    "AWS::EC2::KeyPair",
    "AWS::EC2::Instance",
    "AWS::ElasticLoadBalancingV2::LoadBalancer",
    "AWS::ElasticLoadBalancingV2::Listener",
    "AWS::ElasticLoadBalancingV2::TargetGroup",
    "AWS::CodeDeploy::DeploymentGroup",
    "AWS::RDS::DBCluster",
    "AWS::RDS::DBInstance",
    "AWS::RDS::DBClusterParameterGroup",
    "AWS::RDS::DBParameterGroup",
    "AWS::CloudFront::Distribution",
    "AWS::CloudFront::Function",
    "AWS::CloudFront::KeyValueStore",
    "AWS::WAFv2::WebACL",
    "AWS::WAFv2::RuleGroup",
    "AWS::WAFv2::IPSet",
    "AWS::FSx::FileSystem",
    "AWS::FSx::StorageVirtualMachine",
    "AWS::FSx::Volume",
    "AWS::FSx::S3AccessPointAttachment",
  ];
  const ATTACH_KEYS = [
    "TopicArn",
    "VpcId",
    "ResourceId",
    "TaskDefinition",
    "SecurityGroups",
    "ResourceArn",
    "TargetKeyId",
    "EcsParameters",
    "LaunchConfigurationName",
    "AutoScalingGroupName",
    "LaunchTemplateId",
    "KeyName",
    "TargetGroupArn",
    "DBClusterParameterGroupName",
    "DBParameterGroupName",
    "FunctionARN",
    "KeyValueStoreARN",
    "Arn",
    "FileSystemId",
    "StorageVirtualMachineId",
    "VolumeId",
    "Other",
  ];
  const asgChain = (shared: boolean) => [
    { type: "AWS::EC2::SecurityGroup", inside: undefined, refs: [{ key: "Other", to: 0 }] },
    {
      type: "AWS::AutoScaling::LaunchConfiguration",
      inside: undefined,
      refs: [{ key: "SecurityGroups", to: 0 }],
    },
    {
      type: "AWS::AutoScaling::AutoScalingGroup",
      inside: undefined,
      refs: [{ key: "LaunchConfigurationName", to: 1 }],
    },
    {
      type: shared ? "AWS::EC2::Instance" : "AWS::AutoScaling::ScalingPolicy",
      inside: undefined,
      refs: [shared ? { key: "SecurityGroups", to: 0 } : { key: "AutoScalingGroupName", to: 2 }],
    },
  ];
  /** An alias that names two keys stays, and is drawn → each key. */
  const aliasOfTwoKeys = [
    { type: "AWS::KMS::Key", inside: undefined, refs: [{ key: "Other", to: 0 }] },
    { type: "AWS::KMS::Key", inside: undefined, refs: [{ key: "Other", to: 1 }] },
    {
      type: "AWS::KMS::Alias",
      inside: undefined,
      refs: [
        { key: "TargetKeyId", to: 0 },
        { key: "TargetKeyId", to: 1 },
      ],
    },
  ];
  /** A key value store folds into its function, and on into the distribution unless two share it. */
  const functionOf = (distributions: number) => [
    { type: "AWS::CloudFront::KeyValueStore", inside: undefined, refs: [{ key: "Other", to: 0 }] },
    {
      type: "AWS::CloudFront::Function",
      inside: undefined,
      refs: [{ key: "KeyValueStoreARN", to: 0 }],
    },
    ...Array.from({ length: distributions }, () => ({
      type: "AWS::CloudFront::Distribution",
      inside: undefined,
      refs: [{ key: "FunctionARN", to: 1 }],
    })),
  ];
  /** Another type's `Arn` neither counts as a user of an IP set nor draws an arrow to it. */
  const arnOfOtherType = [
    { type: "AWS::WAFv2::IPSet", inside: undefined, refs: [{ key: "Other", to: 0 }] },
    { type: "AWS::Lambda::Function", inside: undefined, refs: [{ key: "Arn", to: 0 }] },
  ];
  const attachStackArb = fc.array(
    fc.record({
      type: fc.constantFrom(...ATTACH_TYPES),
      // Own construct, or a part inside an earlier resource's construct.
      inside: fc.oneof(
        { arbitrary: fc.constant(undefined), weight: 3 },
        { arbitrary: fc.nat(), weight: 1 },
      ),
      refs: fc.array(fc.record({ key: fc.constantFrom(...ATTACH_KEYS), to: fc.nat({ max: 3 }) }), {
        minLength: 1,
        maxLength: 4,
      }),
    }),
    { minLength: 3, maxLength: 10 },
  );

  type AttachSpec = (typeof attachStackArb extends fc.Arbitrary<infer T> ? T : never)[number];
  const attachResources = (specs: readonly AttachSpec[]): Record<string, TestResource> => {
    const resources: Record<string, TestResource> = {};
    specs.forEach((spec, i) => {
      const host = spec.inside === undefined || i === 0 ? i : spec.inside % i;
      resources[`R${i}`] = {
        type: spec.type,
        path: host === i ? `E${i}/Resource` : `E${host}/Part${i}`,
        properties: Object.fromEntries(
          [...new Set(spec.refs.map(({ key }) => key))].map((key) => {
            const [first, ...rest] = spec.refs
              .filter((ref) => ref.key === key)
              .map(({ to }) => ({ Ref: `R${to % specs.length}` }));
            // A target that runs the first task with the rest as its security groups.
            return key === "EcsParameters"
              ? [
                  key,
                  {
                    TaskDefinitionArn: first as Json,
                    NetworkConfiguration: { AwsVpcConfiguration: { SecurityGroups: rest } },
                  },
                ]
              : [key, [first as Json, ...rest]];
          }),
        ),
      };
    });
    return resources;
  };

  it("INV-19, INV-27 and INV-35: each accessory folds into its one owner or where that owner folds, never splitting or dropping an element; an ECS target's settings count as used by the task definition it runs; a security group or launch template that stays is used by each user's element", async () => {
    await fc.assert(
      fc.property(attachStackArb, (specs) => {
        const resources = attachResources(specs);
        const { template, before, after, uses } = attachOnly(assembly(resources));
        const typeOf = (id: string) => resources[id]?.type as string;
        const refs = template.resources.flatMap((resource) =>
          Object.entries(resource.properties).flatMap(([key, value]) => {
            const from = resource.logicalId;
            if (key !== "EcsParameters")
              return referencedIds(value).map((to) => ({ from, key, to }));
            // The task definition uses the target's security groups.
            const [task, ...groups] = referencedIds(value);
            return [
              { from, key: "TaskDefinitionArn", to: task as string },
              ...groups.map((to) => ({ from: task as string, key: "SecurityGroups", to })),
            ];
          }),
        );
        const idsOf = (path: string) =>
          [...before.absorbedBy].filter(([, owner]) => owner === path).map(([id]) => id);
        const isOwner = (rule: AttachRule, element: (typeof before.elements)[number]) =>
          rule.owners.some((pattern) => matches(pattern, element.primaryType));
        // Users: anything naming the accessory through an `incoming` property, and owner-typed
        // elements the accessory names through an `outgoing` property.
        type Original = (typeof before.elements)[number];
        const elementAt = new Map<string, Original>(before.elements.map((e) => [e.path, e]));
        // Users: anything naming the accessory through an `incoming` property, and owner-typed
        // elements the accessory names through an `outgoing` property.
        const counts = (rule: AttachRule, from: string) =>
          rule.incomingFrom?.some((pattern) => matches(pattern, typeOf(from))) ?? true;
        const usersOf = (accessory: Original, rule: AttachRule) => {
          const mine = new Set(idsOf(accessory.path));
          return before.elements.filter((other) => {
            if (other === accessory) return false;
            const theirs = new Set(idsOf(other.path));
            return refs.some(
              (ref) =>
                (rule.incoming?.includes(ref.key) === true &&
                  counts(rule, ref.from) &&
                  theirs.has(ref.from) &&
                  mine.has(ref.to)) ||
                (rule.outgoing?.includes(ref.key) === true &&
                  isOwner(rule, other) &&
                  mine.has(ref.from) &&
                  theirs.has(ref.to)),
            );
          });
        };
        const ruled = before.elements.flatMap((accessory) => {
          const rule = attachRuleOf(accessory.primaryType);
          const only = rule?.foldsOnlyWith;
          if (
            rule === undefined ||
            (only !== undefined &&
              !accessory.cfnTypes.every((type) => isAuxiliary(type) || only.includes(type)))
          )
            return [];
          return [{ accessory, rule, users: usersOf(accessory, rule) }];
        });
        // Users count at the element they end up in; repeat until nothing more folds. An
        // accessory whose owners lead into a cycle stays.
        let finalOwners = new Map<string, string>();
        for (;;) {
          const current = finalOwners;
          const direct = new Map<string, string>();
          for (const { accessory, rule, users } of ruled) {
            const ends = new Set(users.map((user) => current.get(user.path) ?? user.path));
            ends.delete(accessory.path);
            const [only, ...more] = ends;
            if (
              only !== undefined &&
              more.length === 0 &&
              isOwner(rule, elementAt.get(only) as Original)
            )
              direct.set(accessory.path, only);
          }
          const next = new Map<string, string>();
          for (const start of direct.keys()) {
            const path: string[] = [start];
            let at = direct.get(start) as string;
            while (direct.has(at) && !path.includes(at)) {
              path.push(at);
              at = direct.get(at) as string;
            }
            if (!direct.has(at)) next.set(start, at);
          }
          finalOwners = next;
          if (JSON.stringify([...next]) === JSON.stringify([...current])) break;
        }
        const ownerAfterAttach = (element: Original) =>
          finalOwners.get(element.path) ?? element.path;

        for (const element of before.elements) {
          const targets = new Set(idsOf(element.path).map((id) => after.absorbedBy.get(id)));
          expect(targets.size).toBe(1);
          const [target] = [...targets];
          expect(target).toBe(ownerAfterAttach(element));
        }
        for (const element of after.elements) {
          const original = before.elements.find((each) => each.path === element.path);
          expect(original).toBeDefined();
          expect({ ...element, cfnTypes: [] }).toEqual({ ...original, cfnTypes: [] });
          const absorbed = [...after.absorbedBy]
            .filter(([, owner]) => owner === element.path)
            .map(([id]) => typeOf(id));
          expect(element.cfnTypes).toEqual([...new Set(absorbed)].sort());
        }
        expect(new Set(after.absorbedBy.values())).toEqual(
          new Set(after.elements.map((element) => element.path)),
        );
        // A drawn accessory that stays: each user naming it → it, and it → each owner it names.
        const expected = ruled.flatMap(({ accessory, rule: found }) => {
          if (found.drawUsers !== true || ownerAfterAttach(accessory) !== accessory.path) return [];
          const names = (
            from: string,
            to: string,
            keys: readonly string[] | undefined,
            counted: (id: string) => boolean = () => true,
          ) =>
            refs.some(
              (ref) =>
                keys?.includes(ref.key) === true &&
                counted(ref.from) &&
                idsOf(from).includes(ref.from) &&
                new Set(idsOf(to)).has(ref.to),
            );
          const users = before.elements.filter(
            (other) =>
              other !== accessory &&
              names(other.path, accessory.path, found.incoming, (id) => counts(found, id)),
          );
          const owners = before.elements.filter(
            (other) =>
              other !== accessory &&
              isOwner(found, other) &&
              names(accessory.path, other.path, found.outgoing),
          );
          return [
            ...new Set([
              ...users.map((user) => `${ownerAfterAttach(user)} -> ${accessory.path}`),
              ...owners.map((owner) => `${accessory.path} -> ${ownerAfterAttach(owner)}`),
            ]),
          ].filter((edge) => edge !== `${accessory.path} -> ${accessory.path}`);
        });
        expect(uses.map(({ from, to }) => `${from} -> ${to}`).sort()).toEqual(expected.sort());
        for (const edge of uses) {
          expect([edge.kind, edge.via, edge.confidence]).toEqual(["uses", "ref", "high"]);
          expect(edge.evidence.length).toBeGreaterThan(0);
          // Evidence names a resource of the `from` end whose own properties name the `to` end.
          const mine = new Set(
            [...after.absorbedBy].filter(([, owner]) => owner === edge.to).map(([id]) => id),
          );
          for (const line of edge.evidence) {
            const [id, type] = line.split(": ");
            expect(type).toBe(typeOf(id as string));
            const named = template.resources.find((resource) => resource.logicalId === id);
            expect(referencedIds(named?.properties ?? {}).some((to) => mine.has(to))).toBe(true);
          }
        }
      }),
      {
        examples: [
          [asgChain(false)],
          [asgChain(true)],
          [aliasOfTwoKeys],
          [functionOf(1)],
          [functionOf(2)],
          [arnOfOtherType],
        ],
      },
    );
  });
  const sgRuleArb = fc.record({
    form: fc.constantFrom("ingress", "egress", "inlineIn", "inlineOut", "cidr", "prefix"),
    group: fc.nat({ max: 2 }),
    peer: fc.nat({ max: 2 }),
    defaultSg: fc.constantFrom(undefined, "peer", "group"),
  });
  const sgStackArb = fc.record({
    serviceGroups: fc.array(fc.option(fc.nat({ max: 2 }), { nil: undefined }), { maxLength: 4 }),
    rules: fc.array(sgRuleArb, { maxLength: 6 }),
  });

  it("INV-50: an accessory folds only where every Stage folds it into the same element, so no element is drawn both as its own box and folded into another", async () => {
    const masksArb = fc.array(
      fc.array(fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), {
        minLength: 10,
        maxLength: 10,
      }),
      { minLength: 2, maxLength: 3 },
    );
    const oneUserInS0TwoInS1: [AttachSpec[], boolean[][][]] = [
      [
        { type: "AWS::EC2::SecurityGroup", inside: undefined, refs: [{ key: "Other", to: 0 }] },
        {
          type: "AWS::Lambda::Function",
          inside: undefined,
          refs: [{ key: "SecurityGroups", to: 0 }],
        },
        {
          type: "AWS::Lambda::Function",
          inside: undefined,
          refs: [{ key: "SecurityGroups", to: 0 }],
        },
      ],
      [
        [[true], [true], [false]],
        [[true], [true], [true]],
      ],
    ];
    await fc.assert(
      fc.property(attachStackArb, masksArb, (specs, masks) => {
        const stages = Object.fromEntries(
          masks.map((mask, stage): [string, Record<string, TestStack>] => [
            `S${stage}`,
            {
              App: {
                resources: attachResources(
                  specs.map((spec, i) => ({
                    ...spec,
                    refs: spec.refs.filter((_, j) => mask[i]?.[j] !== false),
                  })),
                ),
              },
            },
          ]),
        );
        const index = explainIndexOf(stagedAssembly(stages));
        const elements = new Set(index.elements.map(({ path }) => path));
        const fates = new Map<string, Set<string>>();
        for (const { logicalPath, logicalId, fate } of index.resources) {
          if (fate.drawn === "element" && fate.attachedFrom !== undefined)
            expect(elements.has(fate.attachedFrom.path)).toBe(false);
          const key = `${logicalPath} ${logicalId}`;
          fates.set(key, (fates.get(key) ?? new Set()).add(JSON.stringify(fate)));
        }
        for (const seen of fates.values()) expect(seen.size).toBe(1);
      }),
      { examples: [oneUserInS0TwoInS1] },
    );
  });

  it("INV-40: parts beside their parent or in a nested stack, naming it by its required id property, draw byte for byte the same as parts inside the parent's construct", async () => {
    const specArb = fc.constantFrom(...PART_RULES).chain((rule) =>
      fc.record({
        rule: fc.constant(rule),
        parent: fc.constantFrom(...rule.parents),
        parts: fc.array(
          fc.record({
            type: fc.constantFrom(...rule.parts),
            place: fc.constantFrom("inside", "beside", "nested"),
            toFunction: fc.boolean(),
            role: fc.boolean(),
            domainMapping: fc.boolean(),
            byAttribute: fc.boolean(),
          }),
          { minLength: 1, maxLength: 6 },
        ),
      }),
    );
    await fc.assert(
      fc.property(specArb, ({ rule, parent, parts }) => {
        const draw = (spread: boolean) => {
          const resources: Record<string, TestResource> = {
            Parent: { type: parent, path: "Api/Resource" },
            Fn: { type: "AWS::Lambda::Function", path: "Handler/Resource" },
          };
          const nested: Record<string, TestResource> = {};
          parts.forEach((part, i) => {
            const inNested = spread && part.place === "nested";
            const at = !spread || part.place === "inside" ? `Api/Part${i}` : `Part${i}`;
            const parentRef = inNested
              ? { Ref: "ParentRef" }
              : part.byAttribute
                ? { "Fn::GetAtt": ["Parent", rule.parentId] }
                : { Ref: "Parent" };
            const fnArn = inNested ? { Ref: "FnArn" } : { "Fn::GetAtt": ["Fn", "Arn"] };
            const into = inNested ? nested : resources;
            into[`P${i}`] = {
              type: part.type,
              path: `${at}/Resource`,
              properties: {
                [rule.parentId]: parentRef,
                ...(part.toFunction ? { IntegrationUri: fnArn, Integration: { Uri: fnArn } } : {}),
              },
            };
            if (part.role) into[`R${i}`] = { type: "AWS::IAM::Role", path: `${at}/Role/Resource` };
            if (part.domainMapping && rule.domainMappings.length > 0)
              into[`M${i}`] = {
                type: rule.domainMappings[0] as string,
                path: `${at}/Mapping/Resource`,
                properties: { [rule.parentId]: parentRef, DomainName: "api.example.com" },
              };
          });
          return generate(
            multiStackAssembly({
              S: {
                resources,
                ...(Object.keys(nested).length === 0
                  ? {}
                  : {
                      nested: {
                        Routes: {
                          parameters: {
                            ParentRef: { Ref: "Parent" },
                            FnArn: { "Fn::GetAtt": ["Fn", "Arn"] },
                          },
                          resources: nested,
                        },
                      },
                    }),
              },
            }),
          );
        };
        expect(draw(true)).toEqual(draw(false));
      }),
    );
  });

  it("INV-19: VPC endpoints beside their VPC or in a nested stack, with their own security group, a shared one or none, draw byte for byte the same as endpoints inside the VPC's construct", async () => {
    const endpointArb = fc.record({
      place: fc.constantFrom("inside", "beside", "nested"),
      type: fc.oneof(
        fc.constant({ form: "Gateway" as const }),
        fc.record({
          form: fc.constant("Interface" as const),
          group: fc.constantFrom("own", "shared", "none"),
          fromFunction: fc.boolean(),
          subnets: fc.subarray([...TIER_NAMES]),
        }),
      ),
    });
    const groupId = (id: string): Json => ({ "Fn::GetAtt": [id, "GroupId"] });
    await fc.assert(
      fc.property(
        fc.array(endpointArb, { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        (endpoints, functionShares) => {
          const parameters: Record<string, Json> = {
            VpcRef: ref("Vpc"),
            SharedSgId: groupId("SharedSg"),
            FnSgId: groupId("FnSg"),
            ...Object.fromEntries(
              TIER_NAMES.flatMap((tier) => [
                [`${tier}SubnetRef`, ref(`${tier}Subnet`)],
                [`${tier}TableRef`, ref(`${tier}Table`)],
              ]),
            ),
          };
          const draw = (spread: boolean) => {
            const resources: Record<string, TestResource> = {
              ...vpcResources(),
              SharedSg: {
                type: "AWS::EC2::SecurityGroup",
                path: "SharedSg/Resource",
                properties: { VpcId: ref("Vpc") },
              },
              FnSg: {
                type: "AWS::EC2::SecurityGroup",
                path: "Fn/SecurityGroup/Resource",
                properties: { VpcId: ref("Vpc") },
              },
              Fn: {
                type: "AWS::Lambda::Function",
                path: "Fn/Resource",
                properties: {
                  VpcConfig: {
                    SubnetIds: [ref("privateSubnet")],
                    SecurityGroupIds: [
                      groupId("FnSg"),
                      ...(functionShares ? [groupId("SharedSg")] : []),
                    ],
                  },
                },
              },
            };
            const nested: Record<string, TestResource> = {};
            endpoints.forEach(({ place, type }, i) => {
              const inNested = spread && place === "nested";
              const at = !spread || place === "inside" ? `Vpc/Endpoint${i}` : `Endpoint${i}`;
              const outer = (parameter: string) =>
                inNested ? ref(parameter) : (parameters[parameter] as Json);
              const into = inNested ? nested : resources;
              into[`E${i}`] = {
                type: "AWS::EC2::VPCEndpoint",
                path: `${at}/Resource`,
                properties: {
                  VpcId: outer("VpcRef"),
                  VpcEndpointType: type.form,
                  ...(type.form === "Gateway"
                    ? { RouteTableIds: TIER_NAMES.map((tier) => outer(`${tier}TableRef`)) }
                    : {
                        SubnetIds: type.subnets.map((tier) => outer(`${tier}SubnetRef`)),
                        ...(type.group === "none"
                          ? {}
                          : {
                              SecurityGroupIds: [
                                type.group === "own" ? groupId(`Sg${i}`) : outer("SharedSgId"),
                              ],
                            }),
                      }),
                },
              };
              if (type.form !== "Interface" || type.group !== "own") return;
              into[`Sg${i}`] = {
                type: "AWS::EC2::SecurityGroup",
                path: `${at}/SecurityGroup/Resource`,
                properties: { VpcId: outer("VpcRef") },
              };
              if (type.fromFunction)
                into[`In${i}`] = {
                  type: "AWS::EC2::SecurityGroupIngress",
                  path: `${at}/SecurityGroup/from Fn`,
                  properties: {
                    GroupId: groupId(`Sg${i}`),
                    SourceSecurityGroupId: outer("FnSgId"),
                    IpProtocol: "tcp",
                    FromPort: 443,
                    ToPort: 443,
                  },
                };
            });
            return generate(
              multiStackAssembly({
                S: {
                  resources,
                  ...(Object.keys(nested).length === 0
                    ? {}
                    : { nested: { Endpoints: { parameters, resources: nested } } }),
                },
              }),
            );
          };
          expect(draw(true)).toEqual(draw(false));
        },
      ),
    );
  });

  it("INV-44: a target group, a database's parameter or option group, or a CloudFront or WAF setting that exactly one owner names draws byte for byte as inside the owner's construct, and one that two owners, another stack's owner or a traffic swap name stays its own element", async () => {
    const ref = (id: string): Json => ({ Ref: id });
    const families = [
      {
        accessory: "AWS::ElasticLoadBalancingV2::TargetGroup",
        owner: "AWS::ElasticLoadBalancingV2::LoadBalancer",
        user: (owner: string, target: Json): Record<string, TestResource> => ({
          [owner]: { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", path: `${owner}/Resource` },
          [`${owner}Listener`]: {
            type: "AWS::ElasticLoadBalancingV2::Listener",
            path: `${owner}/Listener/Resource`,
            properties: {
              LoadBalancerArn: ref(owner),
              DefaultActions: [{ Type: "forward", TargetGroupArn: target }],
            },
          },
        }),
        registrations: (swap: "none" | "codedeploy" | "ecs"): Record<string, TestResource> => ({
          Green: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Green/Resource" },
          Service: {
            type: "AWS::ECS::Service",
            path: "Service/Resource",
            properties: {
              LoadBalancers: [
                {
                  TargetGroupArn: ref("Group"),
                  ...(swap === "ecs"
                    ? { AdvancedConfiguration: { AlternateTargetGroupArn: ref("Green") } }
                    : {}),
                },
              ],
            },
          },
          ...(swap === "codedeploy"
            ? {
                Deploy: {
                  type: "AWS::CodeDeploy::DeploymentGroup",
                  path: "Deploy/Resource",
                  properties: {
                    LoadBalancerInfo: {
                      TargetGroupPairInfoList: [
                        {
                          TargetGroups: [{ Name: { "Fn::GetAtt": ["Group", "TargetGroupName"] } }],
                        },
                      ],
                    },
                  },
                },
              }
            : {}),
        }),
      },
      ...(
        [
          [
            "AWS::RDS::DBClusterParameterGroup",
            "AWS::RDS::DBCluster",
            "DBClusterParameterGroupName",
          ],
          ["AWS::RDS::DBParameterGroup", "AWS::RDS::DBInstance", "DBParameterGroupName"],
          ["AWS::RDS::OptionGroup", "AWS::RDS::DBInstance", "OptionGroupName"],
          [
            "AWS::Neptune::DBClusterParameterGroup",
            "AWS::Neptune::DBCluster",
            "DBClusterParameterGroupName",
          ],
          ["AWS::Neptune::DBParameterGroup", "AWS::Neptune::DBInstance", "DBParameterGroupName"],
          [
            "AWS::DocDB::DBClusterParameterGroup",
            "AWS::DocDB::DBCluster",
            "DBClusterParameterGroupName",
          ],
        ] as const
      ).map(([accessory, owner, key]) => ({
        accessory,
        owner,
        user: (name: string, target: Json): Record<string, TestResource> => ({
          [`${name}Db`]: { type: owner, path: `${name}/Resource`, properties: { [key]: target } },
        }),
        registrations: (): Record<string, TestResource> => ({}),
      })),
      ...(
        [
          ["CloudFront::Function", "CloudFront::Distribution", "FunctionARN"],
          ["CloudFront::OriginAccessControl", "CloudFront::Distribution", "OriginAccessControlId"],
          [
            "CloudFront::ResponseHeadersPolicy",
            "CloudFront::Distribution",
            "ResponseHeadersPolicyId",
          ],
          ["CloudFront::CachePolicy", "CloudFront::Distribution", "CachePolicyId"],
          ["CloudFront::OriginRequestPolicy", "CloudFront::Distribution", "OriginRequestPolicyId"],
          ["CloudFront::KeyGroup", "CloudFront::Distribution", "TrustedKeyGroups"],
          ["CloudFront::KeyValueStore", "CloudFront::Function", "KeyValueStoreARN"],
          ["CloudFront::PublicKey", "CloudFront::KeyGroup", "Items"],
          ["WAFv2::IPSet", "WAFv2::WebACL", "Arn"],
          ["WAFv2::IPSet", "WAFv2::RuleGroup", "Arn"],
          ["WAFv2::RegexPatternSet", "WAFv2::WebACL", "Arn"],
          ["WAFv2::RegexPatternSet", "WAFv2::RuleGroup", "Arn"],
          ["WAFv2::RuleGroup", "WAFv2::WebACL", "Arn"],
        ] as const
      ).map(([accessory, owner, key]) => ({
        accessory: `AWS::${accessory}`,
        owner: `AWS::${owner}`,
        user: (name: string, target: Json): Record<string, TestResource> => ({
          [`${name}Owner`]: {
            type: `AWS::${owner}`,
            path: `${name}/Resource`,
            properties: { Nested: [{ Deeper: { [key]: target } }] },
          },
        }),
        registrations: (): Record<string, TestResource> => ({}),
      })),
    ];
    const specArb = fc.record({
      family: fc.constantFrom(...families),
      users: fc.integer({ min: 0, max: 3 }),
      swap: fc.constantFrom("none" as const, "codedeploy" as const, "ecs" as const),
      elsewhere: fc.boolean(),
      // Another stack U exports the same name: beside S (INV-16, the import names nothing) or
      // outside the Stage of S and T (INV-21, the import still names S's export).
      rival: fc.constantFrom("none" as const, "beside" as const, "outside" as const),
    });
    await fc.assert(
      fc.property(specArb, ({ family, users, swap, elsewhere, rival }) => {
        const draw = (inside: boolean) => {
          const resources: Record<string, TestResource> = {
            Group: { type: family.accessory, path: inside ? "A/Group/Resource" : "Group/Resource" },
            ...family.registrations(swap),
          };
          for (const name of ["A", "B", "C"].slice(0, users))
            Object.assign(resources, family.user(name, ref("Group")));
          const exportGroup = { Group: { Value: ref("Group"), Export: { Name: "S:Group" } } };
          const stacks: Record<string, TestStack> = {
            S: { resources, outputs: exportGroup },
            T: {
              resources: elsewhere ? family.user("D", { "Fn::ImportValue": "S:Group" }) : {},
            },
          };
          const u: TestStack = {
            resources: { Group: { type: family.accessory, path: "Group/Resource" } },
            outputs: exportGroup,
          };
          return generate(
            stagedAssembly(
              rival === "none"
                ? { "": stacks }
                : rival === "beside"
                  ? { "": { ...stacks, U: u } }
                  : { P: stacks, "": { U: u } },
            ),
          );
        };
        const swapped = swap !== "none" && family.accessory.includes("TargetGroup");
        const imported = elsewhere && rival !== "beside";
        const beside = draw(false);
        if (users === 1 && !swapped && !imported) expect(beside).toEqual(draw(true));
        else expect(beside.model).toContain("cdkPath 'S/Group'");
      }),
    );
  });

  it("INV-24: SG-to-SG rules connect the source group's element → the opened group's element with medium confidence; CIDR, prefix list and non-SG peers make nothing", async () => {
    await fc.assert(
      fc.property(sgStackArb, ({ serviceGroups, rules }) => {
        const groupId = (i: number): Json => ({ "Fn::GetAtt": [`Sg${i}`, "GroupId"] });
        const inline: Record<string, Json[]>[] = [{}, {}, {}];
        const resources: Record<string, TestResource> = {
          Vpc: { type: "AWS::EC2::VPC", path: "Vpc/Resource" },
        };
        serviceGroups.forEach((group, j) => {
          resources[`Svc${j}`] = {
            type: "AWS::ECS::Service",
            path: `Svc${j}/Resource`,
            properties:
              group === undefined
                ? {}
                : {
                    NetworkConfiguration: {
                      AwsvpcConfiguration: { SecurityGroups: [groupId(group)] },
                    },
                  },
          };
        });
        const expected: (readonly [number, number, string])[] = [];
        const defaultSgId: Json = { "Fn::GetAtt": ["Vpc", "DefaultSecurityGroup"] };
        rules.forEach(({ form, group, peer, defaultSg }, r) => {
          const id = `Rule${r}`;
          const path = `Sg${group}/Rule${r}`;
          const inlineForm = form === "inlineIn" || form === "inlineOut";
          const peerId =
            defaultSg === "peer" || (inlineForm && defaultSg !== undefined)
              ? defaultSgId
              : groupId(peer);
          const ownId = defaultSg === "group" && !inlineForm ? defaultSgId : groupId(group);
          const expectRule = (...rule: readonly [number, number, string]) => {
            if (defaultSg === undefined) expected.push(rule);
          };
          const ingress = (source: Record<string, Json>) => {
            resources[id] = {
              type: "AWS::EC2::SecurityGroupIngress",
              path,
              properties: { GroupId: ownId, IpProtocol: "tcp", ...source },
            };
          };
          const push = (key: string, rule: Json) => {
            (inline[group] as Record<string, Json[]>)[key] = [
              ...((inline[group] as Record<string, Json[]>)[key] ?? []),
              rule,
            ];
          };
          if (form === "ingress") {
            ingress({ SourceSecurityGroupId: peerId });
            expectRule(peer, group, id);
          } else if (form === "egress") {
            resources[id] = {
              type: "AWS::EC2::SecurityGroupEgress",
              path,
              properties: { GroupId: ownId, DestinationSecurityGroupId: peerId },
            };
            expectRule(group, peer, id);
          } else if (form === "inlineIn") {
            push("SecurityGroupIngress", {
              SourceSecurityGroupId: peerId,
              IpProtocol: "tcp",
            });
            expectRule(peer, group, `Sg${group}`);
          } else if (form === "inlineOut") {
            push("SecurityGroupEgress", {
              DestinationSecurityGroupId: peerId,
              IpProtocol: "tcp",
            });
            expectRule(group, peer, `Sg${group}`);
          } else if (form === "cidr") ingress({ CidrIp: "10.0.0.0/16" });
          else ingress({ SourcePrefixListId: "pl-1234" });
        });
        for (const i of [0, 1, 2])
          resources[`Sg${i}`] = {
            type: "AWS::EC2::SecurityGroup",
            path: `Sg${i}/Resource`,
            properties: inline[i] as Record<string, Json[]>,
          };

        const { template, after } = attachOnly(assembly(resources));
        const { edges, warnings } = inferNetwork(template, after.absorbedBy);

        const elementOf = (i: number) => {
          const users = serviceGroups.flatMap((group, j) => (group === i ? [`Svc${j}`] : []));
          return users.length === 1 ? (users[0] as string) : `Sg${i}`;
        };
        const want = new Map<string, Set<string>>();
        for (const [from, to, id] of expected) {
          if (elementOf(from) === elementOf(to)) continue;
          const key = JSON.stringify([elementOf(from), elementOf(to)]);
          want.set(key, (want.get(key) ?? new Set()).add(`${id}: ${resources[id]?.type}`));
        }
        expect(warnings).toEqual([]);
        expect(new Map(edges.map((edge) => [JSON.stringify([edge.from, edge.to]), edge]))).toEqual(
          new Map(
            [...want].map(([key, evidence]) => {
              const [from, to] = JSON.parse(key) as [string, string];
              return [
                key,
                {
                  from,
                  to,
                  kind: "connect",
                  via: "security-group",
                  confidence: "medium",
                  evidence: [...evidence].sort(),
                },
              ];
            }),
          ),
        );
        expect(edges).toHaveLength(want.size);
      }),
    );
  });

  const titleStackArb = fc.record({
    base: fc.constantFrom("App", "cross-region-stack", "Data"),
    account: fc.boolean(),
    name: fc.constantFrom(undefined, "-support-us-east-1", "-123456789012", "-other"),
    staged: fc.boolean(),
  });

  it("INV-31: a module whose construct id holds an account ID takes its stack name as its title when that name holds none and the stack is outside a Stage; ids and the rest of the output stay as without the name", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(titleStackArb, {
          minLength: 1,
          maxLength: 3,
          selector: ({ base, account }) => `${base}${account}`,
        }),
        (specs) => {
          const stages: Record<string, Record<string, TestStack>> = { "": {}, Dev: {} };
          const unnamed: Record<string, Record<string, TestStack>> = { "": {}, Dev: {} };
          const titles = new Map<string, string>();
          for (const { base, account, name: suffix, staged } of specs) {
            // Stack names are unique in an account and region.
            const name = suffix === undefined ? undefined : `Dev-${base}${suffix}`;
            const id = account ? `${base}-123456789012:us-east-1` : base;
            const resources = { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } };
            const stage = staged ? "Dev" : "";
            (stages[stage] as Record<string, TestStack>)[id] = {
              resources,
              ...(name === undefined ? {} : { stackName: name }),
            };
            (unnamed[stage] as Record<string, TestStack>)[id] = { resources };
            const masked = id.replace("123456789012", "************");
            const named = account && !staged && name !== undefined && !/\d{12}/.test(name);
            titles.set(masked, named ? (name as string) : masked);
          }
          const prune = (all: Record<string, Record<string, TestStack>>) =>
            Object.fromEntries(
              Object.entries(all).filter(([, stacks]) => Object.keys(stacks).length > 0),
            );
          const model = generate(stagedAssembly(prune(stages))).model;
          const plain = generate(stagedAssembly(prune(unnamed))).model;
          const modules = [...model.matchAll(/^ {2}(\S+) = module '([^']*)' \{$/gm)];
          const plainModules = [...plain.matchAll(/^ {2}(\S+) = module '([^']*)' \{$/gm)];
          expect(modules.map(([, id]) => id)).toEqual(plainModules.map(([, id]) => id));
          expect(new Set(modules.map(([, , title]) => title))).toEqual(new Set(titles.values()));
          expect(model).not.toMatch(/\d{12}/);
          let restored = model;
          for (const [masked, title] of titles)
            if (title !== masked) restored = restored.replaceAll(`'${title}'`, `'${masked}'`);
          expect(logicalPart(restored)).toBe(logicalPart(plain));
        },
      ),
    );
  });

  const aliasUseArb = fc.record({
    form: fc.constantFrom("bare", "arn", "join", "sub"),
    alias: fc.nat({ max: 2 }),
    by: fc.constantFrom("queue", "bucket", "policy"),
  });

  it("INV-32: a value naming a KMS alias of the template, alone or in an alias ARN of literals and pseudo parameters, gives the same model and warnings as a reference to the alias's key", async () => {
    const aliasValue = (form: string, name: string): Json =>
      form === "bare"
        ? name
        : form === "arn"
          ? `arn:aws:kms:us-east-1:123456789012:${name}`
          : form === "join"
            ? {
                "Fn::Join": [
                  "",
                  [
                    "arn:",
                    { Ref: "AWS::Partition" },
                    ":kms:",
                    { Ref: "AWS::Region" },
                    `:123456789012:${name}`,
                  ],
                ],
              }
            : {
                "Fn::Sub": `arn:\${AWS::Partition}:kms:\${AWS::Region}:\${AWS::AccountId}:${name}`,
              };
    await fc.assert(
      fc.property(fc.array(aliasUseArb, { minLength: 1, maxLength: 5 }), (uses) => {
        const stackOf = (direct: boolean) => {
          const resources: Record<string, TestResource> = {
            Fn: {
              type: "AWS::Lambda::Function",
              path: "Fn/Resource",
              properties: { Role: getAtt("FnRole") },
            },
            FnRole: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
          };
          for (const k of [0, 1]) {
            resources[`Key${k}`] = { type: "AWS::KMS::Key", path: `Key${k}/Resource` };
            resources[`Alias${k}`] = {
              type: "AWS::KMS::Alias",
              path: `Alias${k}/Resource`,
              properties: { AliasName: `alias/key-${k}`, TargetKeyId: getAtt(`Key${k}`) },
            };
          }
          uses.forEach(({ form, alias, by }, g) => {
            // Alias 2 is not in the template, so its value stays a literal in both.
            const value =
              direct && alias < 2 ? getAtt(`Key${alias}`) : aliasValue(form, `alias/key-${alias}`);
            resources[`U${g}`] =
              by === "queue"
                ? {
                    type: "AWS::SQS::Queue",
                    path: `U${g}/Resource`,
                    properties: { KmsMasterKeyId: value },
                  }
                : by === "bucket"
                  ? {
                      type: "AWS::S3::Bucket",
                      path: `U${g}/Resource`,
                      properties: {
                        BucketEncryption: {
                          ServerSideEncryptionConfiguration: [
                            {
                              ServerSideEncryptionByDefault: {
                                KMSMasterKeyID: value,
                                SSEAlgorithm: "aws:kms",
                              },
                            },
                          ],
                        },
                      },
                    }
                  : {
                      type: "AWS::IAM::Policy",
                      path: `Fn/Role/U${g}/Resource`,
                      properties: {
                        Roles: [{ Ref: "FnRole" }],
                        PolicyDocument: {
                          Statement: [{ Effect: "Allow", Action: "kms:Decrypt", Resource: value }],
                        },
                      },
                    };
          });
          return assembly(resources);
        };
        const viaAlias = generate(stackOf(false));
        const viaKey = generate(stackOf(true));
        expect(viaAlias.model).toBe(viaKey.model);
        expect(viaAlias.warnings).toEqual(viaKey.warnings);
        expect(viaAlias.model).not.toMatch(/= resource 'Alias[01]'/);
        const unknown = uses.filter(({ alias }) => alias === 2).length;
        expect(
          viaAlias.warnings.filter((w) => w.includes("not in this stack")).length,
        ).toBeLessThanOrEqual(unknown);
        if (unknown < uses.length)
          expect(viaAlias.model).toMatch(/-\[(uses|read|write|manage)\]-> key\d/);
      }),
    );
  });
});
