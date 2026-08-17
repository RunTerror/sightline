import type { Request, Response, NextFunction } from "express";

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";

// Colorize the status code by class for quick scanning.
function statusColor(status: number): string {
  if (status >= 500) return "\x1b[31m"; // red
  if (status >= 400) return "\x1b[33m"; // yellow
  if (status >= 300) return "\x1b[36m"; // cyan
  return "\x1b[32m"; // green
}

// Logs one line per request when the response finishes:
//   12:34:56  POST /api/encounters  201  42ms  ::1
export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const start = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const time = new Date().toISOString().slice(11, 19);
    const ip = req.ip ?? req.socket.remoteAddress ?? "-";
    const c = statusColor(res.statusCode);
    console.log(
      `${DIM}${time}${RESET}  ${req.method} ${req.originalUrl}  ` +
        `${c}${res.statusCode}${RESET}  ${ms.toFixed(1)}ms  ${DIM}${ip}${RESET}`
    );
  });
  next();
}
