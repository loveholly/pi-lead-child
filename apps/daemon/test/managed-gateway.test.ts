import { expect, it } from "vitest";
import { join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb, saveNote, getNote } from "@pi-lead-child/store";
import { transferGateway, receiveGateway, type Transport } from "../src/gateway-transfer.js";
import { cutover, inspectSource } from "../src/managed-gateway.js";

it("does not suspend a source with unreturned tickets or an unavailable model",async()=>{
  const source=tempDir("plc-check-source-");
  const db=openDb(join(source,"plc.db"));
  db.prepare("INSERT INTO kv(key,value) VALUES('ssh.job.5','{}')").run();
  db.close();
  expect(inspectSource(source).busy).toBe(true);
  const calls:string[]=[];
  const record=async()=>{calls.push("called");};
  await expect(cutover({busy:false,memory:false,modelReady:false},record,record,record,()=>false)).rejects.toThrow("model");
  expect(calls).toEqual([]);
});
it("restarts the Mac before retirement, never after the activation receipt may have been lost",async()=>{
  for (const retired of [false,true]) {
    const calls:string[]=[];
    const run=(s:string)=>async()=>{calls.push(s);};
    await expect(cutover({busy:false,memory:false,modelReady:true},run("pause"),async()=>{throw new Error("lost");},run("restart"),()=>retired)).rejects.toThrow("lost");
    expect(calls).toEqual(retired?["pause"]:["pause","restart"]);
  }
});
it("checks staged data before retirement, retaining the source if validation fails",async()=>{
  const dir=tempDir("plc-cutover-"), source=join(dir,"old"), dest=join(dir,"new");
  mkdirSync(source);
  const db=openDb(join(source,"plc.db"));
  const id=saveNote(db,{title:"test",kind:"preference",content:"remember this",tags:[]});db.close();
  const transport:Transport=(op,body)=>receiveGateway(dest,op,body);
  const args={transport,target:"example",source,vault:async()=>undefined};
  const plan=await transferGateway(args);
  await expect(transferGateway({...args,confirm:plan.digest,validateStage:async()=>{throw new Error("unhealthy");}})).rejects.toThrow("unhealthy");
  expect(existsSync(join(source,"primary.retired"))).toBe(false);
  expect(existsSync(join(dest,"primary.import-pending"))).toBe(true);
  const restored=openDb(join(dest,"plc.db"));expect(getNote(restored,id)?.content).toEqual("remember this");restored.close();
});

it("serializes preparation and activation for a source and releases the lock on failure",async()=>{
  const source=tempDir("plc-switch-");
  const { exclusiveMigration }=await import("../src/managed-gateway.js");
  await expect(exclusiveMigration(source,async()=>{
    await expect(exclusiveMigration(source,async()=>true)).rejects.toThrow("busy");
    throw new Error("interrupted");
  })).rejects.toThrow("interrupted");
  await expect(exclusiveMigration(source,async()=>true)).resolves.toBe(true);
});

it("discovers local loopback models without forwarding secrets or following redirects",async()=>{
  const {desktopRoutes}=await import("../src/managed-gateway.js");
  const provider={baseUrl:"http://127.0.0.1:31000/v1",discover:true};
  const calls:string[]=[];
  const routes=await desktopRoutes({models:["home/first"],providers:{
    home:provider,cloud:{...provider,baseUrl:"https://example.com/v1"},
    secret:{...provider,apiKey:{fromEnv:"TEST_PROVIDER_KEY"}},
    custom:{...provider,headers:{"x-secret":"example"}},
    credentials:{...provider,baseUrl:"http://user@example.com/v1"},
  }},async(input,options)=>{
    calls.push(String(input));
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).has("authorization")).toBe(false);
    return Response.json({data:[{id:"first"},{id:"group/second"}]});
  });
  expect(calls).toEqual([provider.baseUrl+"/models"]);
  expect(Object.keys(routes)).toEqual(["home/first","home/group/second"]);
  expect(Object.keys(await desktopRoutes({models:["home/first"],providers:{home:provider}},async()=>{throw new Error("offline");}))).toEqual(["home/first"]);
});
