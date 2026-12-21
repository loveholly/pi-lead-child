// @vitest-environment happy-dom
// 会话顶栏（方案 C，2026-10-28，主题 11.14、F-7）：左栏开着时顶栏不放 Fairy（Fairy 在左栏头部）；
// 手机上和左栏收起时 Fairy 回到顶栏。顶栏写「执行中 N」；输入框上方原来那一行「执行中 · 需要处理 + 工单标签 + 查看全部」去掉。
import type { ConversationTurn, LeadQueue } from '@pi-lead-child/protocol';
import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { renderUI } from '../../../test/render';
import { CompanionRuntimeProvider } from '../../state/CompanionStateProvider';
import { createCompanionStateRuntime, type CompanionRuntimeDependencies } from '../../state/runtime';
import { LeadConversation } from './LeadConversation';
import { DEFAULT_LEAD_NAME } from '@pi-lead-child/protocol';

vi.mock('expo-crypto', () => ({ getRandomBytesAsync: vi.fn(), digest: vi.fn(), CryptoDigestAlgorithm: {} }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), useFocusEffect: () => {} }));

const SESSION = 'lead-session';
const reply: ConversationTurn = {
  id: 'turn-1', originBindingId: null, originKind: 'paired:companion', ticketId: null, state: 'completed',
  userText: '今天有什么事', assistantText: '今天有三件事。', error: null,
  createdAt: '2026-10-28T08:00:00.000Z', updatedAt: '2026-10-28T08:01:00.000Z',
};

function render(props: { railOpen?: boolean; compact?: boolean } = {}, leadQueue: LeadQueue | null = null) {
  const runtime = createCompanionStateRuntime({
    client: {} as CompanionRuntimeDependencies['client'],
    credentials: {} as CompanionRuntimeDependencies['credentials'],
    scheduler: { schedule: () => 0, cancel: () => {}, now: () => 0 },
  });
  runtime.control.setState({ phase: 'ready', connectionState: 'connected', leadQueue });
  runtime.control.getState().replaceConversation(SESSION, [reply]);
  renderUI(
    <CompanionRuntimeProvider runtime={runtime}>
      <LeadConversation {...props} onOpenRail={() => {}} onOpenAll={() => {}} />
    </CompanionRuntimeProvider>,
  );
}

describe('the conversation top bar', () => {
  it('leaves Fairy to the rail while the rail is open, and shows the running count', () => {
    render({ railOpen: true });
    expect(screen.queryByTestId('lead-identity')).toBeNull();
    expect(screen.getByTestId('lead-running-count').getAttribute('aria-label')).toBe('Running 0');
  });

  it('brings Fairy back to the top bar when the rail is closed', () => {
    render({ railOpen: false });
    const identity = screen.getByTestId('lead-identity');
    expect(within(identity).getByRole('img', { name: DEFAULT_LEAD_NAME })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open the work list' })).toBeTruthy();
  });

  // 手机上没有顶栏，左上角是悬浮圆钮里的 Lead 形象（主题 11.20 H-2，2026-11-14 方案 F）。正常状态不写名字和「在线」。
  it('shows Fairy in the floating menu button on the phone, thinking while Lead is in a turn', () => {
    render({ compact: true }, { busy: true, entries: [] });
    expect(within(screen.getByTestId('home-menu')).getByRole('img', { name: `${DEFAULT_LEAD_NAME} is thinking` })).toBeTruthy();
    expect(screen.queryByTestId('lead-identity')).toBeNull();
    expect(within(screen.getByTestId('home-top-bar')).queryByText(DEFAULT_LEAD_NAME)).toBeNull();
  });

  it('hides the waiting button on the phone when nothing waits for you', () => {
    render({ compact: true }, { busy: false, entries: [] });
    expect(screen.queryByTestId('home-waiting')).toBeNull();
  });

  it('drops the summary row above the composer', () => {
    render({ railOpen: true });
    expect(screen.queryByText(/需要处理|需处理/)).toBeNull();
    expect(screen.queryByRole('button', { name: /查看全部|全部 ›/ })).toBeNull();
    // 输入框还在原来那一列里。
    expect(screen.getByTestId('conversation-footer-column').querySelector('[placeholder]')).toBeTruthy();
  });
});

// The sandbox bypass switch lives only in Settings. The conversation shows no marker above the composer,
// whether the switch is on or off (theme 11.17).
describe('the composer while sandbox bypass is on', () => {
  it('shows no sandbox bypass marker above the composer', () => {
    const runtime = createCompanionStateRuntime({
      client: {} as CompanionRuntimeDependencies['client'],
      credentials: {} as CompanionRuntimeDependencies['credentials'],
      scheduler: { schedule: () => 0, cancel: () => {}, now: () => 0 },
    });
    runtime.control.setState({
      phase: 'ready', connectionState: 'connected', leadQueue: null,
      hostBypass: { enabled: true, enabledAt: '2026-10-28T08:00:00.000Z', bindingId: 3, reason: 'turned on in Settings' },
    });
    runtime.control.getState().replaceConversation(SESSION, [reply]);
    renderUI(
      <CompanionRuntimeProvider runtime={runtime}>
        <LeadConversation railOpen onOpenRail={() => {}} onOpenAll={() => {}} />
      </CompanionRuntimeProvider>,
    );
    expect(screen.queryByTestId('host-bypass-bar')).toBeNull();
    expect(screen.queryByText('Sandbox bypass · On')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
    expect(screen.getByTestId('conversation-footer-column').querySelector('[placeholder]')).toBeTruthy();
  });
});
