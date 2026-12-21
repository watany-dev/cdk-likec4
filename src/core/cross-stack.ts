import type { StackLayout, StackTemplate, Template } from "./assembly.js";
import { InputError } from "./errors.js";
import { compare } from "./compare.js";
import type { Folded } from "./fold.js";
import { importKey, outputKey, referencedIds } from "./cfn-values.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Json, Model, Node } from "./ir.js";

export interface FoldedStack {
  readonly layout: StackLayout;
  /** The templates with CDK's internals hidden, and the logical ids hidden from each. */
  readonly templates: readonly (StackTemplate & { readonly hidden: ReadonlySet<string> })[];
  readonly model: Model;
  readonly folded: Folded;
}

export interface ResolvedTemplate {
  readonly file: string;
  readonly template: Template;
  /** Reference → what the resolver's target gives for the resource it names. */
  readonly refs: ReadonlyMap<string, ConstructPath>;
  readonly hidden: ReadonlySet<string>;
}

export interface Resolver {
  readonly resolve: (target?: Target) => (file: string) => ReadonlyMap<string, ConstructPath>;
  /**
   * The logical ids that a template hides, by template file, with the `importKey` of each export
   * that it imports and whose value names only hidden resources.
   */
  readonly hidden: (file: string) => ReadonlySet<string>;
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

export interface StagedTemplate {
  readonly file: string;
  /** Construct path of the innermost Stage around the template's stack, `""` outside Stages. */
  readonly stage: string;
  readonly template: Template;
}

/** The export that an import resolves to: the exporting template's file and the export's value. */
export interface Exported {
  readonly file: string;
  readonly value: Json;
}

/**
 * The one export that an import of `name` from a template in `stage` resolves to (INV-16, INV-21):
 * the nearest scope that exports `name` (the template's Stage, each Stage around it, then the whole
 * assembly) must export it exactly once, or the import resolves to nothing.
 */
export function exportLookup(
  templates: readonly StagedTemplate[],
): (stage: string, name: string) => Exported | undefined {
  const scopesOf = (stage: string): (string | null)[] => {
    const parts = stage.split("/");
    return [...parts.map((_, i) => parts.slice(0, parts.length - i).join("/")), null];
  };
  const byScope = new Map<string, Exported[]>();
  for (const { file, stage, template } of templates)
    for (const [name, value] of template.exports)
      for (const scope of scopesOf(stage)) {
        const key = JSON.stringify([scope, name]);
        byScope.set(key, [...(byScope.get(key) ?? []), { file, value }]);
      }
  return (stage, name) => {
    const found = scopesOf(stage)
      .map((scope) => byScope.get(JSON.stringify([scope, name])))
      .find((each) => each !== undefined);
    return found?.length === 1 ? found[0] : undefined;
  };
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
 * until nothing changes, so references that name each other in a cycle, even through values that
 * never change, are an `InputError`. Every other reference stays unresolved.
 *
 * `resolve(target)` gives each template's references, by template file, resolved to what `target`
 * gives for the resource each names; the work that does not depend on `target`, such as finding
 * each template's imports, is done once for every call.
 */
export function resolveStacks(stacks: readonly FoldedStack[]): Resolver {
  const shared = stacks.flatMap(({ layout, templates, model, folded }) =>
    templates.map((each) => ({
      ...each,
      model,
      folded,
      importNames: [
        ...new Set(
          referencedIds([
            ...each.template.resources.map(({ properties }) => properties),
            ...each.template.outputs.map(([, value]) => value),
          ]),
        ),
      ].filter((name) => name.startsWith(importKey(""))),
      stage: layout.stagePath ?? "",
    })),
  );
  const lookup = exportLookup(shared);
  const exportOf = (stage: string, name: string) => lookup(stage, name.slice(importKey("").length));
  /**
   * The references that each resolved reference's value names, both as `[file, id]` keys: a nested
   * stack's parameter names its parent's, a parent's `outputKey` names the nested stack's, and an
   * import names those of the one export it resolves to.
   */
  const dependsOn = new Map<string, string[]>();
  const link = (file: string, key: string, from: string, value: Json) =>
    dependsOn.set(
      JSON.stringify([file, key]),
      referencedIds(value).map((id) => JSON.stringify([from, id])),
    );
  for (const { file, template, parent } of shared) {
    if (parent === undefined) continue;
    for (const [name, value] of Object.entries(parent.parameters))
      link(file, name, parent.file, value);
    for (const [key, value] of template.outputs)
      link(parent.file, outputKey(parent.logicalId, key), file, value);
  }
  for (const { file, stage, importNames } of shared)
    for (const name of importNames) {
      const found = exportOf(stage, name);
      if (found !== undefined) link(file, name, found.file, found.value);
    }
  const done = new Set<string>();
  const path = new Set<string>();
  const visit = (key: string): void => {
    if (path.has(key))
      throw new InputError(
        "Parameters, Outputs or exports reference each other in a cycle.",
        "Re-run `cdk synth`; CloudFormation rejects circular references, so the assembly is damaged.",
      );
    if (done.has(key)) return;
    path.add(key);
    for (const next of dependsOn.get(key) ?? []) visit(next);
    path.delete(key);
    done.add(key);
  };
  for (const key of dependsOn.keys()) visit(key);

  const resolve = (target: Target = toElement): ((file: string) => Refs) => {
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
    // Merged once per round: an import reads all of its exporting template's references.
    const merged = () =>
      new Map(
        templates.map(({ file, local }) => [
          file,
          new Map([...local, ...(derived.get(file) ?? [])]),
        ]),
      );
    let current = merged();
    const refsOf = (file: string) => current.get(file) as Refs;
    for (;;) {
      const next = new Map(templates.map(({ file }) => [file, new Map<string, ConstructPath>()]));
      const into = (file: string) => next.get(file) as Map<string, ConstructPath>;
      for (const { file, template, parent } of templates) {
        const refs = refsOf(file);
        if (parent === undefined) continue;
        const parentRefs = refsOf(parent.file);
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
          const found = exportOf(stage, name);
          const element = found === undefined ? undefined : only(found.value, refsOf(found.file));
          if (element !== undefined) into(file).set(name, element);
        }
      if (sameRefs(next, derived)) break;
      derived = next;
      current = merged();
    }
    return refsOf;
  };
  const hiddenIn = new Map(shared.map(({ file, hidden: own }) => [file, own]));
  /** An export whose value names only resources its template hides. */
  const hides = ({ file, value }: Exported) => {
    const ids = referencedIds(value);
    const own = hiddenIn.get(file) as ReadonlySet<string>;
    return ids.length > 0 && ids.every((id) => own.has(id));
  };
  const hidden = new Map(
    shared.map(({ file, stage, importNames, hidden: own }) => [
      file,
      new Set([
        ...own,
        ...importNames.filter((name) => {
          const found = exportOf(stage, name);
          return found !== undefined && hides(found);
        }),
      ]),
    ]),
  );
  return { resolve, hidden: (file) => hidden.get(file) ?? new Set() };
}
