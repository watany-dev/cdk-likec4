import { InputError } from "./errors.js";
import { maskAccountIds } from "./mask.js";

/**
 * Words that LikeC4 1.61 rejects as element ids (checked with `likec4 validate`).
 * Only words that a lowerCamelCase id can produce are listed.
 */
export const RESERVED_IDS: ReadonlySet<string> = new Set([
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
  const id = words
    .map((word, index) =>
      index === 0 ? lowerLeadingAcronym(word) : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join("");
  if (!/[A-Za-z0-9]/.test(id))
    throw new InputError(
      `Construct path ${JSON.stringify(path)} has no letters or digits to build a LikeC4 id from.`,
      "Rename the construct so that its id contains a letter or digit.",
    );
  return /^[0-9]/.test(id) || RESERVED_IDS.has(id) ? `_${id}` : id;
}

/** The LikeC4 id of a stack's module: its masked construct id. */
export function moduleIdOf(stackPath: string): string {
  return toId(maskAccountIds(stackPath).split("/").at(-1) as string);
}

/** The LikeC4 id of an element in its module, from its stack-relative construct path. */
export function elementIdOf(path: string): string {
  return toId(maskAccountIds(path));
}
