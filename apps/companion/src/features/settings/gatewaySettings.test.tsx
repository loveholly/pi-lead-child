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
