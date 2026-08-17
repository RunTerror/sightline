import express, { type Express } from "express";
import { authRouter } from "./modules/auth/auth.routes";
import { catchesRouter } from "./modules/catches/catches.routes";
import { uploadsRouter } from "./modules/uploads/uploads.routes";
import { requestLogger } from "./middleware/request-logger";
import { errorHandler } from "./middleware/error-handler";
import { UPLOADS_DIR } from "./storage";

export function createServer(): Express {
  const app = express();

  // Log every request (method, path, status, duration, client IP).
  app.use(requestLogger);

  // Better Auth must be mounted BEFORE express.json() because it consumes the raw body.
  app.use(authRouter);

  app.use(express.json());

  // Serve uploaded photos. photoUrl values point here.
  app.use("/uploads", express.static(UPLOADS_DIR));

  app.use("/api/uploads", uploadsRouter);
  app.use("/api/catches", catchesRouter);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use(errorHandler);

  return app;
}
