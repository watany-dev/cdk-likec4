import type { StackInput, Template } from "./assembly.js";
import { InputError } from "./errors.js";
import { compare } from "./compare.js";
import type { Folded } from "./fold.js";
import { importKey, outputKey, referencedIds } from "./cfn-values.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Json, Model, Node } from "./ir.js";

export interface FoldedStack {
  readonly stack: Pick<StackInput, "layout" | "templates">;
  readonly model: Model;
  readonly folded: Folded;
  readonly hidden: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface ResolvedTemplate {
  readonly file: string;
  readonly template: Template;
  /** Reference → what the resolver's target gives for the resource it names. */
  readonly refs: ReadonlyMap<string, ConstructPath>;
  readonly hidden: ReadonlySet<string>;
}

/**
 * What a reference to `node` resolves to, given the full construct path of the element that holds
 * it (undefined for a dropped auxiliary resource); undefined leaves the reference unresolved.
 */
export type Target = (node: Node, element: ConstructPath | undefined) => ConstructPath | undefined;

/** The element that holds the resource, which inference attaches relations to. */
const toElement: Target = (_node, element) => element;

type Refs = ReadonlyMap<string, ConstructPath>;

/** The element that `value` names through `refs`, when it names exactly one. */
function only(value: Json | undefined, refs: Refs): ConstructPath | undefined {
  const elements = new Set(
    referencedIds(value)
      .map((id) => refs.get(id))
      .filter((element) => element !== undefined),
  );
  return elements.size === 1 ? [...elements][0] : undefined;
}

function sameRefs(a: ReadonlyMap<string, Refs>, b: ReadonlyMap<string, Refs>): boolean {
  const text = (refs: ReadonlyMap<string, Refs>) =>
    JSON.stringify(
      [...refs].map(([file, each]) => [file, [...each].sort(([x], [y]) => compare(x, y))]),
    );
  return text(a) === text(b);
}

/**
 * Each template resolves its own logical ids. A reference that crosses templates resolves when its
 * value names exactly one element through what is resolved so far (`AWS::Region` and other pseudo
 * parameters name none):
 * - the `importKey` of an export name, to its value, when exactly one export in the importing
 *   template's Stage has that name, or, when its Stage has none, exactly one in the assembly;
 * - a nested stack's parameter, to the value its parent passes in `Parameters`;
 * - the `outputKey` of a parent's `Fn::GetAtt` of a nested stack's output, to the output's value.
 * Chains, such as one nested stack's output passed to a sibling's parameter, resolve by repeating
 * until nothing changes. Every other reference stays unresolved.
 *
 * Returns a resolver that resolves each reference to what `target` gives for the resource it names;
 * the work that does not depend on it, such as finding each template's imports, is done once for
 * every call.
 */
export function resolveStacks(
  stacks: readonly FoldedStack[],
): (target?: Target) => ResolvedTemplate[] {
  const shared = stacks.flatMap(({ stack, model, folded, hidden }) =>
    stack.templates.map((each) => ({
      ...each,
      model,
      folded,
      hidden: hidden.get(each.file) ?? new Set<string>(),
      importNames: [
        ...new Set(
          referencedIds([
            ...each.template.resources.map(({ properties }) => properties),
            ...each.template.outputs.map(([, value]) => value),
          ]),
        ),
      ].filter((name) => name.startsWith(importKey(""))),
      stage: stack.layout.stagePath ?? "",
    })),
  );
  /**
   * Where an export name is looked up, nearest first: the template's Stage, each Stage around it,
   * then the whole assembly (`null`). `""` is the app outside Stages.
   */
  const scopesOf = (stage: string): (string | null)[] => {
    const parts = stage.split("/");
    return [...parts.map((_, i) => parts.slice(0, parts.length - i).join("/")), null];
  };
  const exporters = new Map<string, number>();
  const count = (key: string) => exporters.set(key, (exporters.get(key) ?? 0) + 1);
  for (const { stage, template } of shared)
    for (const [name] of template.exports)
      for (const scope of scopesOf(stage)) count(JSON.stringify([scope, name]));
  /** The key of `name` in the nearest scope of `stage` that exports it. */
  const keyOf = (stage: string, name: string) =>
    JSON.stringify([
      scopesOf(stage).find((scope) => exporters.has(JSON.stringify([scope, name]))) ?? null,
      name,
    ]);
  /** Every key a round can resolve; chains longer than this many rounds mean a cycle. */
  const keys = shared.reduce(
    (sum, { template, parent }) =>
      sum +
      template.exports.length +
      template.outputs.length +
      Object.keys(parent?.parameters ?? {}).length,
    0,
  );

  return (target = toElement) => {
    const templates = shared.map(({ model, folded, ...each }) => ({
      ...each,
      local: new Map(
        model.nodes.flatMap((node) => {
          if (node.templateFile !== each.file) return [];
          const element = folded.absorbedBy.get(node.id);
          const resolved = target(
            node,
            element === undefined ? undefined : constructPath(`${folded.stackPath}/${element}`),
          );
          return resolved === undefined ? [] : [[node.logicalId as string, resolved] as const];
        }),
      ),
    }));
    let derived = new Map<string, Refs>();
    const refsOf = (file: string, local: Refs): Refs =>
      new Map([...local, ...(derived.get(file) ?? [])]);
    for (let round = 0; ; round++) {
      if (round > keys + 1)
        throw new InputError(
          "Parameters, Outputs or exports reference each other in a cycle.",
          "Re-run `cdk synth`; CloudFormation rejects circular references, so the assembly is damaged.",
        );
      const next = new Map(templates.map(({ file }) => [file, new Map<string, ConstructPath>()]));
      const into = (file: string) => next.get(file) as Map<string, ConstructPath>;
      const imports = new Map<string, ConstructPath>();
      const localOf = new Map(templates.map(({ file, local }) => [file, local]));
      for (const { file, stage, template, parent, local } of templates) {
        const refs = refsOf(file, local);
        for (const [name, value] of template.exports) {
          const element = only(value, refs);
          if (element === undefined) continue;
          for (const scope of scopesOf(stage)) {
            const key = JSON.stringify([scope, name]);
            if (exporters.get(key) === 1) imports.set(key, element);
          }
        }
        if (parent === undefined) continue;
        const parentRefs = refsOf(parent.file, localOf.get(parent.file) as Refs);
        for (const [name, value] of Object.entries(parent.parameters)) {
          const element = only(value, parentRefs);
          if (element !== undefined) into(file).set(name, element);
        }
        for (const [key, value] of template.outputs) {
          const element = only(value, refs);
          if (element !== undefined)
            into(parent.file).set(outputKey(parent.logicalId, key), element);
        }
      }
      for (const { file, stage, importNames } of templates)
        for (const name of importNames) {
          const element = imports.get(keyOf(stage, name.slice(importKey("").length)));
          if (element !== undefined) into(file).set(name, element);
        }
      if (sameRefs(next, derived)) break;
      derived = next;
    }
    const hiddenExports = new Set<string>();
    for (const { stage, template, hidden } of templates)
      for (const [name, value] of template.exports) {
        const ids = referencedIds(value);
        if (ids.length === 0 || !ids.every((id) => hidden.has(id))) continue;
        for (const scope of scopesOf(stage)) hiddenExports.add(JSON.stringify([scope, name]));
      }
    const hiddenNames = new Set(
      templates
        .flatMap(({ template }) => template.exports.map(([name]) => name))
        .filter((name) => hiddenExports.has(JSON.stringify([null, name]))),
    );
    return templates.map(({ file, stage, template, local, hidden }) => ({
      file,
      template,
      refs: refsOf(file, local),
      hidden: new Set([
        ...hidden,
        ...[...hiddenNames]
          .filter((name) => {
            const key = keyOf(stage, name);
            return exporters.get(key) === 1 && hiddenExports.has(key);
          })
          .map(importKey),
      ]),
    }));
  };
}
