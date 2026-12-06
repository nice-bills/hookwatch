/** Error caused by bad user input, not by the RPC. Rendered without a stack. */
export class UserInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserInputError";
  }
}
