import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { LikeC4 } from "likec4";
import { describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { loadAssembly } from "../src/cli/load.js";
import { parseTemplate, parseTree, stackLayout } from "../src/core/assembly.js";
import { emit, RESERVED_IDS, toId } from "../src/core/emit.js";
import { InputError } from "../src/core/errors.js";
import { extract } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";
import { inferIam } from "../src/core/infer-iam.js";
import { generate } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import { constructPath, isJsonObject } from "../src/core/ir.js";
import type { Json } from "../src/core/ir.js";
import { isAuxiliary } from "../src/core/registry.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

/** Rebuilds every object with its keys in a seed-dependent order; arrays keep their order. */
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

const isPrefix = (prefix: string, path: string) => path === prefix || path.startsWith(`${prefix}/`);

describe("generator invariants", () => {
  it("INV-6: same bytes across runs and under shuffled JSON key and resource order", () => {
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
    fc.assert(
      fc.property(fc.constantFrom(...inputs), fc.integer(), ({ input, golden }, seed) => {
        const shuffled: GenerateInput = {
          manifest: shuffleKeys(input.manifest, seed),
          tree: shuffleKeys(input.tree, seed + 1),
          template: shuffleKeys(input.template, seed + 2),
        };
        expect(generate(shuffled).model).toBe(golden);
      }),
    );
  });

  const segment = fc.constantFrom("A", "B", "Resource", "Default", "Svc");
  const type = fc.constantFrom(
    "AWS::Lambda::Function",
    "AWS::S3::Bucket",
    "AWS::SQS::Queue",
    "AWS::EC2::Subnet",
    "AWS::IAM::Role",
    "AWS::IAM::Policy",
    "AWS::Logs::LogGroup",
    "AWS::Lambda::Permission",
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

  it("INV-7: every non-auxiliary resource is absorbed into exactly one element", () => {
    fc.assert(
      fc.property(resourcesArb, (list) => {
        const resources = Object.fromEntries(
          list.map((r, i): [string, TestResource] => [`R${i}`, r]),
        );
        const input = assembly(resources);
        const folded = fold(
          extract(
            stackLayout(input.manifest),
            parseTree(input.tree),
            parseTemplate(input.template, "t"),
          ),
        );
        const paths = folded.elements.map((element) => element.path);
        expect(new Set(paths).size).toBe(paths.length);
        // Elements are leaves: none contains another.
        for (const a of paths)
          for (const b of paths) if (a !== b) expect(isPrefix(a, b)).toBe(false);
        const members = new Map<string, string[]>();
        list.forEach((resource, i) => {
          const owner = folded.absorbedBy.get(`R${i}`);
          if (owner === undefined) {
            expect(isAuxiliary(resource.type)).toBe(true);
            return;
          }
          expect(paths.filter((path) => path === owner)).toHaveLength(1);
          expect(isPrefix(owner, resource.path)).toBe(true);
          members.set(owner, [...(members.get(owner) ?? []), resource.type]);
        });
        for (const element of folded.elements) {
          const types = members.get(element.path) ?? [];
          expect(types.some((t) => !isAuxiliary(t))).toBe(true);
          expect(element.cfnTypes).toEqual([...new Set(types)].sort());
        }
        // A non-auxiliary resource is dropped never; an auxiliary one only without an element above it.
        list.forEach((resource, i) => {
          if (folded.absorbedBy.has(`R${i}`)) return;
          expect(paths.some((path) => isPrefix(path, resource.path))).toBe(false);
        });
      }),
    );
  });

  const word = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);
  const capital = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

  it("INV-8: ids that collide after normalization are an error, never numbered", () => {
    fc.assert(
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
              kind: "resource" as const,
              cfnTypes: ["AWS::SQS::Queue"],
            })),
            absorbedBy: new Map(),
          });
          const id = toId(slash);
          expect(id).toMatch(/^[A-Za-z0-9_]+$/);
          expect(id).not.toMatch(/^[0-9]/);
          expect(RESERVED_IDS.has(id)).toBe(false);
          expect(toId(other)).toBe(id);
          if (other === slash) expect(emit(elements([slash]), [])).toContain(` ${id} = resource `);
          else expect(() => emit(elements([slash, other]), [])).toThrow(InputError);
          expect(() => emit(elements([slash, `${slash}/Extra`]), [])).not.toThrow();
        },
      ),
    );
    // End to end: two real constructs that normalize to the same id stop generation.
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

  it("INV-9: every edge has evidence and confidence and points principal → target", () => {
    fc.assert(
      fc.property(fc.array(grantArb, { maxLength: 8 }), (grants) => {
        const resources: Record<string, TestResource> = {};
        targetTypes.forEach((t, i) => (resources[`T${i}`] = { type: t, path: `T${i}/Resource` }));
        // Target 4 is a function that principals may invoke.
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
        const input = assembly(resources);
        const template = parseTemplate(input.template, "t");
        const folded = fold(extract(stackLayout(input.manifest), parseTree(input.tree), template));
        const { edges } = inferIam(template, folded.absorbedBy);
        // Independent expectation: one edge per (principal function, target) with a resolvable grant.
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
        const text = emit(folded, edges);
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

  it("INV-9: every relationship in the fixture goldens carries via, confidence and evidence", async () => {
    for (const name of FIXTURE_NAMES) {
      const workspace = await LikeC4.fromWorkspace(join("fixtures", name, "expected"));
      try {
        const model = await workspace.computedModel();
        for (const relation of model.relationships()) {
          const metadata = relation.getMetadata();
          expect(metadata.via).toBe("iam");
          expect(metadata.confidence).toBe("high");
          expect([metadata.evidence].flat().length).toBeGreaterThan(0);
          expect(relation.source.kind).toMatch(/^(function|resource|service)$/);
        }
      } finally {
        await workspace.dispose();
      }
    }
  });
});
