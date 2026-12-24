import { once } from "node:events";
import type { ServerResponse } from "node:http";

export type ModelApi = "openai-completions" | "openai-responses" | "anthropic-messages";
export interface ProviderRoute {
  api:ModelApi; baseUrl:string; model:string; apiKey?:string;
  headers?:Record<string,string>; authHeader?:boolean;
}

const paths:Record<ModelApi,string>={
  "openai-completions":"chat/completions","openai-responses":"responses","anthropic-messages":"v1/messages",
};

// The daemon owns provider configuration and key resolution. Worker requests
// can select neither an upstream address nor credentials, paths or headers.
export class ModelService {
  constructor(private readonly resolve:(spec:string)=>ProviderRoute|undefined) {}

  describe(spec:string) {
    const provider=this.resolve(spec);
    if (!provider || !Object.hasOwn(paths,provider.api)) return;
    const url=new URL(provider.baseUrl);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol!=="https:" && !(url.protocol==="http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname)))) return;
    return {api:provider.api,model:provider.model};
  }

  async infer(spec:string,path:string,body:Record<string,unknown>,res:ServerResponse) {
    const route=this.resolve(spec);
    if (!route || !this.describe(spec) || paths[route.api]!==path || body.model!==route.model)
      throw new Error("Model route denied");
    const url=new URL(route.baseUrl);
    url.pathname=url.pathname.replace(/\/+$/,"")+"/"+(path==="v1/messages" && url.pathname.replace(/\/+$/,"").endsWith("/v1")?"messages":path);
    const headers=new Headers(route.headers);
    headers.set("content-type","application/json");
    if (route.api==="anthropic-messages") headers.set("anthropic-version","2023-06-01");
    if (route.api==="anthropic-messages" && route.apiKey) headers.set("x-api-key",route.apiKey);
    if (route.apiKey && route.authHeader!==false && (route.api!=="anthropic-messages" || url.hostname!=="api.anthropic.com"))
      headers.set("authorization","Bearer "+route.apiKey);
    const controller=new AbortController();
    const abort=()=>controller.abort();
    res.once("close",abort);
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(300000)]);
    try {
      const response=await fetch(url,{method:"POST",headers,redirect:"error",body:JSON.stringify(body),signal});
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        res.writeHead(response.status===429?429:502,{"content-type":"application/json"});
        res.end(JSON.stringify({error:{message:"Model provider request failed"}}));
        return;
      }
      res.writeHead(200,{"cache-control":"no-store","content-type":response.headers.get("content-type")?.startsWith("text/event-stream")
        ? "text/event-stream" : "application/json"});
      for await(const chunk of response.body) {
        if (!res.write(chunk)) await once(res,"drain",{signal});
      }
      res.end();
    } finally {res.removeListener("close",abort);}
  }
}
