import type { Request, Response, NextFunction } from "express";

// Thrown by services to produce a specific status + `{ error }` body instead
// of a generic 500. Express 5 forwards rejected route promises here.
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  // express.raw's body limit (the local upload sink) rejects with this shape.
  if (isBodyTooLarge(err)) {
    res.status(400).json({ error: "photo is too large" });
    return;
  }
  console.error(err);
  const message = err instanceof Error ? err.message : "Internal Server Error";
  res.status(500).json({ error: message });
}

function isBodyTooLarge(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { type?: string }).type === "entity.too.large"
  );
}
