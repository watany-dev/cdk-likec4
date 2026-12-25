import { join, sep } from "node:path";

/** `path` as messages print it: with `/` on every OS, so a message reads the same on each. */
export const slashed = (path: string): string => path.replaceAll(sep, "/");

/** `join` for messages. */
export const showPath = (...parts: readonly string[]): string => slashed(join(...parts));
