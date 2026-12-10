/** An input problem the user can fix. The CLI maps it to exit code 2. */
export class InputError extends Error {
  override readonly name = "InputError";

  constructor(cause: string, fix: string) {
    super(`${cause}\nFix: ${fix}`);
  }
}
