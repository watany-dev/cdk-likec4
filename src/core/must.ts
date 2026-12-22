/**
 * `value`, which the caller knows is not undefined for a reason that the types cannot tell: the map
 * was filled from the same list, or the group is not optional in the regular expression that matched.
 * Throws when that is wrong, so that `undefined` never reaches the output. Not for what an input can
 * leave out: that is an `InputError`, or a case of its own.
 */
export function must<T>(value: T | undefined): T {
  if (value === undefined)
    throw new Error(
      "Internal error: a value that cdk-likec4 always sets is missing. " +
        "Please report it at https://github.com/watany-dev/cdk-likec4/issues with this stack trace.",
    );
  return value;
}
