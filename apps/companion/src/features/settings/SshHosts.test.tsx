// @vitest-environment happy-dom
import { fireEvent, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderUI as render } from '../../../test/render';
import { SshHosts } from './SshHosts';

vi.mock('@/state/hooks', () => ({
  useModelSettings: () => ({ modelSettings: { brain: { chain: [{model:'example/model'}] } } }),
}));
vi.mock('@/state/CompanionStateProvider', async () => ({
  HostContext: (await import('react')).createContext({profiles:{active:''}}),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('checks before installing, retains the alias on failure and verifies the new worker', async () => {
  vi.stubGlobal('bytezardLead', {});
  const requests: any[] = [];
  let failed = false;
  let polls = 0;
  vi.stubGlobal('fetch', async (_url:string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(request);
    const {op,target} = request;
    if (op === 'inspect' && !failed) {
      failed = true;
      return Response.json({error:'ssh'}, {status:409});
    }
    if (op === 'aliases') return Response.json({hosts:[],aliases:['build-box']});
    if (op === 'inspect') return Response.json({hosts:[],environment:{platform:'Linux',arch:'aarch64',python:'3.11',supported:true}});
    const installed = requests.some(r=>r.op==='add');
    // The SSH reverse tunnel can take longer than the install endpoint waits.
    const online = installed && op==='list' && ++polls>=2;
    return Response.json({hosts:installed?[{target:target??'build-box',transport:'worker',online,ready:online}]:[]});
  });
  render(<SshHosts />);
  fireEvent.click(await screen.findByText('Add worker'));
  fireEvent.click(await screen.findByText('build-box'));
  fireEvent.click(screen.getByText('Check SSH connection'));
  expect((await screen.findByRole('alert')).textContent).toContain('SSH');
  fireEvent.click(screen.getByText('Retry'));
  expect(await screen.findByDisplayValue('example/model')).toBeTruthy();
  expect(requests.some(r=>r.op==='add')).toBe(false);
  fireEvent.click(screen.getByText('Install Worker'));
  expect(await screen.findByText('build-box is ready for tickets.')).toBeTruthy();
  fireEvent.click(screen.getByText('Done'));
  expect(await screen.findByText('Ready')).toBeTruthy();
  expect(requests.filter(r=>r.op==='add')).toEqual([{op:'add',target:'build-box',gatewayModel:'example/model',install:true}]);
});

it('shows workers without local SSH administration on a tunneled Gateway',async()=>{
  vi.stubGlobal('bytezardLead', {});
  vi.stubGlobal('fetch',async()=>Response.json({hosts:[{target:'mac-worker',transport:'worker',online:true,ready:true}]}));
  render(<SshHosts remote/>);
  expect(await screen.findByText('Ready')).toBeTruthy();
  expect(screen.queryByText('Add worker')).toBeNull();
  expect(screen.queryByText('Remove')).toBeNull();
  expect(screen.queryByText('Check connection')).toBeNull();
});
