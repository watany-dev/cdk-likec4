/** What a `catch` caught, as an Error. Anything else is no failure of the code in the `try`, so it is thrown again. */
export function asError(error: unknown): Error {
  if (error instanceof Error) return error;
  throw error;
}

/** An input problem the user can fix. The CLI maps it to exit code 2. */
export class InputError extends Error {
  override readonly name = "InputError";

  constructor(cause: string, fix: string) {
    super(`${cause}\nFix: ${fix}`);
  }
}
