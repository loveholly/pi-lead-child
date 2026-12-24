import type { WorkerCapabilities } from "./worker.ts";
export interface SshHost { target: string; ready: boolean; managed?:boolean; deployment?:string; transport?: "worker"; online?: boolean; capabilities?: WorkerCapabilities }
export interface SshRequest {
  op: "desktop-models" | "desktop-model" | "aliases" | "inspect" | "prepare" | "plan" | "cancel" | "enroll" | "list" | "add" | "check" | "remove" | "status" | "preview" | "send" | "apply" | "release";
  target?: string;
  item?: number;
  digest?: string;
  gatewayModel?: string;
  install?: boolean;
  runtime?: string;
  model?: string;
  files?: string[];
}
export interface SshView {
  hosts: SshHost[];
  desktopModels?:{models:string[];selected?:{source:"local"|"gateway";model:string}};
  aliases?: string[];
  environment?: { platform: string; arch: string; python: string; supported: boolean };
  migration?: {target:string;digest:string;memory:boolean;busy:boolean;model?:string;modelReady?:boolean};
  eligible?: boolean;
  task?: {
    target: string; run: number; key: string; epoch?: number;
    cancelling?:boolean;
    phase: "starting" | "running" | "succeeded" | "failed" | "unknown" | "offline";
    summary?: string; patch?: string; digest?: string; conflict?: boolean;
  };
  preview?: { execution?: {runtime:string;model:string|null}; files: string[]; bytes: number; digest: string };
}
