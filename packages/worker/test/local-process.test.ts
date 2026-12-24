import { join, resolve } from "node:path";
import { expect,it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { createLocalRuntime,outputCursorOf,reattachLauncher } from "@pi-lead-child/runtime";
import { LocalProcessTarget } from "../src/index.js";

it("reconnects a new local worker process to the original launcher and preserves event cursors",async()=>{
  const dir=tempDir("plc-process-");
  const options={bin:resolve("node_modules/.bin/tsx"),prefixArgs:[resolve("packages/runtime/testing/fake-pi.ts")],env:{FAKE_SCENARIO:"slow"}};
  const target=new LocalProcessTarget(process.env.PLC_TEST_WORKER_BUNDLE ? resolve("apps/daemon/dist/worker.mjs")
      :resolve("apps/worker-service/src/main.ts"),options);
  const runtime=target.bind(createLocalRuntime(options));
  const request={runId:12,itemId:1,role:"executor",purpose:"execution",prompt:"test",workdir:dir,
    sessionDir:join(dir,"sessions"),launchDir:join(dir,"launch"),env:{}} as const;
  const first=await runtime.start(request);
  const launcher=first.process!.launcher!;
  expect(launcher.pid).toBeGreaterThan(1);
  for await(const event of first.events)if(event.type==="run.started")break;
  first.process!.detach!();
  const launch=await reattachLauncher(launcher,12);
  if(launch.state==="gone")throw new Error("Lost launcher");
  const second=await runtime.attach!({...request,launch,toolChannel:false});
  expect(second.process!.launcher!.pid).toBe(launcher.pid);
  const events=[];
  try {for await(const event of second.events)events.push(event);}
  finally {await second.interrupt("test complete");}
  expect(events.at(-1)?.type).toBe("run.completed");
  expect(events.some(event=>!!outputCursorOf(event))).toBe(true);
  expect((await second.wait()).ok).toBe(true);
  await new Promise<void>(resolve=>{
    const proc=second.process!;
    if(proc.exitCode!==null || proc.signalCode!==null)resolve();
    else proc.once("exit",()=>resolve());
  });
  expect(second.process!.endedProcesses).toEqual([]);
  expect(second.process!.endedProcessesOmitted).toBe(0);
},25000);
