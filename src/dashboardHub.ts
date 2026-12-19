import { WebSocket } from "ws";
import { DashboardEvent, PublicSessionSummary } from "./types.js";

export class DashboardHub {
  private readonly clients = new Set<WebSocket>();

  addClient(ws: WebSocket, activeCalls: PublicSessionSummary[]): void {
    this.clients.add(ws);
    ws.on("close", () => {
      this.clients.delete(ws);
    });
    ws.on("error", () => {
      this.clients.delete(ws);
    });

    this.sendToClient(ws, {
      type: "snapshot",
      activeCalls,
    });
  }

  broadcast(event: DashboardEvent): void {
    for (const client of this.clients) {
      this.sendToClient(client, event);
    }
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private sendToClient(ws: WebSocket, event: DashboardEvent): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(event));
    }
  }
}
