// @vitest-environment happy-dom
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderUI } from '../../../test/render';
import HostsRoute from '@/app/settings/hosts';

const state = vi.hoisted(()=>({
  connection: 'connected',
  profiles: { active:'', hosts:[{ id:'cloud',endpoint:'https://build.example.com' }] },
  runtime: {hostStatus:async()=>({})},
}));
vi.mock('@/components/PairingScanner',()=>({ PairingScanner:()=>null }));
vi.mock('@/data/platformCrypto',()=>({platformRandomBytes:vi.fn()}));
vi.mock('@/features/settings/SettingsPage',()=>({ SettingsPage:({children}:React.PropsWithChildren)=>children }));
vi.mock('@/features/settings/SshHosts',()=>({SshHosts:()=>null}));
vi.mock('@/state/hooks',()=>({useConnectionState:()=>state.connection}));
vi.mock('@/state/CompanionStateProvider',async()=>({
  HostContext:(await import('react')).createContext(state),
  useCompanionRuntime:()=>state.runtime,
  savedHosts:{},
}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();state.connection='connected';state.profiles.active='';});

it('identifies the local Gateway and shows its actual connection state',async()=>{
  vi.stubGlobal('bytezardLead',{});
  renderUI(<HostsRoute/>);
  expect(screen.getByText('Gateway on this computer')).toBeTruthy();
  expect(screen.getByText('Connected')).toBeTruthy();
  expect(screen.getByText('Check Gateway migration')).toBeTruthy();
  cleanup();
  state.connection='reconnecting';
  renderUI(<HostsRoute/>);
  expect(screen.getByText('Reconnecting')).toBeTruthy();
  expect(screen.queryByText('Connected')).toBeNull();
});

it('shows the active remote endpoint and does not offer a migration of the Mac',()=>{
  vi.stubGlobal('bytezardLead',{});
  state.profiles.active='cloud';
  renderUI(<HostsRoute/>);
  expect(screen.getByText('Remote Gateway')).toBeTruthy();
  expect(screen.getByText('https://build.example.com')).toBeTruthy();
  expect(screen.queryByText('Check Gateway migration')).toBeNull();
});

it('preflights only and hides the cutover command while handoffs are pending',async()=>{
  vi.stubGlobal('bytezardLead',{});
  const ops:string[]=[];
  vi.stubGlobal('fetch', async (_url:string,init:RequestInit)=>{
    const request=JSON.parse(String(init.body));
    ops.push(request.op);
    return Response.json(request.op==='aliases'?{hosts:[],aliases:['build-box']}:
      {hosts:[],migration:{target:'build-box',busy:true,memory:false,digest:'abc'}});
  });
  renderUI(<HostsRoute/>);
  fireEvent.click(screen.getByText('Check Gateway migration'));
  fireEvent.click(await screen.findByText('build-box'));
  fireEvent.click(screen.getByText('Check migration target'));
  expect(await screen.findByText(/Return all handoffs/)).toBeTruthy();
  expect(ops).toEqual(['aliases','plan']);
  expect(screen.queryByText(/--confirm/)).toBeNull();
});

it('prepares a private deployment and never offers activation with an unavailable model',async()=>{
  const activate=vi.fn();
  vi.stubGlobal('bytezardLead',{gateway:{target:async()=>null,activate}});
  const ops:string[]=[];
  vi.stubGlobal('fetch', async (_url:string,init:RequestInit)=>{
    const request=JSON.parse(String(init.body));
    ops.push(request.op);
    return Response.json(request.op==='aliases'?{hosts:[],aliases:['build-box']}:
      {hosts:[],migration:{target:'build-box',busy:false,memory:false,digest:'abc',model:'example/model',modelReady:false}});
  });
  renderUI(<HostsRoute/>);
  fireEvent.click(await screen.findByText('Move Gateway to server'));
  fireEvent.click(await screen.findByText('build-box'));
  fireEvent.click(screen.getByText('Install and check Gateway'));
  expect(await screen.findByText(/cannot reach the selected model/)).toBeTruthy();
  expect(ops).toEqual(['aliases','prepare']);
  expect(screen.queryByText('Back up and move')).toBeNull();
  expect(activate).not.toHaveBeenCalled();
});
it('labels an SSH-connected Gateway as remote even in the original desktop profile',async()=>{
  vi.stubGlobal('bytezardLead',{gateway:{target:async()=>'build-box',activate:vi.fn()}});
  renderUI(<HostsRoute/>);
  expect(await screen.findByText('Remote Gateway')).toBeTruthy();
  expect(screen.getByText('build-box')).toBeTruthy();
  expect(screen.queryByText('Gateway on this computer')).toBeNull();
});

it.each(['connected','recover','failed','cancelled','unknown'] as const)('keeps one desktop migration across menu changes through %s',async outcome=>{
  let target:string|null=null;
  const preparation=Promise.withResolvers<Response>();
  const activation=Promise.withResolvers<string>();
  const activate=vi.fn(()=>activation.promise);
  vi.stubGlobal('bytezardLead',{gateway:{target:async()=>target,activate}});
  const prepare=vi.fn(()=>preparation.promise);
  vi.stubGlobal('fetch',async (_url:string,init:RequestInit)=>{
    const {op}=JSON.parse(String(init.body));
    return op==='aliases'?Response.json({hosts:[],aliases:['build-box']}):prepare();
  });
  const open=()=>renderUI(<HostsRoute/>);
  open();
  fireEvent.click(await screen.findByText('Move Gateway to server'));
  fireEvent.click(await screen.findByText('build-box'));
  fireEvent.click(screen.getByText('Install and check Gateway'));
  cleanup();
  open();
  expect(await screen.findByText(/Installing and checking/)).toBeTruthy();
  expect(screen.queryByText('Install and check Gateway')).toBeNull();
  preparation.resolve(Response.json({hosts:[],migration:{target:'build-box',busy:false,memory:false,digest:'abc',model:'example/model',modelReady:true}}));
  fireEvent.click(await screen.findByText('Back up and move'));
  cleanup();
  open();
  expect(await screen.findByText(/Backing up/)).toBeTruthy();
  expect(screen.getByText('build-box')).toBeTruthy();
  expect(screen.queryByText('Back up and move')).toBeNull();
  expect(screen.queryByText('Install and check Gateway')).toBeNull();
  cleanup();
  if(outcome==='connected')target='build-box';
  if(outcome==='unknown')activation.reject(new Error('lost IPC'));
  else activation.resolve(outcome);
  open();
  const result={unknown:/Could not confirm/,connected:'Remote Gateway',recover:/source is retired/,failed:/Could not finish migration/,cancelled:'Back up and move'};
  expect(await screen.findByText(result[outcome])).toBeTruthy();
  expect(screen.queryByText(/Backing up/)).toBeNull();
  if(outcome==='recover'||outcome==='unknown')expect(screen.queryByText('Install and check Gateway')).toBeNull();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(activate).toHaveBeenCalledExactlyOnceWith('build-box','abc');
});

it('offers phone access for local and SSH-managed Gateways and requires a human approval',async()=>{
  for(const remote of [false,true]){
    vi.stubGlobal('bytezardLead',{gateway:{target:async()=>remote?'build-box':null}});
    const ops:string[]=[];
    const endpoint='https://192.168.0.8:47443';
    let invited=false;
    let seen=false;
    const id='a'.repeat(32);
    vi.stubGlobal('fetch',async (url:string,init:RequestInit)=>{
      expect(url).toBe('/v1/local/phones');
      const request=JSON.parse(String(init.body));
      ops.push(request.op);
      if(request.op==='invite'){
        expect(request.endpoint).toBe(endpoint);
        invited=true;
        return Response.json({id,qr:{size:1,rows:['1']}});
      }
      if(request.op==='approve'){
        expect(request).toEqual({op:'approve',id,code:'123456'});
        return Response.json({});
      }
      return Response.json({enabled:invited,endpoint:invited?endpoint:undefined,addresses:['192.168.0.8'],devices:ops.includes('approve')?[{id:3,name:'Android',seen:seen?'2026-01-01 00:00:00':null}]:[],
        pending:invited?{id,code:'123456',name:'Android',done:ops.includes('approve')}:undefined});
    });
    renderUI(<HostsRoute/>);
    fireEvent.click(await screen.findByText('Pair or manage phones'));
    const input=await screen.findByPlaceholderText('https://host.example.com:47443') as HTMLInputElement;
    expect(input.value).toBe(remote?'':endpoint);
    if(remote)fireEvent.change(input,{target:{value:endpoint}});
    fireEvent.click(screen.getByText('Start access and show QR code'));
    expect(await screen.findByText('123456')).toBeTruthy();
    expect(ops).toEqual(['status','invite','status']);
    fireEvent.click(screen.getByText('Trust this phone'));
    expect(await screen.findByText(/Certificate issued/)).toBeTruthy();
    expect(ops).toContain('approve');
    expect(screen.queryByText(/Certificate verified/)).toBeNull();
    seen=true;
    expect(await screen.findByText(/Certificate verified/,{}, {timeout:3500})).toBeTruthy();
    expect(screen.queryByText(/Certificate issued/)).toBeNull();
    cleanup();
  }
});

it('keeps local chat active while pairing a separate read-only provider',async()=>{
  vi.stubGlobal('bytezardLead',{gateway:{target:async()=>null,activate:vi.fn()}});
  const ops:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    expect(url).toBe('/v1/local/providers');
    const request=JSON.parse(String(init.body));
    ops.push(request);
    return Response.json({providers:[],code:request.op==='pair'?'123456':undefined});
  });
  renderUI(<HostsRoute/>);
  fireEvent.click(await screen.findByText('Connect remote capabilities'));
  const uri='plc-pair://provider?v=1&endpoint=https%3A%2F%2Fhost.example.com%3A47443&id='+'a'.repeat(32)+'&pin='+'b'.repeat(64)+'&secret='+'c'.repeat(64)+'&grants=memory:read';
  fireEvent.change(await screen.findByPlaceholderText('Paste capability invitation'),{target:{value:uri}});
  fireEvent.change(screen.getByPlaceholderText('Gateway name'),{target:{value:'Work'}});
  fireEvent.click(screen.getByText('Request access'));
  expect(await screen.findByText('123456')).toBeTruthy();
  expect(ops.at(-1)).toMatchObject({op:'pair',grants:['memory:read']});
  expect(state.profiles.active).toBe('');
});

it('shares read-only memory from the managed Gateway without issuing a chat invite',async()=>{
  vi.stubGlobal('bytezardLead',{gateway:{target:async()=>'build-box'}});
  const endpoint='https://example.com:47443';
  let grants:string[]|undefined;
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    expect(url).toBe('/v1/local/phones');
    const body=JSON.parse(String(init.body));
    if(body.op==='invite')grants=body.grants;
    return Response.json({enabled:true,endpoint,devices:[],pending:grants?
      {id:'a'.repeat(32),name:'Computer',uri:'plc-pair://provider',grants}:undefined});
  });
  renderUI(<HostsRoute/>);
  fireEvent.click(await screen.findByText('Share capabilities'));
  fireEvent.click(await screen.findByText('Create capability invitation'));
  expect(await screen.findByText('Copy private invitation')).toBeTruthy();
  expect(grants).toEqual(['memory:read']);
  expect(screen.queryByText('Trust this phone')).toBeNull();
});
