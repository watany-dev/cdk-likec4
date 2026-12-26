import { InputError } from "./errors.js";
import { isJsonObject } from "./ir.js";
import type { Json, JsonObject } from "./ir.js";

/** One `resource` or `data` block of the configuration; `count` and `for_each` do not split it. */
export interface Block {
  /** Address without instance keys, e.g. `module.api.aws_lambda_function.api`. */
  readonly address: string;
  readonly type: string;
  readonly name: string;
  readonly data: boolean;
  /** Module calls from the root, then `<type>.<name>`, joined by `/`. */
  readonly path: string;
  readonly expressions: JsonObject;
  /** Planned values of the first instance; unknown values are absent. */
  readonly values: JsonObject;
  readonly module: ModuleScope;
  readonly forEach: Json | undefined;
}

export interface ModuleScope {
  /** `module.a.module.b.`, or empty for the root module. */
  readonly prefix: string;
  readonly names: readonly string[];
  readonly config: JsonObject;
  readonly parent: ModuleScope | undefined;
  /** The arguments of the module call. */
  readonly inputs: JsonObject;
}

/** What an expression refers to. */
export interface Refs {
  /** Each block, and whether the reference names it alone rather than one entry of a collection. */
  readonly blocks: ReadonlyMap<Block, boolean>;
  /** References to locals, which the plan JSON does not describe. */
  readonly locals: readonly string[];
}

export interface Plan {
  /** Managed blocks with a planned instance, then data blocks, each in address order. */
  readonly blocks: readonly Block[];
  readonly refs: (scope: Block, expression: Json | undefined) => Refs;
}

const HINT =
  "Run `terraform plan -out=plan.bin` and `terraform show -json plan.bin > plan.json`, and pass plan.json with --plan.";

const objects = (value: Json | undefined): JsonObject[] =>
  Array.isArray(value) ? value.filter(isJsonObject) : isJsonObject(value) ? [value] : [];

const objectAt = (value: JsonObject, key: string): JsonObject => {
  const found = value[key];
  return isJsonObject(found) ? found : {};
};

const withoutKeys = (address: string) => address.replaceAll(/\["(?:[^"\\]|\\.)*"\]|\[\d+\]/g, "");

/** The expressions at a dotted path of attributes, through every nested block on the way. */
export function expressionsAt(expressions: JsonObject, path: string): Json[] {
  return path
    .split(".")
    .reduce<Json[]>(
      (values, key) => values.flatMap((value) => objects(value).map((each) => each[key] ?? null)),
      [expressions],
    )
    .filter((value) => value !== null);
}

/** Every `references` entry in an expression, a nested block, or a list of either. */
function referencesIn(value: Json | undefined): string[] {
  if (Array.isArray(value)) return value.flatMap(referencesIn);
  if (!isJsonObject(value)) return [];
  const { references } = value;
  if (Array.isArray(references)) return references.filter((each) => typeof each === "string");
  if ("constant_value" in value) return [];
  return Object.values(value).flatMap(referencesIn);
}

/** Planned values by address without instance keys: of each block, the first instance's. */
function plannedValues(module: JsonObject, into = new Map<string, JsonObject>()) {
  for (const resource of objects(module.resources)) {
    const { address } = resource;
    if (typeof address !== "string") continue;
    const block = withoutKeys(address);
    if (!into.has(block)) into.set(block, objectAt(resource, "values"));
  }
  for (const child of objects(module.child_modules)) plannedValues(child, into);
  return into;
}

function scopesOf(scope: ModuleScope): ModuleScope[] {
  return [
    scope,
    ...Object.entries(objectAt(scope.config, "module_calls")).flatMap(([name, call]) =>
      isJsonObject(call)
        ? scopesOf({
            prefix: `${scope.prefix}module.${name}.`,
            names: [...scope.names, name],
            config: objectAt(call, "module"),
            parent: scope,
            inputs: objectAt(call, "expressions"),
          })
        : [],
    ),
  ];
}

/** Reads the output of `terraform show -json <plan file>`. */
export function readPlan(plan: Json, file: string): Plan {
  if (
    !isJsonObject(plan) ||
    !isJsonObject(plan.configuration) ||
    !isJsonObject(plan.planned_values)
  )
    throw new InputError(`${file} is not the JSON of a Terraform plan.`, HINT);
  const version = plan.format_version;
  if (typeof version !== "string" || !version.startsWith("1."))
    throw new InputError(
      `${file} has the plan format version ${JSON.stringify(version ?? null)}; only 1.x is supported.`,
      HINT,
    );
  const planned = plannedValues(objectAt(plan.planned_values, "root_module"));
  const scopes = scopesOf({
    prefix: "",
    names: [],
    config: objectAt(plan.configuration, "root_module"),
    parent: undefined,
    inputs: {},
  });
  const byPrefix = new Map(scopes.map((scope) => [scope.prefix, scope]));
  const blocks = scopes
    .flatMap((module) =>
      objects(module.config.resources).flatMap((resource): Block[] => {
        const { address: local, type, name, mode } = resource;
        if (typeof local !== "string" || typeof type !== "string" || typeof name !== "string")
          return [];
        const address = module.prefix + local;
        const data = mode === "data";
        // A block with `count = 0`, or in a module with it, is configured but not planned.
        if (!data && !planned.has(address)) return [];
        return [
          {
            address,
            type,
            name,
            data,
            path: [...module.names, `${type}.${name}`].join("/"),
            expressions: objectAt(resource, "expressions"),
            values: planned.get(address) ?? {},
            module,
            forEach: resource.for_each_expression,
          },
        ];
      }),
    )
    .sort((a, b) =>
      a.data === b.data ? (a.address < b.address ? -1 : 1) : Number(a.data) - Number(b.data),
    );
  const byAddress = new Map(blocks.map((block) => [block.address, block]));

  const refs = (from: Block, expression: Json | undefined): Refs => {
    const found = new Map<Block, boolean>();
    const locals = new Set<string>();
    const seen = new Set<string>();
    const follow = (
      scope: ModuleScope,
      value: Json | undefined,
      alone: boolean,
      each: Json | undefined,
    ) => {
      for (const reference of new Set(referencesIn(value))) {
        const key = JSON.stringify([scope.prefix, reference, alone]);
        if (seen.has(key)) continue;
        seen.add(key);
        const parts = withoutKeys(reference).split(".");
        const [head = "", name = "", third = ""] = parts;
        if (head === "var") {
          // `var.settings.table` names one entry of an object, whose references are listed together.
          if (scope.parent !== undefined)
            follow(scope.parent, scope.inputs[name], alone && parts.length === 2, undefined);
        } else if (head === "local") locals.add(`local.${name}`);
        else if (head === "each") follow(scope, each, false, undefined);
        else if (head === "module") {
          const child = byPrefix.get(`${scope.prefix}module.${name}.`);
          if (child !== undefined && third !== "")
            follow(
              child,
              objectAt(objectAt(child.config, "outputs"), third).expression,
              alone,
              undefined,
            );
        } else {
          const local = head === "data" ? `data.${name}.${third}` : `${head}.${name}`;
          const block = byAddress.get(scope.prefix + local);
          if (block !== undefined) found.set(block, alone || found.get(block) === true);
        }
      }
    };
    follow(from.module, expression, true, from.forEach);
    return { blocks: found, locals: [...locals].sort() };
  };
  return { blocks, refs };
}
