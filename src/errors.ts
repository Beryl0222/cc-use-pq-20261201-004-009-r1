export class Problem extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "Problem";
  }
}

export function invalid(message: string, details?: unknown): never {
  throw new Problem(422, "invalid_input", message, details);
}

export function conflict(code: string, message: string, details?: unknown): never {
  throw new Problem(409, code, message, details);
}

export function missing(entity: string): never {
  throw new Problem(404, "not_found", `没有找到${entity}`);
}
