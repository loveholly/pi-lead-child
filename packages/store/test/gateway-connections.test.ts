// 网关的连接记录（工单 #987）：每次断开一条 record 级事件，按天统计次数和原因。
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { gatewayDisconnectsByDay, listEvents, listUndisposedEvents, openDb, recordGatewayDisconnect, type Db } from "../src/index.js";

let db: Db;
beforeEach(() => { db = openDb(join(tempDir("plc-gateway-connections-"), "plc.db")); });

const drop = { bindingId: 1, clientKind: "companion", code: 4000, reason: "heartbeat timeout", cause: "client_abandoned", connectedMs: 5 } as const;

it("counts disconnects per local day, cause and code, and leaves nothing for Lead to handle", () => {
  // 本机时区的中午：换哪个时区跑都是同一天。
  const day = (date: number) => new Date(2026, 11, date, 12);
  recordGatewayDisconnect(db, drop, day(30));
  recordGatewayDisconnect(db, drop, day(31));
  recordGatewayDisconnect(db, drop, day(31));
  recordGatewayDisconnect(db, { ...drop, code: 1006, reason: "", cause: "connection_lost" }, day(31));
  expect(gatewayDisconnectsByDay(db)).toEqual([
    { day: "2026-12-31", cause: "client_abandoned", code: 4000, reason: "heartbeat timeout", count: 2 },
    { day: "2026-12-31", cause: "connection_lost", code: 1006, reason: "", count: 1 },
    { day: "2026-12-30", cause: "client_abandoned", code: 4000, reason: "heartbeat timeout", count: 1 },
  ]);
  expect(gatewayDisconnectsByDay(db, { since: day(31) }).map((row) => row.day)).toEqual(["2026-12-31", "2026-12-31"]);
  expect(listEvents(db, { kind: "gateway.client_disconnected" })[0]).toMatchObject({ level: "record", disposition: "handled_by_rule" });
  expect(listUndisposedEvents(db, { olderThan: new Date(Date.now() + 86_400_000) })).toEqual([]);
});
