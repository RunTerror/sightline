import { env } from "./config/env";
import { createServer } from "./server";

const app = createServer();

app.listen(env.port, () => {
  console.log(`cattery-server listening on http://localhost:${env.port}`);
});
