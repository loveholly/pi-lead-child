import type { ModelService } from "@pi-lead-child/model-service";
import { findRuntimeAdapter } from "@pi-lead-child/runtime";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import {
  pendingInterrupts, acceptSegmentEvent, nextAssignment, workerForToken, workerModel, workerPresence, type Db,
} from "@pi-lead-child/store";
import { WORKER_FRAME_LIMIT, WORKER_PROTOCOL, type GatewayMessage, type WorkerMessage } from "@pi-lead-child/protocol";

// A worker has no operator scope. Re-check revocation on every request, including
// polls on already authenticated sockets. One connection per enrolled identity.
export class WorkerConnections {
  private readonly server = new WebSocketServer({noServer:true, maxPayload:WORKER_FRAME_LIMIT, perMessageDeflate:false});
  private readonly peers = new Map<string,WebSocket>();

  constructor(private readonly db: Db, private readonly models?:ModelService) {
    // Presence belongs to this gateway process. A restart requires re-registration.
    db.prepare("UPDATE worker_nodes SET seen_at=NULL WHERE seen_at IS NOT NULL").run();
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, token: string|null): void {
    const id = workerForToken(this.db,token);
    if (!id || req.headers.origin) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    this.server.handleUpgrade(req,socket,head,ws => {
      const send = (message:GatewayMessage) => ws.send(JSON.stringify(message));
      let registered = false;
      const timeout = setTimeout(()=>ws.terminate(), 30000);
      timeout.unref();
      ws.on("error", () => ws.terminate());
      ws.on("close", () => {
        clearTimeout(timeout);
        if (this.peers.get(id)!==ws) return;
        this.peers.delete(id);
        if (this.db.open) this.db.prepare("UPDATE worker_nodes SET seen_at=NULL WHERE id=?").run(id);
      });
      ws.on("message", (data,binary) => {
        try {
          if (binary || workerForToken(this.db,token)!==id) throw new Error();
          const request = JSON.parse(data.toString()) as WorkerMessage;
          if (!registered) {
            if (request.type!=="worker.register" || request.worker!==id || request.version!==WORKER_PROTOCOL || !request.capabilities) throw new Error();
            const grant=workerModel(this.db,id);
            if (grant && (!findRuntimeAdapter(request.capabilities.runtime)?.createWorker ||
                grant!==request.capabilities.model || !this.models?.describe(grant))) throw new Error();
            workerPresence(this.db,id,request.capabilities);
            const previous = this.peers.get(id);
            this.peers.set(id,ws);
            previous?.terminate();
            registered=true;
            return send({type:"worker.registered",version:WORKER_PROTOCOL});
          }
          if (this.peers.get(id)!==ws) throw new Error();
          switch(request.type) {
            case "worker.heartbeat":
              timeout.refresh();
              workerPresence(this.db,id);
              for(const job of pendingInterrupts(this.db,id)) send({...job,type:"run.cancel"});
              return send({type:"worker.heartbeat"});
            case "worker.next": {
              const grant=workerModel(this.db,id);
              const route=grant ? this.models?.describe(grant) : undefined;
              if (grant && !route) throw new Error();
              return send(nextAssignment(this.db,id,route) ?? {type:"worker.idle"});
            }
            case "run.report": {
              const seq=acceptSegmentEvent(this.db,id,request);
              return send({type:"event.ack",key:request.key,epoch:request.epoch,run:request.run,seq});
            }
            default: throw new Error();
          }
        } catch { ws.close(1008,"Invalid worker request"); }
      });
    });
  }

  disconnect(id:string):void {
    const peer=this.peers.get(id);
    this.peers.delete(id);
    peer?.terminate();
  }

  close(): void {
    for (const client of this.server.clients) client.terminate();
    this.server.close();
  }
}
