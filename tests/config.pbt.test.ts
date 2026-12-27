import { join } from "node:path";
import * as fc from "fast-check";
import { LikeC4 } from "likec4";
import { describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { loadAssembly } from "../src/cli/load.js";
import { parseConfig } from "../src/core/config.js";
import type { Rename, UserConfig } from "../src/core/config.js";
import { explainAssembly, explainIndexOf, InputError } from "../src/core/index.js";
import { generate } from "./output-contract.js";
import type { GenerateInput } from "../src/core/index.js";
import { constructPath } from "../src/core/ir.js";
import type { Json } from "../src/core/ir.js";
import { names } from "../src/core/naming.js";
import { explainViolations } from "./explain-contract.js";
import { multiStackAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const FILE = "cdk-likec4.config.ts";
const RANKS = ["low", "medium", "high"] as const;

const unquote = (text: string) => text.slice(1, -1).replaceAll("\\'", "'").replaceAll("\\\\", "\\");

// The spec's rule, written apart from src: each run of 12 digits from the left becomes ************,
// and each C0, DEL and C1 control character a space.
function shown(text: string): string {
  let out = "";
  let digits = "";
  const flush = () => {
    const masked = digits.length - (digits.length % 12);
    out += "*".repeat(masked) + digits.slice(masked);
    digits = "";
  };
  for (const char of text) {
    if (char >= "0" && char <= "9") {
      digits += char;
      continue;
    }
    flush();
    const code = char.codePointAt(0) as number;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
  }
  flush();
  return out;
}

const quoted = (text: string) => `'${shown(text).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

interface Written {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly description: string | undefined;
  readonly rest: readonly string[];
}

function parse(model: string): {
  readonly modules: ReadonlyMap<string, Written>;
  readonly elements: ReadonlyMap<string, Written>;
  readonly relations: readonly string[];
} {
  const lines = model.slice(0, model.search(/\n(?:deployment|views) \{/)).split("\n");
  const modules = new Map<string, Written>();
  const elements = new Map<string, Written>();
  const pathOf = new Map<string, string>();
  const ends: [from: string, to: string, rest: string[]][] = [];
  let module = "";
  let container = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const head = /^( {2}| {4}| {6})(\S+) = (\S+) ('.*') \{$/.exec(line);
    const relation = /^( {2}| {4})(\S+) (-\[\w+\]->) (\S+) \{$/.exec(line);
    if (head !== null) {
      const [, indent, id, kind, title] = head as unknown as [
        string,
        string,
        string,
        string,
        string,
      ];
      const inner = indent.length > 2;
      const holds = indent.length === 4 && kind === "module";
      if (!inner) module = id;
      if (holds) container = id;
      const end = inner ? `${indent}}` : "    }";
      const block: string[] = [];
      for (i++; lines[i] !== end && !(holds && lines[i] === ""); i++)
        block.push(lines[i] as string);
      const description = block.find((each) => each.startsWith(`${indent}  description `));
      const path = unquote(
        (block.find((each) => /^ +cdkPath /.test(each)) as string).trim().slice("cdkPath ".length),
      );
      const written = {
        id: !inner ? id : indent.length === 6 ? `${module}.${container}.${id}` : `${module}.${id}`,
        kind,
        title: unquote(title),
        description:
          description === undefined
            ? undefined
            : unquote(description.trim().slice("description ".length)),
        rest: block.filter((each) => each !== description),
      };
      (inner ? elements : modules).set(path, written);
      pathOf.set(written.id, path);
    } else if (relation !== null) {
      const [, indent, from, arrow, to] = relation as unknown as [
        string,
        string,
        string,
        string,
        string,
      ];
      const qualified = (ref: string) => (indent.length === 4 ? `${module}.${ref}` : ref);
      const rest = [arrow];
      for (i++; lines[i] !== `${indent}}`; i++) rest.push((lines[i] as string).trim());
      ends.push([qualified(from), qualified(to), rest]);
    }
  }
  return {
    modules,
    elements,
    relations: ends
      .map(([from, to, rest]) => JSON.stringify([pathOf.get(from), pathOf.get(to), ...rest]))
      .sort(),
  };
}

const fixtures = () =>
  new Map<string, GenerateInput>(
    FIXTURE_NAMES.map((name) => [name, loadAssembly(join(inject("assemblies"), name))]),
  );

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof InputError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
}

function shuffled(value: Json, seed: number): Json {
  let state = seed >>> 0 || 1;
  const visit = (inner: Json): Json => {
    if (typeof inner !== "object" || inner === null || Array.isArray(inner)) return inner;
    const entries = Object.entries(inner);
    for (let i = entries.length - 1; i > 0; i--) {
      state = (state * 1103515245 + 12345) >>> 0;
      const j = state % (i + 1);
      [entries[i], entries[j]] = [entries[j] as [string, Json], entries[i] as [string, Json]];
    }
    return Object.fromEntries(entries.map(([key, child]) => [key, visit(child)]));
  };
  return visit(value);
}

const renameArb = (input: GenerateInput) => {
  const index = explainIndexOf(input);
  const stacks = index.modules.filter((module) => module.of === undefined);
  const containers = index.modules.flatMap(({ of, ...rest }) =>
    of === undefined ? [] : [{ ...rest, module: of }],
  );
  const elements = [...containers, ...index.elements];
  return fc
    .record({
      modules: fc.subarray(stacks.map(({ path }) => path)),
      elements: fc.subarray(elements.map(({ path }) => path)),
      dotted: fc.boolean(),
    })
    .map(({ modules, elements: renamed, dotted }) => {
      const moduleIds = new Map(
        stacks.map(({ path, id }) => [
          path,
          modules.includes(path) ? `mod${modules.indexOf(path)}` : id,
        ]),
      );
      const expected = new Map<string, string>(
        stacks.map(({ path }) => [path, moduleIds.get(path) as string]),
      );
      const rename: Record<string, string> = Object.fromEntries(
        modules.map((path) => [path, moduleIds.get(path) as string]),
      );
      for (const element of elements) {
        const module = moduleIds.get(element.module) as string;
        const at = renamed.indexOf(element.path);
        const id = at < 0 ? (element.id.split(".").at(-1) as string) : `el${at}`;
        if (at >= 0) rename[element.path] = dotted ? `${module}.${id}` : id;
        const container = containers.find(({ path }) => element.path.startsWith(`${path}/`));
        expected.set(
          element.path,
          container === undefined
            ? `${module}.${id}`
            : `${expected.get(container.path) as string}.${id}`,
        );
      }
      return { rename, expected };
    });
};

describe("config invariants", () => {
  it("INV-41: with rename, explain lists each module's elements in the order of model.c4 and points an old id to its new one", async () => {
    const numRuns = Math.ceil(((fc.readConfigureGlobal().numRuns ?? 100) * 3) / 10);
    const inputs = fixtures();
    const arb = fc
      .constantFrom(...FIXTURE_NAMES)
      .chain((name) =>
        renameArb(inputs.get(name) as GenerateInput).map(({ rename }) => ({ name, rename })),
      );
    await fc.assert(
      fc.property(arb, ({ name, rename }) => {
        const input = inputs.get(name) as GenerateInput;
        const config = parseConfig({ rename }, FILE);
        expect(explainViolations(input, config)).toEqual([]);
        const index = explainIndexOf(input, config);
        const ids = new Set([...index.modules, ...index.elements].map(({ id }) => id));
        for (const { id, defaultId } of [...index.modules, ...index.elements])
          if (id !== defaultId && !ids.has(defaultId))
            expect(failure(() => explainAssembly(input, [defaultId], config))).toContain(
              `${JSON.stringify(defaultId)} is no id in model.c4: the config renames it to `,
            );
      }),
      { numRuns },
    );
  });

  it("INV-46: rename changes only the ids: every cdkPath keeps its kind, title, description, metadata and relations, and LikeC4 draws each view alike", async () => {
    const inputs = fixtures();
    const arb = fc
      .constantFrom(...FIXTURE_NAMES)
      .chain((name) =>
        renameArb(inputs.get(name) as GenerateInput).map((rename) => ({ name, ...rename })),
      );
    await fc.assert(
      fc.property(arb, ({ name, rename, expected }) => {
        const input = inputs.get(name) as GenerateInput;
        const before = parse(generate(input).model);
        const after = parse(generate(input, parseConfig({ rename }, FILE)).model);
        const idsOf = (written: ReadonlyMap<string, Written>) =>
          new Map([...written].map(([path, { id }]) => [path, id]));
        const expectedIds = (written: ReadonlyMap<string, Written>) =>
          new Map([...written.keys()].map((path) => [path, expected.get(path)]));
        expect(idsOf(after.modules)).toEqual(expectedIds(before.modules));
        expect(idsOf(after.elements)).toEqual(expectedIds(before.elements));
        const withoutIds = (written: ReadonlyMap<string, Written>) =>
          new Map([...written].map(([path, each]) => [path, { ...each, id: "" }]));
        expect(withoutIds(after.modules)).toEqual(withoutIds(before.modules));
        expect(withoutIds(after.elements)).toEqual(withoutIds(before.elements));
        expect(after.relations).toEqual(before.relations);
        const paths = [...before.elements.keys()];
        const near = paths[Object.keys(rename).length % paths.length] as string;
        const unknown = `${near}x`;
        const message = failure(() =>
          generate(input, parseConfig({ rename: { ...rename, [unknown]: "x" } }, FILE)),
        );
        expect(
          message
            .split("\n")
            .find((line) => line.startsWith(`  rename ${JSON.stringify(unknown)} (did you mean: `)),
        ).toContain(near);
      }),
    );
    for (const [name, input] of inputs) {
      const index = explainIndexOf(input);
      const defaults = Object.fromEntries(
        [...index.modules, ...index.elements].map(({ path, id }) => [
          path,
          id.split(".").at(-1) as string,
        ]),
      );
      expect(generate(input, parseConfig({ rename: defaults }, FILE)).model, name).toBe(
        generate(input).model,
      );
      const ids = new Map<string, string>();
      const rename: Record<string, string> = {};
      const stacks = index.modules.filter((module) => module.of === undefined);
      const containers = index.modules.filter((module) => module.of !== undefined);
      for (const [i, { path, id }] of stacks.entries()) {
        rename[path] = `m${i}`;
        ids.set(id, `m${i}`);
      }
      for (const [i, { path, id }] of [...containers, ...index.elements].entries()) {
        rename[path] = `e${i}`;
        ids.set(id, `${ids.get(id.slice(0, id.lastIndexOf("."))) as string}.e${i}`);
      }
      for (const { id } of index.elements.filter((element) => element.id.split(".").length > 2)) {
        const [module, ...rest] = (ids.get(id) as string).split(".");
        ids.set(id.replace(/\.(\w+)\.(\w+)$/, ".$1_$2"), `${module as string}.${rest.join("_")}`);
      }
      const plain = await LikeC4.fromSource(generate(input).model);
      const renamed = await LikeC4.fromSource(generate(input, parseConfig({ rename }, FILE)).model);
      try {
        expect(renamed.getErrors(), name).toEqual([]);
        const mapped = (id: string) => {
          const parts = id.split(".");
          for (let k = 0; k < parts.length; k++) {
            const to = ids.get(parts.slice(k).join("."));
            if (to !== undefined) return [...parts.slice(0, k), to].join(".");
          }
          return id;
        };
        const before = [...(await plain.computedModel()).views()];
        const after = await renamed.computedModel();
        const drawing = (view: (typeof before)[number], map: (id: string) => string) => ({
          nodes: [...view.nodes()].map((node) => `${map(node.id)} ${node.title}`).sort(),
          edges: [...view.edges()]
            .map((edge) => `${map(edge.source.id)}->${map(edge.target.id)}`)
            .sort(),
        });
        expect(
          [...after.views()].map(({ id }) => id),
          name,
        ).toEqual(
          before.map(({ id }) =>
            index.modules.some((module) => module.id === id) ? mapped(id) : id,
          ),
        );
        for (const view of before) {
          const id = index.modules.some((module) => module.id === view.id)
            ? mapped(view.id)
            : view.id;
          expect(
            drawing(after.findView(id) as typeof view, (each) => each),
            `${name} ${view.id}`,
          ).toEqual(drawing(view, mapped));
        }
      } finally {
        await plain.dispose();
        await renamed.dispose();
      }
    }
  }, 120000);

  it("INV-47: title and describe change only the title and the description line of the modules and elements they name, wherever model.c4 writes them", async () => {
    const inputs = fixtures();
    const text = fc
      .array(
        fc.oneof(
          fc.string({ maxLength: 6 }),
          fc.constantFrom(
            "It's",
            "a\\b",
            "x\ny\tz",
            "123456789012",
            "S3",
            "1234567890121",
            "注文",
            "\u0000\u007f",
            "\u0085\u009b",
          ),
        ),
        { maxLength: 3 },
      )
      .chain((parts) => fc.constantFrom(" ", "").map((sep) => parts.join(sep)))
      .filter((text) => shown(text).trim() !== "");
    const arb = fc.constantFrom(...FIXTURE_NAMES).chain((name) => {
      const index = explainIndexOf(inputs.get(name) as GenerateInput);
      const ids = [...index.modules, ...index.elements].map(({ id }) => id);
      return fc.record({
        name: fc.constant(name),
        title: fc.dictionary(fc.constantFrom(...ids), text),
        describe: fc.dictionary(fc.constantFrom(...ids), text),
      });
    });
    await fc.assert(
      fc.property(arb, ({ name, title, describe }) => {
        const input = inputs.get(name) as GenerateInput;
        const lines = generate(input).model.split("\n");
        const titled = (id: string) => Object.hasOwn(title, id);
        const described = (id: string) => Object.hasOwn(describe, id);
        const frameTitles = new Map<string, string>();
        const expected: string[] = [];
        let module = "";
        let container = "";
        let element = "";
        let views = false;
        let inModel = false;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] as string;
          views ||= line === "views {";
          inModel = line === "model {" || (inModel && line !== "}");
          const moduleHead = /^ {2}(\S+) = module ('.*') \{$/.exec(line);
          const elementHead = inModel ? /^( {4}| {6})(\S+) = (\S+) ('.*') \{$/.exec(line) : null;
          const stackNode = /^( +)(\S+) = cfnStack ('.*') \{$/.exec(line);
          const frame = views ? /^ {4}group ('.*') \{$/.exec(line) : null;
          if (stackNode !== null) {
            const [, indent, id] = stackNode as unknown as [string, string, string];
            expected.push(
              titled(id) ? `${indent}${id} = cfnStack ${quoted(title[id] as string)} {` : line,
            );
          } else if (!inModel) {
            if (frame !== null && frameTitles.has(frame[1] as string))
              expected.push(`    group ${frameTitles.get(frame[1] as string) as string} {`);
            else expected.push(line);
          } else if (moduleHead !== null) {
            module = moduleHead[1] as string;
            if (titled(module))
              frameTitles.set(moduleHead[2] as string, quoted(title[module] as string));
            expected.push(
              titled(module) ? `  ${module} = module ${quoted(title[module] as string)} {` : line,
            );
          } else if (elementHead !== null) {
            const [, indent, name, kind] = elementHead as unknown as [
              string,
              string,
              string,
              string,
            ];
            if (indent.length === 4 && kind === "module") container = name;
            element = `${indent.length === 4 ? module : `${module}.${container}`}.${name}`;
            expected.push(
              titled(element)
                ? `${indent}${name} = ${kind} ${quoted(title[element] as string)} {`
                : line,
            );
          } else if (line === "    #generated" && described(module)) {
            expected.push(line, `    description ${quoted(describe[module] as string)}`);
          } else if (line === "      #generated" || line === "        #generated") {
            const indent = line.slice(0, line.indexOf("#"));
            expected.push(line);
            if (!described(element)) continue;
            if (lines[i + 1]?.startsWith(`${indent}description `) === true) i++;
            expected.push(`${indent}description ${quoted(describe[element] as string)}`);
          } else if (frame !== null && frameTitles.has(frame[1] as string)) {
            expected.push(`    group ${frameTitles.get(frame[1] as string) as string} {`);
          } else expected.push(line);
        }
        expect(generate(input, parseConfig({ title, describe }, FILE)).model).toBe(
          expected.join("\n"),
        );
      }),
    );
  });

  const groupId = (id: string): Json => ({ "Fn::GetAtt": [id, "GroupId"] });
  const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
  const unit = (n: number, kind: "connect" | "write"): Record<string, TestResource> =>
    kind === "connect"
      ? {
          [`A${n}Sg`]: { type: "AWS::EC2::SecurityGroup", path: `A${n}/Sg/Resource` },
          [`A${n}`]: {
            type: "AWS::ECS::Service",
            path: `A${n}/Service/Resource`,
            properties: {
              NetworkConfiguration: {
                AwsvpcConfiguration: { SecurityGroups: [groupId(`A${n}Sg`)] },
              },
            },
          },
          [`D${n}Sg`]: { type: "AWS::EC2::SecurityGroup", path: `D${n}/Sg/Resource` },
          [`D${n}`]: {
            type: "AWS::RDS::DBCluster",
            path: `D${n}/Cluster/Resource`,
            properties: { VpcSecurityGroupIds: [groupId(`D${n}Sg`)] },
          },
          [`D${n}In`]: {
            type: "AWS::EC2::SecurityGroupIngress",
            path: `D${n}/Sg/from A`,
            properties: {
              IpProtocol: "tcp",
              FromPort: 5432,
              ToPort: 5432,
              GroupId: groupId(`D${n}Sg`),
              SourceSecurityGroupId: groupId(`A${n}Sg`),
            },
          },
        }
      : {
          [`F${n}`]: {
            type: "AWS::Lambda::Function",
            path: `F${n}/Resource`,
            properties: { Role: arn(`F${n}Role`) },
          },
          [`F${n}Role`]: { type: "AWS::IAM::Role", path: `F${n}/ServiceRole/Resource` },
          [`F${n}Policy`]: {
            type: "AWS::IAM::Policy",
            path: `F${n}/ServiceRole/DefaultPolicy/Resource`,
            properties: {
              Roles: [{ Ref: `F${n}Role` }],
              PolicyDocument: {
                Statement: [
                  { Effect: "Allow", Action: "dynamodb:PutItem", Resource: arn(`T${n}`) },
                ],
              },
            },
          },
          [`T${n}`]: { type: "AWS::DynamoDB::Table", path: `T${n}/Resource` },
        };

  it("INV-48: relations.minConfidence keeps exactly the relations whose confidence ranks at or above it, changes no element, and explain shows the rest as not drawn", async () => {
    const check = (input: GenerateInput) => {
      const all = generate(input, parseConfig({ relations: { minConfidence: "low" } }, FILE));
      const lows = explainIndexOf(
        input,
        parseConfig({ relations: { minConfidence: "low" } }, FILE),
      ).relations.filter(({ confidence }) => confidence === "low");
      expect(lows, "an inference rule yields low, which the default medium leaves out").toEqual([]);
      expect(all.model).toBe(generate(input).model);
      const everything = parse(all.model);
      const allRelations = explainIndexOf(
        input,
        parseConfig({ relations: { minConfidence: "low" } }, FILE),
      ).relations;
      for (const [rank, minConfidence] of RANKS.entries()) {
        const config = parseConfig({ relations: { minConfidence } }, FILE);
        const result = generate(input, config);
        const written = parse(result.model);
        expect(written.modules).toEqual(everything.modules);
        expect(written.elements).toEqual(everything.elements);
        expect(written.relations).toEqual(
          everything.relations.filter((relation) =>
            RANKS.slice(rank).some((each) => relation.includes(`"confidence '${each}'"`)),
          ),
        );
        expect(result.warnings).toEqual(all.warnings);
        const index = explainIndexOf(input, config);
        expect(
          [...index.relations, ...index.undrawn].sort((a, b) =>
            JSON.stringify(a) < JSON.stringify(b) ? -1 : 1,
          ),
        ).toEqual(
          [...allRelations].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
        );
        expect(index.undrawn.every((edge) => RANKS.indexOf(edge.confidence) < rank)).toBe(true);
        expect(index.relations.every((edge) => RANKS.indexOf(edge.confidence) >= rank)).toBe(true);
        const idOf = new Map<string, string>(
          [...index.modules, ...index.elements].map(({ path, id }) => [path, id]),
        );
        for (const edge of index.undrawn)
          expect(
            explainAssembly(
              input,
              [idOf.get(edge.from) as string, idOf.get(edge.to) as string],
              config,
            ).at(-1),
          ).toBe(
            `  not drawn: confidence ${edge.confidence} is below relations.minConfidence ${minConfidence}`,
          );
      }
    };
    for (const input of fixtures().values()) check(input);
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom("connect" as const, "write" as const), {
          minLength: 1,
          maxLength: 4,
        }),
        (kinds) =>
          check(
            multiStackAssembly({
              S: { resources: Object.assign({}, ...kinds.map((kind, n) => unit(n, kind))) },
            }),
          ),
      ),
    );
  });

  it("INV-49: the config's key order changes no output or error, and a config without settings gives the output of no config", async () => {
    const inputs = fixtures();
    for (const input of inputs.values()) {
      const plain = generate(input);
      for (const value of [{}, { rename: {}, title: {}, describe: {}, relations: {} }]) {
        const result = generate(input, parseConfig(value, FILE));
        expect(result).toEqual(plain);
      }
    }
    const arb = fc.constantFrom(...FIXTURE_NAMES).chain((name) =>
      renameArb(inputs.get(name) as GenerateInput).chain(({ rename, expected }) => {
        const ids = fc.constantFrom(...expected.values(), ...expected.values(), "nope.a", "nope");
        return fc.record({
          name: fc.constant(name),
          rename: fc.constant(rename),
          title: fc.dictionary(ids, fc.string({ maxLength: 4 })),
          describe: fc.dictionary(ids, fc.string({ maxLength: 4 })),
          minConfidence: fc.constantFrom(...RANKS),
          seed: fc.integer(),
        });
      }),
    );
    await fc.assert(
      fc.property(arb, ({ name, rename, title, describe, minConfidence, seed }) => {
        const input = inputs.get(name) as GenerateInput;
        const value: UserConfig = { rename, title, describe, relations: { minConfidence } };
        const outcome = (config: unknown) => {
          try {
            return generate(input, parseConfig(config, FILE));
          } catch (error) {
            if (error instanceof InputError) return error.message;
            throw error;
          }
        };
        expect(outcome(shuffled(value as unknown as Json, seed))).toEqual(outcome(value));
      }),
    );
    const accounts = multiStackAssembly({
      "Support-123456789012": {
        resources: {
          B: { type: "AWS::S3::Bucket", path: "B/Resource" },
          Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
        },
      },
    });
    const keys = ["", "/B", "/Q"].flatMap((tail) => [
      `Support-123456789012${tail}`,
      `Support-************${tail}`,
    ]);
    await fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...keys), fc.constantFrom("b1", "b2", "s1", "1b", "and")),
        fc.integer(),
        (rename, seed) => {
          const outcome = (config: unknown) => {
            try {
              return generate(accounts, parseConfig(config, FILE)).model;
            } catch (error) {
              if (error instanceof InputError) return error.message;
              throw error;
            }
          };
          expect(outcome(shuffled({ rename }, seed))).toBe(outcome({ rename }));
        },
      ),
    );
    const stacks = [
      {
        stackPath: constructPath("Support-123456789012"),
        elements: ["B", "Q"].map((path) => ({ path: constructPath(path) })),
      },
    ];
    await fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...keys), fc.constantFrom("b1", "b2", "s1")),
        fc.integer(),
        (rename, seed) => {
          const outcome = (value: Readonly<Record<string, string>>) => {
            const config = parseConfig({ rename: value }, FILE);
            const entries = Object.keys(value).map(
              (key) => [key, config.rename.get(key) as Rename] as const,
            );
            try {
              return names(stacks, { ...config, rename: new Map(entries) });
            } catch (error) {
              if (error instanceof InputError) return error.message;
              throw error;
            }
          };
          expect(outcome(shuffled(rename, seed) as typeof rename)).toEqual(outcome(rename));
        },
      ),
    );
  });

  it("INV-46: every rename the config accepts generates, with the warnings of no rename and an instanceOf for the renamed module and element", async () => {
    const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
    // Api/Fn sends to Data/Q through an import, a relation between modules.
    const input = multiStackAssembly({
      Data: {
        resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } },
        outputs: { QArn: { Value: arn("Q"), Export: { Name: "QArn" } } },
      },
      Api: {
        resources: {
          Fn: {
            type: "AWS::Lambda::Function",
            path: "Fn/Resource",
            properties: { Role: arn("Role") },
          },
          Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
          Policy: {
            type: "AWS::IAM::Policy",
            path: "Fn/Role/Policy/Resource",
            properties: {
              Roles: [{ Ref: "Role" }],
              PolicyDocument: {
                Statement: [
                  {
                    Effect: "Allow",
                    Action: "sqs:SendMessage",
                    Resource: { "Fn::ImportValue": "QArn" },
                  },
                ],
              },
            },
          },
        },
      },
    });
    const plain = generate(input);
    const id = fc.stringMatching(/^_{0,2}[A-Za-z0-9][A-Za-z0-9_]{0,3}$/);
    await fc.assert(
      fc.property(id, id, fc.boolean(), (module, element, dotted) => {
        fc.pre(!["api", "index"].includes(module));
        let config;
        try {
          config = parseConfig(
            { rename: { Data: module, "Data/Q": dotted ? `${module}.${element}` : element } },
            FILE,
          );
        } catch (error) {
          if (error instanceof InputError) return;
          throw error;
        }
        const { model, warnings } = generate(input, config);
        expect(warnings).toEqual(plain.warnings);
        expect(model).toContain(`\n      instanceOf ${module}.${element}\n`);
        expect(model).toContain(`-[write]-> ${module}.${element} {`);
      }),
    );
  });

  it("INV-46: constructs that differ only in an account ID, renamed apart, draw what the same app with plain names draws", async () => {
    const esm = (queue: string): TestResource => ({
      type: "AWS::Lambda::EventSourceMapping",
      path: "Fn/Esm/Resource",
      properties: { EventSourceArn: { "Fn::GetAtt": [queue, "Arn"] }, FunctionName: { Ref: "Fn" } },
    });
    const app = (a: string, b: string, read: "A" | "B", twinStacks: boolean) => {
      if (twinStacks) {
        const stack = (reads: boolean) => ({
          resources: {
            Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
            Q: { type: "AWS::SQS::Queue", path: "Jobs/Resource" },
            ...(reads ? { Esm: esm("Q") } : {}),
          },
        });
        return {
          input: multiStackAssembly({
            [`S${a}`]: stack(read === "A"),
            [`S${b}`]: stack(read === "B"),
          }),
          rename: { [`S${a}`]: "one", [`S${b}`]: "two" },
        };
      }
      return {
        input: multiStackAssembly({
          S: {
            resources: {
              Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
              QA: { type: "AWS::SQS::Queue", path: `Jobs${a}/Resource` },
              QB: { type: "AWS::SQS::Queue", path: `Jobs${b}/Resource` },
              Esm: esm(`Q${read}`),
            },
          },
        }),
        rename: { [`S/Jobs${a}`]: "jobsA", [`S/Jobs${b}`]: "jobsB" },
      };
    };
    // What the two outputs must share: every line but titles, cdkPaths and stack names.
    const drawn = (model: string) =>
      model
        .split("\n")
        .map((line) =>
          line
            .replace(/ = (\w+) '.*' \{$/, " = $1 {")
            .replace(/^( +(?:cdkPath|stackName|description) ).*$/, "$1"),
        );
    const account = fc.stringMatching(/^[1-9][0-9]{11}$/);
    await fc.assert(
      fc.property(
        account,
        account,
        fc.constantFrom("A", "B"),
        fc.boolean(),
        (first, second, read, twinStacks) => {
          fc.pre(first < second);
          const twins = app(first, second, read, twinStacks);
          const named = app("A", "B", read, twinStacks);
          expect(
            drawn(generate(twins.input, parseConfig({ rename: twins.rename }, FILE)).model),
          ).toEqual(
            drawn(generate(named.input, parseConfig({ rename: named.rename }, FILE)).model),
          );
        },
      ),
    );
  });
});
