import { byKey } from "./compare.js";
import { InputError } from "./errors.js";
import type { Edge } from "./ir.js";
import { must } from "./must.js";
import { CONTROL_CHARACTERS, RESERVED_IDS } from "./naming.js";
import { keyLines } from "./nearest.js";

export type Confidence = Edge["confidence"];

export const CONFIDENCES: readonly Confidence[] = ["low", "medium", "high"];

/** The default export of `cdk-likec4.config.ts`, as its author writes it. */
export interface UserConfig {
  /**
   * New LikeC4 ids by the construct path that `cdkPath` shows: a module id for a stack,
   * `<module>.<id>` or `<id>` for an element.
   */
  readonly rename?: Readonly<Record<string, string>>;
  /** Titles by LikeC4 id after `rename`: `<module>` or `<module>.<element>`. */
  readonly title?: Readonly<Record<string, string>>;
  /** Descriptions by LikeC4 id after `rename`: `<module>` or `<module>.<element>`. */
  readonly describe?: Readonly<Record<string, string>>;
  readonly relations?: {
    /** Relations below this confidence stay out of model.c4. Default `"medium"`. */
    readonly minConfidence?: Confidence;
  };
}

export interface Rename {
  readonly module: string | undefined;
  readonly id: string;
}

export interface Config {
  readonly file: string;
  readonly rename: ReadonlyMap<string, Rename>;
  readonly title: ReadonlyMap<string, string>;
  readonly describe: ReadonlyMap<string, string>;
  readonly minConfidence: Confidence;
}

export const DEFAULT_CONFIG: Config = {
  file: "cdk-likec4.config.ts",
  rename: new Map(),
  title: new Map(),
  describe: new Map(),
  minConfidence: "medium",
};

const KEYS = ["rename", "title", "describe", "relations"] as const;
const UNSUPPORTED_SPEC_KEYS = ["assembly", "out", "stages", "fold", "kinds", "maskAccountId"];
const RELATIONS_KEYS = ["minConfidence"];
// LikeC4's IdTerminal reads _ before a digit too, but not after a dot, so a relation from another
// module or an instanceOf could not reference such an id: a letter, or _ before a letter, then letters,
// digits and _.
const ID = "(?:[A-Za-z]|_+[A-Za-z])[A-Za-z0-9_]*";
const RENAME = new RegExp(`^(?:(${ID})\\.)?(${ID})$`);

function what(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "an object that is not a plain object";
  return typeof value === "undefined" ? "undefined" : `a ${typeof value}`;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unknownKeys(
  file: string,
  where: string,
  value: Readonly<Record<string, unknown>>,
  known: readonly string[],
): void {
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length > 0)
    throw new InputError(
      [`${file} has unknown keys${where}:`, ...keyLines("", unknown, known)].join("\n"),
      `Use only ${known.join(", ")}${where}.`,
    );
}

function strings(file: string, key: string, value: unknown): Map<string, string> {
  if (value === undefined) return new Map();
  if (!isPlainObject(value))
    throw new InputError(
      `${file} sets ${key} to ${what(value)}.`,
      `Set ${key} to an object whose values are strings, or leave it out.`,
    );
  const found = new Map<string, string>();
  const bad: string[] = [];
  for (const [name, each] of Object.entries(value))
    if (typeof each === "string") found.set(name, each);
    else bad.push(name);
  if (bad.length > 0)
    throw new InputError(
      `${file} sets ${key} ${bad
        .sort()
        .map((name) => `${JSON.stringify(name)} to ${what(value[name])}`)
        .join(", ")}.`,
      `Give each key of ${key} a string.`,
    );
  return found;
}

/** Title or description text: LikeC4 drops one that is blank once control characters are spaces. */
function texts(file: string, key: string, value: unknown): Map<string, string> {
  const map = strings(file, key, value);
  const blank = [...map]
    .filter(([, text]) => text.replace(CONTROL_CHARACTERS, " ").trim() === "")
    .map(([name]) => JSON.stringify(name))
    .sort();
  if (blank.length > 0)
    throw new InputError(
      `${file} sets ${key} ${blank.join(", ")} to a blank string, which LikeC4 does not show.`,
      `Give each key of ${key} text with a visible character, or leave the key out.`,
    );
  return map;
}

function parseRename(file: string, key: string, value: string): Rename {
  const match = RENAME.exec(value);
  if (match === null)
    throw new InputError(
      `${file} renames ${JSON.stringify(key)} to ${JSON.stringify(value)}, which is no LikeC4 id ` +
        "that relations and instanceOf can reference.",
      "Give an id of letters, digits and _ that starts with a letter, or with _ before a letter, " +
        "or <module>.<id> for an element.",
    );
  const module = match[1];
  const id = must(match[2]);
  const reserved = [module, id].find((part) => part !== undefined && RESERVED_IDS.has(part));
  if (reserved !== undefined)
    throw new InputError(
      `${file} renames ${JSON.stringify(key)} to ${JSON.stringify(value)}, but LikeC4 ` +
        `reserves ${reserved}.`,
      "Choose another id; LikeC4 does not accept its keywords as ids.",
    );
  return { module, id };
}

function parseMinConfidence(file: string, value: unknown): Confidence {
  if (value === undefined) return DEFAULT_CONFIG.minConfidence;
  if (!isPlainObject(value))
    throw new InputError(
      `${file} sets relations to ${what(value)}.`,
      'Set relations to an object such as { minConfidence: "medium" }, or leave it out.',
    );
  unknownKeys(file, " in relations", value, RELATIONS_KEYS);
  const { minConfidence } = value;
  if (minConfidence === undefined) return DEFAULT_CONFIG.minConfidence;
  const found = CONFIDENCES.find((confidence) => confidence === minConfidence);
  if (found === undefined)
    throw new InputError(
      `${file} sets relations.minConfidence to ${typeof minConfidence === "string" ? JSON.stringify(minConfidence) : what(minConfidence)}.`,
      `Set it to one of ${CONFIDENCES.map((each) => JSON.stringify(each)).join(", ")}.`,
    );
  return found;
}

export function parseConfig(value: unknown, file: string): Config {
  if (!isPlainObject(value))
    throw new InputError(
      `${file} exports ${what(value)} as its default export.`,
      "Export the settings as an object: export default defineConfig({ ... }).",
    );
  const notYet = Object.keys(value)
    .filter((key) => UNSUPPORTED_SPEC_KEYS.includes(key))
    .sort();
  if (notYet.length > 0)
    throw new InputError(
      `${file} sets ${notYet.join(", ")}, which this version of cdk-likec4 does not support yet.`,
      `Remove ${notYet.length === 1 ? "it" : "them"}; this version reads only ${KEYS.join(", ")}.` +
        (notYet.some((key) => key === "assembly" || key === "out")
          ? " Pass the cloud assembly and the output directory with --assembly and --out."
          : ""),
    );
  unknownKeys(file, "", value, KEYS);
  return {
    file,
    rename: new Map(
      [...strings(file, "rename", value.rename)]
        .sort(byKey)
        .map(([key, to]) => [key, parseRename(file, key, to)]),
    ),
    title: texts(file, "title", value.title),
    describe: texts(file, "describe", value.describe),
    minConfidence: parseMinConfidence(file, value.relations),
  };
}
