import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { toId } from "../src/core/naming.js";
import { explainIndexOf, generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly } from "./helpers.js";
import type { TestResource, TestStack, TestVersion } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });

/** Groups of resources that refer only to each other, so each group can live in any template. */
const UNITS: Readonly<Record<string, Record<string, TestResource>>> = {
  fn: {
    Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource", properties: { Role: arn("FnRole") } },
    FnRole: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
  },
  queue: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } },
  alarm: { A: { type: "AWS::CloudWatch::Alarm", path: "A/Resource" } },
  writer: {
    W: { type: "AWS::Lambda::Function", path: "W/Resource", properties: { Role: arn("WRole") } },
    WRole: { type: "AWS::IAM::Role", path: "W/Role/Resource" },
    WPolicy: {
      type: "AWS::IAM::Policy",
      path: "W/Role/Policy/Resource",
      properties: {
        Roles: [{ Ref: "WRole" }],
        PolicyDocument: {
          Statement: [{ Effect: "Allow", Action: "dynamodb:PutItem", Resource: arn("WT") }],
        },
      },
    },
    WT: { type: "AWS::DynamoDB::Table", path: "WT/Resource" },
  },
};

/** The stack's own template, or one of two ProductStacks. */
const PLACES = ["", "Baseline", "Ops"] as const;
type Place = (typeof PLACES)[number];
const PRODUCT_STACKS = ["Baseline", "Ops"] as const;

const prefix = (place: Place) => (place === "" ? "" : `${place}/`);

describe("Service Catalog product invariants", () => {
  it("INV-33: a ProductStack's current template draws in a module element of its own inside the module of the stack that holds the product, as if its construct were plain, with one deploy relation from the product; each other version warns once and adds nothing", () => {
    const placesArb = fc.record(
      Object.fromEntries(Object.keys(UNITS).map((unit) => [unit, fc.constantFrom(...PLACES)])),
    ) as fc.Arbitrary<Record<string, Place>>;
    /** An older snapshot of a ProductStack: one resource fewer, or one that is gone now. */
    const staleArb = fc.record({
      of: fc.constantFrom(...PRODUCT_STACKS),
      drop: fc.nat(),
      gone: fc.boolean(),
    });
    fc.assert(
      fc.property(
        placesArb,
        fc.array(staleArb, { maxLength: 3 }),
        fc.nat({ max: 2 }),
        (places, stales, urls) => {
          const resourcesAt = (place: Place): Record<string, TestResource> =>
            Object.assign(
              {},
              ...Object.entries(places)
                .filter(([, at]) => at === place)
                .map(([unit]) => UNITS[unit]),
            );
          const snapshots = stales.map(({ of, drop, gone }, index): TestVersion => {
            const entries = Object.entries(resourcesAt(of)).map(
              ([id, resource]): [string, TestResource] => [
                id,
                { ...resource, path: `${of}/${resource.path}` },
              ],
            );
            // An empty template would be current for an empty ProductStack: it misses nothing.
            if (gone || entries.length <= 1)
              entries.push(["Gone", { type: "AWS::SNS::Topic", path: `${of}/Gone/Resource` }]);
            else entries.splice(drop % entries.length, 1);
            return { name: `old${index}`, asset: { resources: Object.fromEntries(entries) } };
          });
          const versions: TestVersion[] = [
            ...PRODUCT_STACKS.map((productStack) => ({ productStack })),
            ...snapshots,
            ...Array.from({ length: urls }, () => ({ url: "https://example.com/t.json" })),
          ];
          const withProducts: TestStack = {
            resources: resourcesAt(""),
            productStacks: Object.fromEntries(
              PRODUCT_STACKS.map((place) => [place, { resources: resourcesAt(place) }]),
            ),
            products: { Product: { path: "Product/Resource", versions } },
          };
          const plain: TestStack = {
            resources: Object.fromEntries(
              PLACES.flatMap((place) =>
                Object.entries(resourcesAt(place)).map(([id, resource]) => [
                  id,
                  { ...resource, path: `${prefix(place)}${resource.path}` },
                ]),
              ),
            ),
            products: { Product: { path: "Product/Resource", versions: [] } },
          };
          const input = multiStackAssembly({ S: withProducts });
          const result = generate(input);
          const drawn = explainIndexOf(input);
          const baseline = explainIndexOf(multiStackAssembly({ S: plain }));
          // The same elements and relations as the plain construct's, apart from the ids that the
          // ProductStack's element puts its own id in front of, and the product's deploy relations.
          // Each element in a ProductStack is `<module>.<ProductStack>.<path below it>`.
          const idOf = (path: string) => {
            const relative = path.slice("S/".length);
            const place = PRODUCT_STACKS.find((each) => relative.startsWith(`${each}/`));
            return place === undefined
              ? `s.${toId(relative)}`
              : `s.${toId(place)}.${toId(relative.slice(place.length + 1))}`;
          };
          expect(drawn.elements.map(({ id }) => id)).toEqual(
            drawn.elements.map(({ path }) => idOf(path)),
          );
          const withoutIds = (index: typeof drawn) =>
            index.elements.map(({ id: _id, ...rest }) => rest);
          expect(withoutIds(drawn)).toEqual(withoutIds(baseline));
          expect(drawn.relations).toEqual([
            ...PRODUCT_STACKS.map((place) => ({
              from: "S/Product",
              to: `S/${place}`,
              kind: "deploy",
              via: "product",
              confidence: "high",
              evidence: [
                `Product: AWS::ServiceCatalog::CloudFormationProduct LoadTemplateFromURL S.template.${place}.product.template.json`,
              ],
            })),
            ...baseline.relations,
          ]);
          expect(drawn.modules.filter(({ of }) => of !== undefined)).toEqual(
            PRODUCT_STACKS.map((place) => ({
              id: `s.${toId(place)}`,
              path: `S/${place}`,
              fullPaths: [`S/${place}`],
              of: "S",
            })),
          );
          const notDrawn = "its resources are not in the diagram.";
          expect(result.warnings).toEqual([
            ...Array.from(
              { length: urls },
              (_, index) =>
                `Service Catalog product S/Product version at index ${PRODUCT_STACKS.length + stales.length + index}: it loads no template file of the assembly; ${notDrawn}`,
            ),
            ...stales.map(
              (_, index) =>
                `Service Catalog product S/Product version old${index}: the template file it loads is not the current template of a ProductStack in tree.json; ${notDrawn}`,
            ),
          ]);
        },
      ),
    );
  });
});
