import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { InputError } from "../src/core/errors.js";
import { extract } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";
import type { Element } from "../src/core/fold.js";
import { generate, parsed, rawAssembly } from "./support.js";
import type { RawAssembly, Spec } from "./support.js";

// Spec section 5, rule 3, written independently of the implementation.
const AUXILIARY = /^(AWS::IAM::|Custom::)|^AWS::(Logs::LogGroup|Lambda::Permission|CDK::Metadata)$/;

const typeArb = fc.constantFrom(
  "AWS::Lambda::Function",
  "AWS::S3::Bucket",
  "AWS::S3::BucketPolicy",
  "AWS::ECS::Service",
  "AWS::SSM::Parameter",
  "AWS::IAM::Role",
  "AWS::IAM::Policy",
  "AWS::Logs::LogGroup",
  "AWS::Lambda::Permission",
  "AWS::CDK::Metadata",
  "Custom::AutoDelete",
);
// Distinct ids that start with a capital never collide after normalization.
const idArb = fc.oneof(
  fc.constantFrom("Resource", "Default"),
  fc.stringMatching(/^[A-Z][a-z0-9]{0,5}$/),
);
const { spec: specArb } = fc.letrec<{ spec: Spec }>((tie) => ({
  spec: fc.dictionary(idArb, fc.oneof({ maxDepth: 4 }, typeArb, tie("spec")), { maxKeys: 4 }),
}));

type Gen = fc.GeneratorValue;
function permuted<T>(g: Gen, record: Record<string, T>, each: (value: T) => T): Record<string, T> {
  const keys = Object.keys(record);
  const order = g(fc.shuffledSubarray, keys, { minLength: keys.length, maxLength: keys.length });
  return Object.fromEntries(order.map((key) => [key, each(record[key]!)]));
}

interface TreeJson {
  children?: Record<string, TreeJson>;
}
function shuffledTree(g: Gen, node: TreeJson): TreeJson {
  return node.children === undefined
    ? node
    : { ...node, children: permuted(g, node.children, (child) => shuffledTree(g, child)) };
}
function shuffled(g: Gen, raw: RawAssembly): RawAssembly {
  const tree = raw.tree as { tree: TreeJson };
  return {
    ...raw,
    tree: { ...tree, tree: shuffledTree(g, tree.tree) },
    template: { Resources: permuted(g, raw.template.Resources, (resource) => resource) },
  };
}

function flatten(element: Element, prefix = ""): { id: string; element: Element }[] {
  const id = `${prefix}${element.name}`;
  return [
    { id, element },
    ...("children" in element ? element.children.flatMap((child) => flatten(child, `${id}.`)) : []),
  ];
}

describe("generator", () => {
  it("INV-6: output bytes do not depend on the key order of tree.json children or template Resources", () => {
    fc.assert(
      fc.property(specArb, fc.gen(), (spec, g) => {
        const raw = rawAssembly("Stack", spec);
        const expected = generate(raw);
        expect(generate(shuffled(g, raw))).toBe(expected);
        expect(expected).not.toMatch(/\r|\/tmp|\d{4}-\d{2}-\d{2}T/);
      }),
    );
  });

  it("INV-7: every non-auxiliary resource is in exactly one element, auxiliary ones in at most one, ids are unique", () => {
    fc.assert(
      fc.property(specArb, (spec) => {
        const raw = rawAssembly("Stack", spec);
        const elements = fold(extract(parsed(raw))).flatMap((module) => flatten(module));
        const ids = elements.map(({ id }) => id);
        expect(new Set(ids).size).toBe(ids.length);
        const absorbed = elements.flatMap(({ element }) =>
          "resources" in element ? element.resources.map((resource) => resource.logicalId) : [],
        );
        for (const [logicalId, resource] of Object.entries(raw.template.Resources)) {
          const count = absorbed.filter((id) => id === logicalId).length;
          if (AUXILIARY.test((resource as { Type: string }).Type))
            expect(count).toBeLessThanOrEqual(1);
          else expect(count).toBe(1);
        }
      }),
    );
  });

  it("INV-8: construct ids that collide after normalization stop generation instead of getting a suffix", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,8}$/),
        fc.stringMatching(/^[-. ]{1,3}$/),
        fc.boolean(),
        (id, suffix, nested) => {
          const pair: Spec = {
            [id]: { Resource: "AWS::SQS::Queue" },
            [`${id}${suffix}`]: { Resource: "AWS::SQS::Queue" },
          };
          const raw = rawAssembly("Stack", nested ? { Group: pair } : pair);
          let error: unknown;
          try {
            generate(raw);
          } catch (caught) {
            error = caught;
          }
          expect(error).toBeInstanceOf(InputError);
          expect(error).toMatchObject({ code: "id-collision" });
        },
      ),
    );
  });
});
