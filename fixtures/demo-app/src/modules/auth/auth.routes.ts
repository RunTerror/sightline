import { Router } from "express";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./auth";

export const authRouter = Router();

authRouter.all("/api/auth/*splat", toNodeHandler(auth));
