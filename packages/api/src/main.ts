import { startServer } from "./server.ts";

const port = Number(process.env["PORT"] ?? 3001);
await startServer(port);
