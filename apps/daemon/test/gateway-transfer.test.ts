import { expect,it } from "vitest";
import { join } from "node:path";
import { existsSync,mkdirSync,writeFileSync,readFileSync } from "node:fs";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb,saveNote,getNote } from "@pi-lead-child/store";
import { assertActivePrimary } from "@pi-lead-child/supervisor";
import { transferGateway,receiveGateway, type Transport } from "../src/gateway-transfer.js";

it("stages a private Gateway, fences both sides on a lost acknowledgement, and resumes activation once",async()=>{
  const root=tempDir("plc-move-");
  const source=join(root,"source"),dest=join(root,"destination");
  mkdirSync(source);
  const db=openDb(join(source,"plc.db"));
  const id=saveNote(db,{title:"test",kind:"preference",content:"keep my memory",tags:[]});
  db.close();
  const key=Buffer.alloc(32,1);
  writeFileSync(join(source,"connections.key"),key.toString("hex"),{mode:0o600});
  const target="user@build";
  let lose=true;
  const transport:Transport=async(op,body)=>{
    const value=await receiveGateway(dest,op,body);
    if(op==="activate"&&lose) throw new Error("lost");
    return value;
  };
  const options={source,target,transport,vault:async()=>key};
  const plan=await transferGateway(options);
  expect(plan).toMatchObject({op:"plan",target});
  expect(existsSync(dest)).toBe(false);
  await expect(transferGateway({...options,confirm:"no"})).rejects.toThrow("confirm");
  assertActivePrimary(source);
  await expect(transferGateway({...options,confirm:plan.digest})).rejects.toThrow("lost");
  expect(()=>assertActivePrimary(source)).toThrow("retired");
  lose=false;
  await expect(transferGateway({...options,confirm:plan.digest})).resolves.toMatchObject({op:"activated"});
  assertActivePrimary(dest);
  expect(readFileSync(join(dest,"connections.key"),"utf8")).toEqual(key.toString("hex"));
  const restored=openDb(join(dest,"plc.db"));
  expect(getNote(restored,id)?.content).toEqual("keep my memory");
  restored.close();
  await expect(receiveGateway(dest,"plan",[])).rejects.toThrow("exists");
});

it("identifies missing Gateway prerequisites without staging or retiring the Mac",async()=>{
  const source=tempDir("plc-check-");
  openDb(join(source,"plc.db")).close();
  for(const reason of ["gatewayPackage","gatewayNode","gatewayData"]){
    const calls:string[]=[];
    const transport:Transport=async op=>{calls.push(op);return reason;};
    await expect(transferGateway({source,target:"build-box",transport})).rejects.toMatchObject({code:reason});
    expect(calls).toEqual(["plan"]);
    assertActivePrimary(source);
  }
});
