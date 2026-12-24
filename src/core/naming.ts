import type { Config, Rename } from "./config.js";
import { byKey } from "./compare.js";
import { InputError } from "./errors.js";
import { constructPath } from "./ir.js";
import type { ConstructPath } from "./ir.js";
import { maskAccountIds } from "./mask.js";
import { must } from "./must.js";
import { keyLines } from "./nearest.js";

/**
 * Words that LikeC4 1.61 rejects as element ids (checked with `likec4 validate`): those that a
 * lowerCamelCase id can produce, and the capitalized ones, which only `rename` can give.
 */
export const RESERVED_IDS: ReadonlySet<string> = new Set([
  "BottomTop",
  "LeftRight",
  "RightLeft",
  "TopBottom",
  "and",
  "autoLayout",
  "border",
  "color",
  "deploymentNode",
  "description",
  "descriptionFile",
  "dynamic",
  "dynamicPredicateGroup",
  "exclude",
  "extend",
  "extends",
  "false",
  "from",
  "global",
  "head",
  "icon",
  "iconColor",
  "iconPosition",
  "iconSize",
  "icons",
  "import",
  "include",
  "includeAncestors",
  "instanceOf",
  "is",
  "it",
  "kind",
  "likec4lib",
  "line",
  "link",
  "metadata",
  "multiple",
  "navigateTo",
  "not",
  "notation",
  "notes",
  "of",
  "opacity",
  "or",
  "order",
  "padding",
  "predicate",
  "predicateGroup",
  "rank",
  "rgb",
  "rgba",
  "shape",
  "size",
  "sizing",
  "specification",
  "style",
  "styleGroup",
  "summary",
  "tag",
  "tail",
  "technology",
  "textSize",
  "this",
  "title",
  "true",
  "variant",
  "view",
  "views",
  "where",
  "with",
]);

function lowerLeadingAcronym(word: string): string {
  const upper = /^[A-Z]+/.exec(word)?.[0] ?? "";
  const keep = upper.length > 1 && /^[a-z]/.test(word.slice(upper.length)) ? 1 : 0;
  return upper.slice(0, upper.length - keep).toLowerCase() + word.slice(upper.length - keep);
}

/**
 * lowerCamelCase id from a construct path or id: characters other than `[A-Za-z0-9_]` separate words.
 * A leading digit or a LikeC4 keyword gets a `_` prefix.
 */
export function toId(path: string): string {
  const words = path.split(/[^A-Za-z0-9_]+/).filter((word) => word !== "");
  // Joining words can put an account ID written with separators (`1234-5678-9012`) back together.
  const id = words
    .map((word, index) =>
      index === 0 ? lowerLeadingAcronym(word) : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join("")
    .replace(/[0-9]{12}/g, "");
  if (!/[A-Za-z0-9]/.test(id))
    throw new InputError(
      `Construct path ${JSON.stringify(path)} has no letters or digits to build a LikeC4 id from.`,
      "Rename the construct so that its id contains a letter or digit.",
    );
  return /^[0-9]/.test(id) || RESERVED_IDS.has(id) ? `_${id}` : id;
}

/** The LikeC4 id of a stack's module: its masked construct id. */
export function moduleIdOf(stackPath: string): string {
  return toId(must(maskAccountIds(stackPath).split("/").at(-1)));
}

/** The LikeC4 id of an element in its module, from its stack-relative construct path. */
export function elementIdOf(path: string): string {
  return toId(maskAccountIds(path));
}

// oxlint-disable-next-line no-control-regex -- control characters are what this matches
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

export interface Name {
  readonly id: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
}

export interface Names {
  readonly modules: ReadonlyMap<ConstructPath, Name>;
  readonly elements: ReadonlyMap<ConstructPath, Name>;
}

export interface NamedStack {
  readonly stackPath: ConstructPath;
  readonly elements: readonly { readonly path: ConstructPath }[];
  readonly containers?: readonly ConstructPath[];
}

function containerOf(
  path: string,
  containers: readonly ConstructPath[],
): ConstructPath | undefined {
  return containers
    .filter((container) => path.startsWith(`${container}/`))
    .sort((a, b) => b.length - a.length)[0];
}

const shown = (text: string | undefined) =>
  text === undefined ? undefined : maskAccountIds(text).replace(CONTROL_CHARACTERS, " ");

export function names(stacks: readonly NamedStack[], config: Config): Names {
  const { file } = config;
  const paths = stacks.flatMap(({ stackPath, elements, containers = [] }) => [
    stackPath,
    ...[...containers, ...elements.map(({ path }) => path)].map((path) =>
      constructPath(`${stackPath}/${path}`),
    ),
  ]);
  const renames = new Map<ConstructPath, readonly [key: string, to: Rename]>();
  const unknown: string[] = [];
  for (const [key, to] of [...config.rename].sort(byKey)) {
    const named = paths.filter((path) => path === key || maskAccountIds(path) === key);
    const [path] = named;
    if (path === undefined) unknown.push(key);
    else if (named.length > 1)
      throw new InputError(
        `${file} renames ${JSON.stringify(key)}, which names ${named.length} constructs whose ` +
          "paths differ only in account IDs.",
        "Write the account ID in the key instead of ************.",
      );
    else {
      const other = renames.get(path);
      if (other !== undefined)
        throw new InputError(
          `${file} renames ${path} twice, as ${JSON.stringify(other[0])} and as ${JSON.stringify(key)}.`,
          "Keep one of the two keys.",
        );
      renames.set(path, [key, to]);
    }
  }
  const moduleIds = new Map<ConstructPath, string>();
  const elementIds = new Map<ConstructPath, readonly [module: string, id: string]>();
  for (const { stackPath, elements, containers = [] } of stacks) {
    const stack = renames.get(stackPath);
    if (stack?.[1].module !== undefined)
      throw new InputError(
        `${file} renames the stack ${JSON.stringify(stack[0])} to ` +
          `${JSON.stringify(`${stack[1].module}.${stack[1].id}`)}, ` +
          "but a module id has no dot.",
        "Give the stack a module id alone; <module>.<id> is for an element.",
      );
    const moduleId = stack?.[1].id ?? moduleIdOf(stackPath);
    moduleIds.set(stackPath, moduleId);
    const idOf = (path: ConstructPath, relative: string): string => {
      const renamed = renames.get(constructPath(`${stackPath}/${path}`));
      if (renamed?.[1].module !== undefined && renamed[1].module !== moduleId)
        throw new InputError(
          `${file} renames ${JSON.stringify(renamed[0])} to ` +
            `${JSON.stringify(`${renamed[1].module}.${renamed[1].id}`)}, ` +
            `but the element is in the module ${moduleId}.`,
          `Write ${moduleId}.${renamed[1].id}, or the element id alone.`,
        );
      return renamed?.[1].id ?? elementIdOf(relative);
    };
    const containerIds = new Map(containers.map((path) => [path, idOf(path, path)]));
    for (const path of [...containers, ...elements.map((element) => element.path)]) {
      const own = containerIds.get(path);
      const container = own === undefined ? containerOf(path, containers) : undefined;
      const id =
        own ??
        (container === undefined
          ? idOf(path, path)
          : `${must(containerIds.get(container))}.${idOf(path, path.slice(container.length + 1))}`);
      elementIds.set(constructPath(`${stackPath}/${path}`), [moduleId, id]);
    }
  }
  const known = new Set([
    ...moduleIds.values(),
    ...[...elementIds.values()].map(([module, id]) => `${module}.${id}`),
  ]);
  const missing = (keys: ReadonlyMap<string, string>) =>
    [...keys.keys()].filter((key) => !known.has(key));
  const problems = [
    ...keyLines("rename ", unknown, paths.map(maskAccountIds)),
    ...keyLines("title ", missing(config.title), [...known]),
    ...keyLines("describe ", missing(config.describe), [...known]),
  ];
  if (problems.length > 0)
    throw new InputError(
      [`${file} has keys that name nothing in the cloud assembly:`, ...problems].join("\n"),
      "Key rename by a cdkPath of model.c4 (a stack or an element), and title and describe by a " +
        "LikeC4 id after rename: <module> or <module>.<element>.",
    );
  const name = (id: string, key: string): Name => ({
    id,
    title: shown(config.title.get(key)),
    description: shown(config.describe.get(key)),
  });
  return {
    modules: new Map([...moduleIds].map(([path, id]) => [path, name(id, id)])),
    elements: new Map(
      [...elementIds].map(([path, [module, id]]) => [path, name(id, `${module}.${id}`)]),
    ),
  };
}
