export * from "./run-manager.js";
export * from "./local-process.js";

export async function runWorker(file:string,signal:AbortSignal,reviewed?:string) {
  const {runWorkerService}=await import("./service.js");
  return runWorkerService(file,signal,reviewed);
}
