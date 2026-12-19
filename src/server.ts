import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import { AppConfig, loadConfig, resolveEffectiveLlmProvider } from "./config.js";
import { DashboardHub } from "./dashboardHub.js";
import { createSessionRepository, SessionRepository } from "./db.js";
import { CallSessionController } from "./engine.js";
import { createLlmClient, LlmClient, MockNegotiationClient } from "./llm.js";
import { SCENARIOS } from "./scenarios.js";
import {
  createWsToken,
  FixedWindowRateLimiter,
  toPublicSessionSummary,
  verifyWsToken,
} from "./security.js";
import { buildConversationRelayTwiml, validateTwilioSignature } from "./twiml.js";
import { PublicSessionSummary } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_RELAY_CONNECTIONS = 20;
const MAX_SIM_CONNECTIONS = 10;
const MAX_DASHBOARD_CONNECTIONS = 50;
const WS_TOKEN_TTL_MS = 10 * 60 * 1000;

export interface ServerInstance {
  app: express.Express;
  server: http.Server;
  repo: SessionRepository;
  llm: LlmClient;
  dashboard: DashboardHub;
  wsAuthSecret: string;
  listen(port?: number): Promise<{ port: number }>;
  close(): Promise<void>;
}

export interface CreateServerOptions {
  config?: AppConfig;
  llm?: LlmClient;
  repo?: SessionRepository;
  mockDelayMs?: number;
  twimlRateLimitMax?: number;
  simRateLimitMax?: number;
}

function getClientIp(req: http.IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function rejectUpgrade(socket: import("node:stream").Duplex, statusCode: number, reason: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${reason}`
  );
  socket.destroy();
}

export async function createAppServer(options: CreateServerOptions = {}): Promise<ServerInstance> {
  const config = options.config ?? loadConfig();
  const llm = options.llm ?? createLlmClient(config, { mockDelayMs: options.mockDelayMs });
  // Browser simulator ALWAYS uses deterministic mock LLM (zero AI API spend)
  const simLlm = new MockNegotiationClient(options.mockDelayMs ?? 4);
  const repo = options.repo ?? (await createSessionRepository(config.databaseUrl));
  const dashboard = new DashboardHub();

  const activeRelayControllers = new Set<CallSessionController>();
  const activeSimControllers = new Set<CallSessionController>();

  const twimlRateLimiter = new FixedWindowRateLimiter(options.twimlRateLimitMax ?? 10, 60_000);
  const simRateLimiter = new FixedWindowRateLimiter(options.simRateLimitMax ?? 20, 60_000);

  const app = express();
  app.set("trust proxy", true);
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  const publicDir = path.resolve(__dirname, "..", "public");
  app.use(express.static(publicDir));

  const getActivePublicSessions = (): PublicSessionSummary[] => {
    const sessions: PublicSessionSummary[] = [];
    for (const ctrl of [...activeRelayControllers, ...activeSimControllers]) {
      const s = ctrl.getSession();
      if (s) sessions.push(toPublicSessionSummary(s));
    }
    return sessions;
  };

  // Health endpoint
  app.get("/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      service: "freeze-frame-negotiator",
      activeCalls: activeRelayControllers.size + activeSimControllers.size,
      activeTwilioCalls: activeRelayControllers.size,
      activeSimulatorCalls: activeSimControllers.size,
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

  // Past & active sessions + scorecards (privacy-safe: masked phones, no full transcripts)
  app.get("/api/sessions", async (_req: Request, res: Response) => {
    const sessions = await repo.listSessions(40);
    res.json({ sessions: sessions.map(toPublicSessionSummary) });
  });

  app.get("/api/sessions/:callSid", async (req: Request, res: Response) => {
    const session = await repo.getSession(String(req.params.callSid));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json({ session: toPublicSessionSummary(session) });
  });

  // Twilio ConversationRelay TwiML webhook (GET & POST)
  const handleTwiml = (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!twimlRateLimiter.allow(ip)) {
      res.status(429).type("text/plain").send("Too many requests");
      return;
    }

    const host = config.publicHost || req.get("host") || `localhost:${config.port}`;
    const isLocalHost = host.startsWith("localhost") || host.startsWith("127.0.0.1");
    const proto = config.publicHost
      ? "https"
      : req.get("x-forwarded-proto") || req.protocol || "https";

    if (config.twilioValidateSignature) {
      const signature = req.get("x-twilio-signature");
      const fullUrl = `${proto}://${host}${req.originalUrl}`;
      const params =
        req.method === "POST" && req.body && typeof req.body === "object"
          ? (req.body as Record<string, string>)
          : {};
      if (
        !config.twilioAuthToken ||
        !validateTwilioSignature(config.twilioAuthToken, signature, fullUrl, params)
      ) {
        res.status(403).type("text/plain").send("Invalid Twilio signature");
        return;
      }
    }

    const bodyCallSid =
      req.method === "POST" && req.body && typeof req.body === "object"
        ? (req.body as Record<string, unknown>).CallSid
        : undefined;
    const queryCallSid = typeof req.query.CallSid === "string" ? req.query.CallSid : undefined;
    const callSid = typeof bodyCallSid === "string" ? bodyCallSid : queryCallSid ?? null;

    const token = createWsToken(config.wsAuthSecret, callSid, WS_TOKEN_TTL_MS);
    const wsProtocol = !config.publicHost && proto === "http" && isLocalHost ? "ws" : "wss";
    const wsUrl = `${wsProtocol}://${host}/ws?token=${encodeURIComponent(token)}`;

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
  const wssRelay = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const wssSim = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
  const wssDashboard = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  wssRelay.on("connection", (ws: WebSocket, _req: http.IncomingMessage, expectedCallSid: string | null) => {
    const controller = new CallSessionController(ws, {
      llm,
      repo,
      dashboard,
      source: "twilio",
      expectedCallSid,
      maxTurns: 40,
      maxCallDurationMs: 15 * 60 * 1000,
      maxUtteranceChars: 800,
    });
    activeRelayControllers.add(controller);

    ws.on("message", (data) => {
      controller.handleRawMessage(data.toString("utf8"));
    });

    ws.on("close", () => {
      activeRelayControllers.delete(controller);
      void controller.handleClose();
    });

    ws.on("error", (err) => {
      console.warn("[ws/relay] WebSocket error:", err.message);
    });
  });

  wssSim.on("connection", (ws: WebSocket) => {
    const controller = new CallSessionController(ws, {
      llm: simLlm,
      repo,
      dashboard,
      source: "simulator",
      maxTurns: 25,
      maxCallDurationMs: 10 * 60 * 1000,
      maxUtteranceChars: 800,
    });
    activeSimControllers.add(controller);

    ws.on("message", (data) => {
      controller.handleRawMessage(data.toString("utf8"));
    });

    ws.on("close", () => {
      activeSimControllers.delete(controller);
      void controller.handleClose();
    });

    ws.on("error", (err) => {
      console.warn("[ws/sim] WebSocket error:", err.message);
    });
  });

  wssDashboard.on("connection", (ws: WebSocket) => {
    dashboard.addClient(ws, getActivePublicSessions());
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;

    if (pathname === "/ws") {
      const token = url.searchParams.get("token");
      const verification = verifyWsToken(config.wsAuthSecret, token);
      if (!verification.valid) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      if (activeRelayControllers.size >= MAX_RELAY_CONNECTIONS) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      wssRelay.handleUpgrade(req, socket, head, (ws) => {
        wssRelay.emit("connection", ws, req, verification.callSid);
      });
    } else if (pathname === "/sim-ws") {
      const ip = getClientIp(req);
      if (!simRateLimiter.allow(ip)) {
        rejectUpgrade(socket, 429, "Too Many Requests");
        return;
      }
      if (activeSimControllers.size >= MAX_SIM_CONNECTIONS) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      wssSim.handleUpgrade(req, socket, head, (ws) => {
        wssSim.emit("connection", ws, req);
      });
    } else if (pathname === "/dashboard-ws") {
      if (dashboard.clientCount >= MAX_DASHBOARD_CONNECTIONS) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      wssDashboard.handleUpgrade(req, socket, head, (ws) => {
        wssDashboard.emit("connection", ws, req);
      });
    } else {
      rejectUpgrade(socket, 404, "Not Found");
    }
  });

  return {
    app,
    server,
    repo,
    llm,
    dashboard,
    wsAuthSecret: config.wsAuthSecret,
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
      for (const client of wssSim.clients) client.close();
      for (const client of wssDashboard.clients) client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await repo.close();
    },
  };
}
