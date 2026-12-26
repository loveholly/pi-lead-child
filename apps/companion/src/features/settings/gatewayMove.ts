import { useSyncExternalStore } from 'react';
import type { SshView } from '@pi-lead-child/protocol';

type Plan = NonNullable<SshView['migration']>;
type Bridge = { activate:(target:string,digest:string)=>Promise<string> };
type Move =
  | {phase:'preparing'|'moving'|'recover'|'unknown'|'connected'; target:string}
  | {phase:'ready'; target:string; plan:Plan}
  | {phase:'failed'; target:string; error:string};

// The installed desktop bridge outlives a settings route. Keep only the
// in-flight operation and its result here, never credentials or a saved
// "connected" flag. The new document checks the tunnel and live connection.
function createSession(bridge:Bridge) {
  let current:Move|undefined;
  const listeners=new Set<()=>void>();
  function set(next?:Move) {
    current=next;
    listeners.forEach(notify=>notify());
  }
  function editable() {
    return !current || current.phase==='ready' || current.phase==='failed';
  }
  return {
    read:()=>current,
    subscribe(notify:()=>void) {
      listeners.add(notify);
      return ()=>{ listeners.delete(notify); };
    },
    clear() { if(editable())set(); },
    async prepare(target:string, request:(signal:AbortSignal)=>Promise<SshView>) {
      if(!editable())return;
      set({phase:'preparing',target});
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),960000);
      try {
        const {migration}=await request(controller.signal);
        if(!migration || migration.target!==target)throw new Error('target');
        set({phase:'ready',target,plan:migration});
      } catch(e) {
        set({phase:'failed',target,error:controller.signal.aborted?'timeout':e instanceof Error?e.message:''});
      } finally { clearTimeout(timer); }
    },
    async activate() {
      if(current?.phase!=='ready')return;
      const ready=current;
      const {target,plan}=ready;
      if(plan.memory || plan.busy || !plan.modelReady)return;
      set({phase:'moving',target});
      try {
        const result=await bridge.activate(target,plan.digest);
        if(result==='cancelled')return set(ready);
        if(result==='connected' || result==='recover')return set({phase:result,target});
      } catch { /* Only the shell can confirm that the source is still writable. */
        return set({phase:'unknown',target});
      }
      set({phase:'failed',target,error:'moveFailed'});
    },
  };
}

const sessions=new WeakMap<Bridge,ReturnType<typeof createSession>>();
const idle=()=>undefined;
const noSubscription=()=>idle;
export function useGatewayMove(bridge?:Bridge) {
  let session=bridge && sessions.get(bridge);
  if(bridge && !session) {
    session=createSession(bridge);
    sessions.set(bridge,session);
  }
  const move=useSyncExternalStore(session?.subscribe??noSubscription,session?.read??idle,idle);
  return {move,session};
}
