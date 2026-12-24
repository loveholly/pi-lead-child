import { join } from "node:path";
import { it,expect } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb,enrollWorker,workerModel,workerPresence,workerNodes,setDesktopModel,desktopModel } from "../src/index.js";

it("changes only the managed Mac grant, preserves model source and fences in-flight work",()=>{
  const db=openDb(join(tempDir("plc-desk-"),"test.db"));
  try {
    enrollWorker(db,"mac-worker","a".repeat(64),"remote/default");
    enrollWorker(db,"builder","b".repeat(64),"remote/default");
    workerPresence(db,"mac-worker",{runtime:"pi",model:"remote/default",ready:true,platform:"darwin",arch:"arm64",capacity:1,steering:false});
    setDesktopModel(db,{source:"local",model:"fixture/test"});
    expect(workerModel(db,"mac-worker")).toBeUndefined();
    expect(workerNodes(db).find(w=>w.target==="mac-worker")?.ready).toBe(false);
    expect(desktopModel(db)).toEqual({source:"local",model:"fixture/test"});
    setDesktopModel(db,{source:"gateway",model:"fixture/test"});
    expect(workerModel(db,"mac-worker")).toBe("fixture/test");
    db.prepare("INSERT INTO execution_segments(id,run_id,epoch,worker,runtime,state,created_at) VALUES('t',1,1,'mac-worker','pi','queued',1)").run();
    expect(()=>setDesktopModel(db,{source:"local",model:"fixture/other"})).toThrow("busy");
    expect(workerModel(db,"mac-worker")).toBe("fixture/test");
    expect(workerModel(db,"builder")).toBe("remote/default");
  } finally {db.close();}
});
