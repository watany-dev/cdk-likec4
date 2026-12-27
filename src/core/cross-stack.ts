import type { CfnResource, StackLayout, StackTemplate, Template } from "./assembly.js";
import { InputError } from "./errors.js";
import type { Folded } from "./fold.js";
import { importKey, outputKey, outputOf, referencedIds, references } from "./cfn-values.js";
import type { Reference } from "./cfn-values.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Json, Model, Node } from "./ir.js";
import { must } from "./must.js";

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
   * The logical ids that a template hides, by template file, with each parameter, nested stack's
   * output and import whose value names only hidden resources.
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

const referenceKey = (file: string, id: string) => JSON.stringify([file, id]);

/** A reference of the template `file` that passes a value on, and the `referenceKey`s in the value. */
interface Passed {
  readonly file: string;
  readonly id: string;
  readonly names: readonly string[];
}

/** By `referenceKey`. */
type PassedOn = ReadonlyMap<string, Passed>;

const passed = (file: string, id: string, from: string, value: Json) =>
  [
    referenceKey(file, id),
    { file, id, names: referencedIds(value).map((each) => referenceKey(from, each)) },
  ] as const;

/**
 * The references that pass a value on between the templates of one stack: a nested stack's
 * parameter passes the value its parent gives, and a parent's `outputKey` the value of the nested
 * stack's output, or the stack itself when the assembly has no template of it.
 */
export function passedInStack(
  templates: readonly Pick<StackTemplate, "file" | "template" | "parent">[],
): PassedOn {
  return new Map(
    templates.flatMap(({ file, template, parent }) => [
      ...outsideOutputs(template).map(([key, stack]) => passed(file, key, file, { Ref: stack })),
      ...(parent === undefined
        ? []
        : [
            ...Object.entries(parent.parameters).map(([name, value]) =>
              passed(file, name, parent.file, value),
            ),
            ...template.outputs.map(([name, value]) =>
              passed(parent.file, outputKey(parent.logicalId, name), file, value),
            ),
          ]),
    ]),
  );
}

/**
 * `own`, what each template's logical ids name, by template file, plus each reference of `passedOn`
 * that names exactly one path. A reference names all that the references in its value name, so one
 * that names several leaves every value that holds it unresolved too, and the order of the
 * templates does not matter. References that name each other in a cycle are left to
 * `resolveStacks`, which stops on them.
 */
export function followPassed(
  passedOn: PassedOn,
  own: ReadonlyMap<string, Refs>,
): ReadonlyMap<string, Refs> {
  const resources = new Map(
    [...own].flatMap(([file, refs]) =>
      [...refs].map(([id, path]) => [referenceKey(file, id), path] as const),
    ),
  );
  const named = new Map<string, ReadonlySet<ConstructPath>>();
  const follow = (key: string): ReadonlySet<ConstructPath> => {
    const known = named.get(key);
    if (known !== undefined) return known;
    const paths = new Set<ConstructPath>();
    named.set(key, paths);
    const resource = resources.get(key);
    if (resource !== undefined) return paths.add(resource);
    for (const name of passedOn.get(key)?.names ?? [])
      for (const path of follow(name)) paths.add(path);
    return paths;
  };
  const refs = new Map([...own].map(([file, each]) => [file, new Map(each)]));
  for (const [key, { file, id }] of passedOn) {
    const [path, ...others] = follow(key);
    if (path !== undefined && others.length === 0) must(refs.get(file)).set(id, path);
  }
  return refs;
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

/** A template with what each of its references names, in any template. */
export interface LinkedTemplate {
  readonly template: Template;
  /** Reference → full construct path of the element that holds the resource it names. */
  readonly refs: ReadonlyMap<string, ConstructPath>;
  /** Reference → full construct path of the resource it names. */
  readonly resources: ReadonlyMap<string, ConstructPath>;
}

/**
 * The `outputKey`s that a template reads of stacks the assembly has no template of, such as one of
 * a `TemplateURL`, each with the logical id of its stack: such an output names the stack itself.
 */
function outsideOutputs({
  resources,
  outputs,
  nestedStacks,
}: Template): readonly (readonly [key: string, stack: string])[] {
  const nested = new Set(nestedStacks.map(([logicalId]) => logicalId));
  return references([
    ...resources.map(({ properties }) => properties),
    ...outputs.map(([, value]) => value),
  ]).flatMap((reference) => {
    const read = outputOf(reference);
    return read === undefined || nested.has(read.stack)
      ? []
      : [[outputKey(read.stack, read.output), read.stack] as const];
  });
}

export interface Located {
  readonly file: string;
  readonly resource: CfnResource;
  /** Whether the reference to it passes through an import. */
  readonly imported: boolean;
}

/**
 * The resources that a value of a template names, following a nested stack's `Parameters` and
 * `Outputs` and the one export of each import to what the passed values name. With `"ref"`, only
 * `Ref` names a resource, and `Fn::GetAtt` of its attributes does not.
 */
export function resourceLookup(
  templates: readonly (Omit<StagedTemplate, "stage"> &
    Pick<StackTemplate, "parent"> & { readonly stage?: string })[],
  by: "any" | "ref" = "any",
): (file: string, value: Json | undefined) => Located[] {
  const staged = templates.map((each) => ({
    ...each,
    stage: each.stage ?? "",
    byId: new Map(each.template.resources.map((resource) => [resource.logicalId, resource])),
    outputs: new Map(each.template.outputs),
  }));
  const byFile = new Map(staged.map((each) => [each.file, each]));
  const childOf = new Map(
    staged.flatMap((each) =>
      each.parent === undefined
        ? []
        : [[JSON.stringify([each.parent.file, each.parent.logicalId]), each] as const],
    ),
  );
  const exported = exportLookup(staged);
  const locate = (
    file: string,
    reference: Reference,
    seen: ReadonlySet<string>,
    imported: boolean,
  ): readonly Located[] => {
    const key = JSON.stringify([file, reference]);
    // A cycle of references names nothing; `resolveStacks` reports it.
    if (seen.has(key)) return [];
    const through = (into: string, value: Json | undefined, byImport = imported) =>
      references(value).flatMap((inner) => locate(into, inner, new Set([...seen, key]), byImport));
    const { byId, parent, stage } = must(byFile.get(file));
    const output = outputOf(reference);
    if (output !== undefined) {
      const child = childOf.get(JSON.stringify([file, output.stack]));
      if (child !== undefined) return through(child.file, child.outputs.get(output.output));
    }
    if ("importName" in reference) {
      const found = exported(stage, reference.importName);
      return found === undefined ? [] : through(found.file, found.value, true);
    }
    if ("resource" in reference) {
      const resource = by === "any" ? byId.get(reference.resource) : undefined;
      return resource === undefined ? [] : [{ file, resource, imported }];
    }
    const resource = byId.get(reference.ref);
    if (resource !== undefined) return [{ file, resource, imported }];
    return parent === undefined ? [] : through(parent.file, parent.parameters[reference.ref]);
  };
  return (file, value) =>
    references(value).flatMap((reference) => locate(file, reference, new Set(), false));
}

/**
 * Each template resolves its own logical ids. A reference that crosses templates resolves when its
 * value, followed through every template, names exactly one element (`AWS::Region` and other pseudo
 * parameters name none):
 * - the `importKey` of an export name, to its value, when exactly one export in the importing
 *   template's Stage has that name, or, when its Stage has none, exactly one in the assembly;
 * - a nested stack's parameter, to the value its parent passes in `Parameters`;
 * - the `outputKey` of a parent's `Fn::GetAtt` of a nested stack's output, to the output's value.
 * References that name each other in a cycle, even through values that never change, are an
 * `InputError`. Every other reference stays unresolved.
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
      importNames: new Set(
        references([
          ...each.template.resources.map(({ properties }) => properties),
          ...each.template.outputs.map(([, value]) => value),
        ]).flatMap((reference) => ("importName" in reference ? [reference.importName] : [])),
      ),
      stage: layout.stagePath ?? "",
    })),
  );
  const lookup = exportLookup(shared);
  const passedOn = new Map([
    ...passedInStack(shared),
    ...shared.flatMap(({ file, stage, importNames }) =>
      [...importNames].flatMap((name) => {
        const found = lookup(stage, name);
        return found === undefined ? [] : [passed(file, importKey(name), found.file, found.value)];
      }),
    ),
  ]);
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
    for (const next of passedOn.get(key)?.names ?? []) visit(next);
    path.delete(key);
    done.add(key);
  };
  for (const key of passedOn.keys()) visit(key);

  const resolve = (target: Target = toElement): ((file: string) => Refs) => {
    const own = new Map(
      shared.map(({ file, model, folded }) => [
        file,
        new Map(
          model.nodes.flatMap((node) => {
            if (node.templateFile !== file) return [];
            const element = folded.absorbedBy.get(node.id);
            const named = target(
              node,
              element === undefined ? undefined : constructPath(`${folded.stackPath}/${element}`),
            );
            return named === undefined ? [] : [[must(node.logicalId), named] as const];
          }),
        ),
      ]),
    );
    const refs = followPassed(passedOn, own);
    return (file) => must(refs.get(file));
  };
  const hidden = new Map(shared.map(({ file, hidden: own }) => [file, new Set(own)]));
  const hiddenKeys = new Set(
    shared.flatMap(({ file, hidden: own }) => [...own].map((id) => referenceKey(file, id))),
  );
  // `done` holds what a value names before the reference that passes the value on.
  for (const key of done) {
    const reference = passedOn.get(key);
    if (reference === undefined || reference.names.length === 0) continue;
    if (!reference.names.every((name) => hiddenKeys.has(name))) continue;
    hiddenKeys.add(key);
    must(hidden.get(reference.file)).add(reference.id);
  }
  return { resolve, hidden: (file) => hidden.get(file) ?? new Set() };
}
