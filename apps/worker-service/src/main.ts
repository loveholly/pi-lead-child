import { serveLocalWorker, runWorker } from "@pi-lead-child/worker";

if (process.argv[2]==="--local-ipc") serveLocalWorker();
else {
process.umask(0o077);
const controller = new AbortController();
process.once("SIGTERM",()=>controller.abort());
process.once("SIGINT",()=>controller.abort());
const [file,option,key]=process.argv.slice(2);
if (!file || (option && (option!=="--confirm-exited" || !key))) throw new Error("worker CONFIG [--confirm-exited SEGMENT]");
await runWorker(file,controller.signal,key);
}
