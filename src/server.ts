import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import { AppConfig, loadConfig, resolveEffectiveLlmProvider } from "./config.js";
import { DashboardHub } from "./dashboardHub.js";
import { createSessionRepository, SessionRepository } from "./db.js";
import { CallSessionController } from "./engine.js";
import { createLlmClient, LlmClient } from "./llm.js";
import { SCENARIOS } from "./scenarios.js";
import { buildConversationRelayTwiml, validateTwilioSignature } from "./twiml.js";
import { SessionRecord } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ServerInstance {
  app: express.Express;
  server: http.Server;
  repo: SessionRepository;
  llm: LlmClient;
  dashboard: DashboardHub;
  listen(port?: number): Promise<{ port: number }>;
  close(): Promise<void>;
}

export interface CreateServerOptions {
  config?: AppConfig;
  llm?: LlmClient;
  repo?: SessionRepository;
  mockDelayMs?: number;
}

export async function createAppServer(options: CreateServerOptions = {}): Promise<ServerInstance> {
  const config = options.config ?? loadConfig();
  const llm = options.llm ?? createLlmClient(config, { mockDelayMs: options.mockDelayMs });
  const repo = options.repo ?? (await createSessionRepository(config.databaseUrl));
  const dashboard = new DashboardHub();
  const activeControllers = new Set<CallSessionController>();

  const app = express();
  app.set("trust proxy", true);
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  const publicDir = path.resolve(__dirname, "..", "public");
  app.use(express.static(publicDir));

  const getActiveSessions = (): SessionRecord[] => {
    const sessions: SessionRecord[] = [];
    for (const ctrl of activeControllers) {
      const s = ctrl.getSession();
      if (s) sessions.push(structuredClone(s));
    }
    return sessions;
  };

  // Health endpoint
  app.get("/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      service: "freeze-frame-negotiator",
      activeCalls: activeControllers.size,
      mode: llm.mode,
      dbBackend: repo.backend,
      llmProvider: resolveEffectiveLlmProvider(config),
    });
  });

  // Scenarios metadata for Dashboard & Simulator
  app.get("/api/scenarios", (_req: Request, res: Response) => {
    res.json({
      scenarios: Object.values(SCENARIOS).map((s) => ({
        id: s.id,
        dtmfDigit: s.dtmfDigit,
        title: s.title,
        shortName: s.shortName,
        stakesLabel: s.stakesLabel,
        maxAnnualStakesUsd: s.maxAnnualStakesUsd,
        opponentName: s.opponentName,
        opponentRole: s.opponentRole,
      })),
    });
  });

  // Past & active sessions + scorecards
  app.get("/api/sessions", async (_req: Request, res: Response) => {
    const sessions = await repo.listSessions(40);
    res.json({ sessions });
  });

  app.get("/api/sessions/:callSid", async (req: Request, res: Response) => {
    const session = await repo.getSession(String(req.params.callSid));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json({ session });
  });

  // Twilio ConversationRelay TwiML webhook (GET & POST)
  const handleTwiml = (req: Request, res: Response) => {
    const host = config.publicHost || req.get("host") || `localhost:${config.port}`;
    const proto = req.get("x-forwarded-proto") || req.protocol || "https";

    if (req.method === "POST" && config.twilioValidateSignature) {
      const signature = req.get("x-twilio-signature");
      const fullUrl = `${proto}://${host}${req.originalUrl}`;
      const params = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
        string,
        string
      >;
      if (!config.twilioAuthToken || !validateTwilioSignature(config.twilioAuthToken, signature, fullUrl, params)) {
        res.status(403).type("text/plain").send("Invalid Twilio signature");
        return;
      }
    }

    const wsProtocol = proto === "http" && host.startsWith("localhost") ? "ws" : "wss";
    const wsUrl = `${wsProtocol}://${host}/ws`;

    const xml = buildConversationRelayTwiml({
      wsUrl,
      opponentVoice: config.opponentVoice,
      coachVoice: config.coachVoice,
    });

    res.status(200).type("text/xml").send(xml);
  };

  app.get("/twiml", handleTwiml);
  app.post("/twiml", handleTwiml);

  const server = http.createServer(app);
  const wssRelay = new WebSocketServer({ noServer: true });
  const wssDashboard = new WebSocketServer({ noServer: true });

  wssRelay.on("connection", (ws: WebSocket) => {
    const controller = new CallSessionController(ws, { llm, repo, dashboard });
    activeControllers.add(controller);

    ws.on("message", (data) => {
      controller.handleRawMessage(data.toString("utf8"));
    });

    ws.on("close", () => {
      activeControllers.delete(controller);
      void controller.handleClose();
    });

    ws.on("error", (err) => {
      console.warn("[ws/relay] WebSocket error:", err.message);
    });
  });

  wssDashboard.on("connection", (ws: WebSocket) => {
    dashboard.addClient(ws, getActiveSessions());
  });

  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;

    if (pathname === "/ws") {
      wssRelay.handleUpgrade(req, socket, head, (ws) => {
        wssRelay.emit("connection", ws, req);
      });
    } else if (pathname === "/dashboard-ws") {
      wssDashboard.handleUpgrade(req, socket, head, (ws) => {
        wssDashboard.emit("connection", ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  return {
    app,
    server,
    repo,
    llm,
    dashboard,
    listen(port = config.port) {
      return new Promise((resolve) => {
        server.listen(port, () => {
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({ port: actualPort });
        });
      });
    },
    async close() {
      for (const client of wssRelay.clients) client.close();
      for (const client of wssDashboard.clients) client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await repo.close();
    },
  };
}
