import { loadConfig } from "./config.js";
import { createAppServer } from "./server.js";

async function main() {
  const config = loadConfig();
  const instance = await createAppServer({ config });
  const { port } = await instance.listen(config.port);

  console.log(
    `[freeze-frame-negotiator] Listening on http://localhost:${port} | LLM=${instance.llm.mode} | DB=${instance.repo.backend}`
  );

  const shutdown = async () => {
    console.log("[freeze-frame-negotiator] Shutting down gracefully...");
    await instance.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[freeze-frame-negotiator] Fatal startup error:", err);
  process.exit(1);
});
