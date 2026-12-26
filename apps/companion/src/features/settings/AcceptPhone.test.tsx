// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderUI } from '../../../test/render';
import { AcceptPhone } from './AcceptPhone';

const state = vi.hoisted(() => ({ update: vi.fn(), pairDevice: vi.fn() }));
vi.mock('@/data/deviceAdapter', () => ({ deviceAdapter: {} }));
vi.mock('@/data/platformCrypto', () => ({ platformRandomBytes: vi.fn() }));
vi.mock('@/state/CompanionStateProvider', async () => ({
  HostContext: (await import('react')).createContext(state),
  savedHosts: state,
}));

const endpoint = 'https://gateway.example.com:47443';
const secret = 'd'.repeat(64);
const uri = 'plc-pair://device?' + new URLSearchParams({
  v: '1', endpoint, id: '1'.repeat(32), secret, pin: 'b'.repeat(64),
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('shows only the address before contacting the host, then verifies and switches', async () => {
  const onPaired = vi.fn();
  let finish!: (profiles:object) => void;
  state.pairDevice.mockImplementation((_uri, _random, showCode) => {
    showCode('817256');
    return new Promise(resolve => { finish = resolve; });
  });
  const { container } = renderUI(<AcceptPhone uri={uri} close={vi.fn()} onPaired={onPaired}/>);
  expect(screen.getByText(endpoint)).toBeTruthy();
  expect(container.textContent).not.toContain(secret);
  expect(state.pairDevice).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Request access'));
  expect(await screen.findByText('817256')).toBeTruthy();
  expect(state.update).not.toHaveBeenCalled();
  const profiles = { active: 'demo', hosts: [] };
  finish(profiles);
  await waitFor(() => expect(state.update).toHaveBeenCalledWith(profiles));
  expect(onPaired).toHaveBeenCalledOnce();
});

it('blocks malformed invitations without sending any data', () => {
  renderUI(<AcceptPhone uri={uri.replace('https','http')} close={vi.fn()}/>);
  expect(screen.getByText('Invalid device invitation.')).toBeTruthy();
  expect(screen.queryByText('Request access')).toBeNull();
  expect(state.pairDevice).not.toHaveBeenCalled();
});

it('explains when a certificate was issued but the first authenticated request failed', async () => {
  state.pairDevice.mockRejectedValueOnce(new Error('handshake'));
  renderUI(<AcceptPhone uri={uri} close={vi.fn()}/>);
  fireEvent.click(screen.getByText('Request access'));
  expect(await screen.findByText(/first authenticated request failed/)).toBeTruthy();
  expect(screen.queryByText(/Check the network/)).toBeNull();
});
