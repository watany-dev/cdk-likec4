export type InputErrorCode =
  | "invalid-input"
  | "missing-path-metadata"
  | "unknown-resource-path"
  | "multiple-stacks"
  | "nested-assembly"
  | "empty-id"
  | "id-collision";

/** Bad cloud assembly or arguments: the user can fix it, so the CLI exits 2. */
export class InputError extends Error {
  override readonly name = "InputError";
  constructor(
    readonly code: InputErrorCode,
    message: string,
  ) {
    super(message);
  }
}
