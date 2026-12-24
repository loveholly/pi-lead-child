// @vitest-environment happy-dom
import {cleanup,fireEvent,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {renderUI} from '../../../test/render';
import {DesktopWorkerModels} from './DesktopWorkerModels';

vi.mock('@/state/hooks',()=>({useModelSettings:()=>({})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('shows both catalogs and changes only the Mac worker after Apply',async()=>{
  const data={local:['home/test'],gateway:['cloud/test'],selected:{source:'local',model:'home/test'}};
  const selectModel=vi.fn(async()=>({...data,selected:{source:'gateway',model:'cloud/test'}}));
  vi.stubGlobal('bytezardLead',{gateway:{models:async()=>data,selectModel}});
  renderUI(<DesktopWorkerModels/>);
  fireEvent.click(await screen.findByText('Remote Gateway'));
  fireEvent.click(screen.getByText('cloud/test'));
  expect(selectModel).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Apply to this computer'));
  expect(await screen.findByText('Saved for the next task on this computer.')).toBeTruthy();
  expect(selectModel).toHaveBeenCalledWith('gateway','cloud/test');
});
