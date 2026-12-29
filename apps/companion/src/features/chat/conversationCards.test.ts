// @ts-ignore Vitest executes source-boundary checks in Node.
import type {
  KernelConversationCard,
  KernelTicketWorkItemV2,
  TicketSummary,
} from '@pi-lead-child/protocol';
import { describe, expect, it, vi } from 'vitest';

import type { ConversationCardEntity, LeadTurnEntity, MessageEntity } from '../../state/types';
import {
  buildLeadFooterItems,
  buildLeadTimeline,
  filterLeadTimelineCards,
  formatConversationTime,
} from './LeadConversation';

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('../settings/SavedGateway', () => ({ RemoteNotesLauncher: () => null }));
vi.mock('./MessageComposer', () => ({ MessageComposer: () => null }));
vi.mock('./MessagePartView', () => ({ MessagePartView: () => null }));
vi.mock('../../components/LeadIdentity', () => ({ LeadIdentity: () => null }));
vi.mock('../../components/StatusBadge', () => ({ StatusBadge: () => null }));
vi.mock('../../state/CompanionStateProvider', () => ({
  useCompanionRuntime: () => ({}),
  useControlPlaneStore: () => ({}),
  useWorkspaceStore: () => () => {},
}));
vi.mock('../../state/hooks', () => ({
  useConnectionPhase: () => 'ready',
  useConversationCards: () => ({ cards: [], resource: undefined }),
  useLeadSessionId: () => 'session-1',
  useMessage: () => undefined,
  useMessageIds: () => [],
  useMessagePartIds: () => [],
  useOverview: () => null,
  useTicketInterventions: () => ({ interventions: [], resource: undefined }),
  useTicketSummary: () => undefined,
  useTickets: () => [],
}));

const createdAt = '2026-07-24T08:00:00.000Z';

function message(
  id: string,
  role: MessageEntity['role'],
  turnId = 'turn-1',
  occurredAt = createdAt,
): MessageEntity {
  return {
	    id,
	    sessionId: 'session-1',
	    turnId,
	    ticketId: null,
	    role,
    state: 'completed',
    failure: null,
    clientCommandId: null,
    source: 'snapshot',
    createdAt: occurredAt,
    updatedAt: occurredAt,
  };
}

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
type TransientCard = WithoutId<KernelConversationCard>;

function entity<T extends TransientCard>(card: T, source: 'live' | 'durable', durableId: number | null): ConversationCardEntity {
  return { ...card, id: card.key, source, durableId } as ConversationCardEntity;
}

function execution(source: 'live' | 'durable' = 'live'): ConversationCardEntity {
  return entity({
    key: 'turn:turn-1:ticket:42',
    kind: 'ticket_execution',
    turnId: 'turn-1',
    ticketId: 42,
    operations: [{
      id: 'turn-1:create-ticket',
      name: 'create_ticket',
      state: source === 'live' ? 'running' : 'completed',
      label: '创建工单 #42',
      detail: null,
    }],
    operationsTruncated: false,
    createdAt,
    updatedAt: createdAt,
  }, source, source === 'durable' ? 9 : null);
}

function turn(id: string, ticketId: number | null): LeadTurnEntity {
  return {
    id,
    sessionId: 'session-1',
    ticketId,
    originBindingId: null,
    originKind: ticketId === null ? 'companion' : 'paired:browser:ticket',
    state: 'completed',
    error: null,
    userMessageId: `session-1:${id}:user`,
    assistantMessageId: `session-1:${id}:assistant`,
    createdAt,
    updatedAt: createdAt,
  };
}

describe('Lead conversation card timeline', () => {
  it('formats conversation timestamps with the prototype 24-hour clock', () => {
    expect(formatConversationTime('2026-07-25T07:38:00.000Z', 'Asia/Shanghai', 'zh')).toBe('15:38');
  });

  it('places a turn card after its assistant message while keeping message order', () => {
    const user = message('user-1', 'user');
    const assistant = message('assistant-1', 'assistant');

    expect(buildLeadTimeline([user, assistant], [execution()])).toEqual([
      { kind: 'message', key: 'message:user-1', messageId: 'user-1', cardIds: [] },
      {
        kind: 'message',
        key: 'message:assistant-1',
        messageId: 'assistant-1',
        cardIds: ['turn:turn-1:ticket:42'],
      },
    ]);
  });

  // Topics (features/topics, design rules P18): the main conversation points at a topic with one line.
  it('adds a line where you opened a topic, and a row where a topic brought its conclusion back', () => {
    const user = message('user-1', 'user');
    const assistant = message('assistant-1', 'assistant');
    const topic = (overrides: Partial<import('@pi-lead-child/protocol').TopicDto>): import('@pi-lead-child/protocol').TopicDto => ({
      id: 1, title: 'A topic', state: 'open', openedBy: 'user', originTurnId: 'turn-1', originQuote: 'a quote', originRole: 'assistant', model: null,
      conclusion: null, concludedAt: null, turnCount: 1, lastTurnId: 'tturn_1', lastActivityAt: '2099-01-01T00:00:00.000Z',
      createdAt: '2099-01-01T00:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z', ...overrides,
    });
    const timeline = buildLeadTimeline([user, assistant], [], [], {
      topics: [
        // You opened it from a selected text: a line at that time.
        topic({ id: 1 }),
        // Lead opened it: its line is in that reply of Lead (TurnTopicLinks), so the timeline adds nothing for the opening.
        // It brought a conclusion back: a row at that time.
        topic({ id: 2, openedBy: 'lead', state: 'closed', conclusion: 'At most 3 rounds.', concludedAt: '2099-01-01T01:00:00.000Z' }),
      ],
    });
    expect(timeline.map((item) => item.key)).toEqual([
      'message:user-1', 'message:assistant-1', 'topic-opened:1', 'topic-concluded:2',
    ]);
  });

  it('represents ticket-scoped turns as lightweight direct-message notices', () => {
    const global = message('assistant-1', 'assistant', 'global-turn');

    expect(buildLeadTimeline([global], [], [{
      id: 'ticket-turn',
      sessionId: 'session-1',
      ticketId: 49,
      originBindingId: null,
      originKind: 'paired:browser:ticket',
      state: 'completed',
      error: null,
      userMessageId: 'session-1:ticket-turn:user',
      assistantMessageId: 'session-1:ticket-turn:assistant',
      createdAt: '2026-07-24T08:00:30.000Z',
      updatedAt: '2026-07-24T08:01:00.000Z',
    }])).toEqual([
      { kind: 'message', key: 'message:assistant-1', messageId: 'assistant-1', cardIds: [] },
      { kind: 'ticket-direct', key: 'ticket-direct:ticket-turn', turnId: 'ticket-turn' },
    ]);
  });

  it('keeps ticket-scoped tool cards out of the Lead timeline card feed', () => {
    const ticketCard = execution('durable');
    const globalCard = entity({
      ...ticketCard,
      key: 'turn:global-turn:ticket:49',
      turnId: 'global-turn',
      ticketId: 49,
    }, 'durable', 10);

    expect(filterLeadTimelineCards([ticketCard, globalCard], {
      'turn-1': turn('turn-1', 49),
      'global-turn': turn('global-turn', null),
    }).map((card) => card.id)).toEqual(['turn:global-turn:ticket:49']);
  });

  it('uses one stable timeline identity when a live card becomes durable', () => {
    const live = buildLeadTimeline([], [execution('live')]);
    const durable = buildLeadTimeline([], [execution('durable')]);

    expect(live).toEqual(durable);
    expect(durable).toEqual([
      { kind: 'card', key: 'card:turn:turn-1:ticket:42', cardId: 'turn:turn-1:ticket:42' },
    ]);
  });

  it('deduplicates repeated stable keys and prefers the durable projection', () => {
    const items = buildLeadTimeline([], [execution('live'), execution('durable')]);
    expect(items).toEqual([
      { kind: 'card', key: 'card:turn:turn-1:ticket:42', cardId: 'turn:turn-1:ticket:42' },
    ]);
  });

  it('hides a checkpoint card when an intervention card owns the same checkpoint', () => {
    const checkpoint = entity({
      key: 'checkpoint:12',
      kind: 'checkpoint',
      turnId: null,
      ticketId: 42,
      checkpointId: 12,
      createdAt,
      updatedAt: createdAt,
    }, 'durable', 10);
    const intervention = entity({
      key: 'intervention:approval:18',
      kind: 'intervention',
      turnId: null,
      ticketId: 42,
      checkpointId: 12,
      interventionId: 'approval:18',
      createdAt,
      updatedAt: createdAt,
    }, 'durable', 11);

    expect(buildLeadTimeline([], [checkpoint, intervention])).toEqual([
      { kind: 'card', key: 'card:intervention:approval:18', cardId: 'intervention:approval:18' },
    ]);
  });

  it('keeps unrelated durable checkpoints in chronological order', () => {
    const later = entity({
      key: 'checkpoint:13', kind: 'checkpoint', turnId: null, ticketId: 42, checkpointId: 13,
      createdAt: '2026-07-24T08:02:00.000Z', updatedAt: '2026-07-24T08:02:00.000Z',
    }, 'durable', 13);
    const earlier = entity({
      key: 'checkpoint:12', kind: 'checkpoint', turnId: null, ticketId: 42, checkpointId: 12,
      createdAt: '2026-07-24T08:01:00.000Z', updatedAt: '2026-07-24T08:01:00.000Z',
    }, 'durable', 12);

    expect(buildLeadTimeline([], [later, earlier]).map((item) => item.key)).toEqual([
      'card:checkpoint:12', 'card:checkpoint:13',
    ]);
  });

  it('orders durable cards created at the same time by durable id', () => {
    const lowerDurableId = entity({
      key: 'checkpoint:z-last', kind: 'checkpoint', turnId: null, ticketId: 42, checkpointId: 12,
      createdAt, updatedAt: createdAt,
    }, 'durable', 20);
    const higherDurableId = entity({
      key: 'checkpoint:a-first', kind: 'checkpoint', turnId: null, ticketId: 42, checkpointId: 13,
      createdAt, updatedAt: createdAt,
    }, 'durable', 21);

    expect(buildLeadTimeline([], [higherDurableId, lowerDurableId]).map((item) => item.key)).toEqual([
      'card:checkpoint:z-last', 'card:checkpoint:a-first',
    ]);
  });

  it('inserts unanchored checkpoint feedback between messages by creation time', () => {
    const first = message('assistant-1', 'assistant', 'turn-1', '2026-07-24T08:00:00.000Z');
    const second = message('user-2', 'user', 'turn-2', '2026-07-24T08:02:00.000Z');
    const checkpoint = entity({
      key: 'checkpoint:12', kind: 'checkpoint', turnId: null, ticketId: 42, checkpointId: 12,
      createdAt: '2026-07-24T08:01:00.000Z', updatedAt: '2026-07-24T08:01:00.000Z',
    }, 'durable', 12);

    expect(buildLeadTimeline([first, second], [checkpoint]).map((item) => item.key)).toEqual([
      'message:assistant-1', 'card:checkpoint:12', 'message:user-2',
    ]);
  });

  it('keeps a reply where it started answering; a retried turn moves because it starts again', () => {
    // 2026-11-09（P1）：一行出现以后不再挪动。19:07 开始、20:28 才失败的一轮留在 19:07；
    // 重新开始的一轮（daemon 的 reopenTurn、客户端的 restartLeadTurn 把 createdAt 改成重新开始的时刻）排到后面。
    const failedLate = { ...message('assistant-failed', 'assistant', 'turn-failed', '2026-10-13T11:07:47.000Z'), updatedAt: '2026-10-13T12:28:00.000Z' };
    const notice = message('assistant-notice', 'assistant', 'turn-notice', '2026-10-13T11:12:38.000Z');
    const retried = { ...message('assistant-retried', 'assistant', 'turn-retried', '2026-10-13T12:27:00.000Z'), updatedAt: '2026-10-13T12:28:00.000Z' };
    expect(buildLeadTimeline([failedLate, notice, retried], []).map((item) => item.key)).toEqual([
      'message:assistant-failed', 'message:assistant-notice', 'message:assistant-retried',
    ]);
  });

  // 2026-11-09（用户截图，11-05 18:11）：Lead 在答上一句时你又发了一句（排队），上一轮的回答答完时，它排到了你这句话下面、
  // 而它是在看到你这句话之前写的；你这句话的回答（还在想）排在上一轮的回答上面。会话的先后要和 Lead 看到的先后一样。
  it('places a message that waited for the running turn where Lead got it, below the reply written before it', () => {
    const firstAsk = message('user-1', 'user', 'turn-1', '2026-11-05T10:10:23.000Z');
    const firstReply = { ...message('assistant-1', 'assistant', 'turn-1', '2026-11-05T10:10:50.000Z'), updatedAt: '2026-11-05T10:12:28.439Z' };
    const queuedAsk = message('user-2', 'user', 'turn-2', '2026-11-05T10:11:38.000Z');
    // 送到 Lead 的那一刻（10:12:28.434）开始回答，还在想。
    const answering = { ...message('assistant-2', 'assistant', 'turn-2', '2026-11-05T10:12:28.434Z'), state: 'streaming' as const };
    expect(buildLeadTimeline([firstAsk, firstReply, queuedAsk, answering], []).map((item) => item.key)).toEqual([
      'message:user-1', 'message:assistant-1', 'message:user-2', 'message:assistant-2',
    ]);
  });

  it('keeps a message that has not reached Lead at the bottom, so it does not move when it is delivered', () => {
    const ask = message('user-1', 'user', 'turn-1', '2026-11-04T09:53:43.000Z');
    const reply = { ...message('assistant-1', 'assistant', 'turn-1', '2026-11-04T09:53:43.000Z'), state: 'streaming' as const };
    const queuedAsk = message('user-2', 'user', 'turn-2', '2026-11-04T09:54:15.000Z');
    const queuedSide = { ...message('assistant-2', 'assistant', 'turn-2', '2026-11-04T09:54:15.000Z'), state: 'queued' as const };
    // 排队期间写下的一张卡（不属于哪一轮）。
    const checkpoint = entity({
      key: 'checkpoint:12', kind: 'checkpoint', turnId: null, ticketId: 42, checkpointId: 12,
      createdAt: '2026-11-04T09:55:00.000Z', updatedAt: '2026-11-04T09:55:00.000Z',
    }, 'durable', 12);
    const keys = (pending: boolean) => buildLeadTimeline([ask, reply, queuedAsk, queuedSide], [checkpoint], [], {
      now: new Date('2026-11-04T09:56:00.000Z'), isPendingTurn: (turnId) => pending && turnId === 'turn-2',
    }).filter((item) => item.kind !== 'date').map((item) => item.key);
    expect(keys(true)).toEqual(['message:user-1', 'message:assistant-1', 'card:checkpoint:12', 'message:user-2', 'message:assistant-2']);
  });

  it('renders one assistant message when live and snapshot projections share a turn', () => {
    const live = message('assistant-live', 'assistant', 'turn-shared', '2026-07-24T08:00:00.000Z');
    const snapshot = message('assistant-snapshot', 'assistant', 'turn-shared', '2026-07-24T08:01:00.000Z');
    expect(buildLeadTimeline([live, snapshot], []).map((item) => item.key)).toEqual([
      'message:assistant-snapshot',
    ]);
  });

  it('projects every running or intervention ticket with authoritative progress', () => {
    const tickets: TicketSummary[] = [
      ticketSummary(42, 'running'),
      ticketSummary(43, 'starting'),
      {
        ...ticketSummary(44, 'blocked'),
        attention: { pendingApprovalCount: 1, blockerCount: 1 },
      },
      ticketSummary(45, 'idle'),
      { ...ticketSummary(41, 'running'), status: 'review' },
      {
        ...ticketSummary(55, 'running'),
        status: 'review',
        worklistVisibility: 'background',
      },
      {
        ...ticketSummary(46, 'blocked'),
        parentTicketId: 42,
        rootTicketId: 42,
        attention: { pendingApprovalCount: 1, blockerCount: 1 },
      },
    ];
    const workItems: KernelTicketWorkItemV2[] = [
      workItem(42, 62, 0),
      workItem(43, null, 0),
      workItem(44, 40, 2),
      workItem(41, 100, 0),
      workItem(55, 28, 0),
      workItem(46, 50, 1),
    ];

    // 需要你的工单用共用规则（protocol 的 ticketNeedsUser）和它给的原因：子工单 #46 和草稿 #45 也算。
    // 「执行中」用 ticketTurn：#41 停在 review，但它有 Run 在跑，工单 tab 也把它放在「在执行」。
    expect(buildLeadFooterItems(tickets, workItems)).toEqual([
      { ticketId: 42, stateLabel: 'Running', tone: 'running', progressPercent: 62 },
      { ticketId: 43, stateLabel: 'Starting', tone: 'running', progressPercent: null },
      { ticketId: 44, stateLabel: 'Needs approval', tone: 'attention', progressPercent: null },
      { ticketId: 45, stateLabel: 'Needs confirmation', tone: 'attention', progressPercent: null },
      { ticketId: 41, stateLabel: 'Running', tone: 'running', progressPercent: 100 },
      { ticketId: 55, stateLabel: 'Running', tone: 'running', progressPercent: 28 },
      { ticketId: 46, stateLabel: 'Needs approval', tone: 'attention', progressPercent: null },
    ]);
    // 中文界面用同一套名字的中文。
    expect(buildLeadFooterItems(tickets, workItems, 'zh').map((item) => item.stateLabel))
      .toEqual(['运行中', '启动中', '待审批', '待确认', '运行中', '运行中', '待审批']);
  });
});

function ticketSummary(id: number, state: TicketSummary['runtime']['state']): TicketSummary {
  return {
    id,
    title: `Ticket ${id}`,
    summary: `Summary ${id}`,
    kind: 'task',
    stage: state === 'blocked' ? 'blocked' : state === 'idle' ? 'draft' : 'active',
    status: state === 'blocked' ? 'blocked' : state === 'idle' ? 'draft' : 'active',
    hasRun: state !== 'idle',
    priority: 'normal',
    project: null,
    dueAt: null,
    deferUntil: null,
    updatedAt: createdAt,
    runtime: { state, lastActivityAt: createdAt, activeAttemptId: state === 'idle' ? null : id },
    attention: { pendingApprovalCount: 0, blockerCount: 0 },
  };
}

function workItem(
  ticketId: number,
  progressPercent: number | null,
  pendingInterventionCount: number,
): KernelTicketWorkItemV2 {
  return {
    ticketId,
    timing: {
      firstStartedAt: createdAt,
      completedAt: null,
      statusChangedAt: createdAt,
      computedAt: createdAt,
      elapsedMs: 60_000,
      activeExecutionMs: 60_000,
      statusDurationMs: 60_000,
    },
    activeExecution: {
      attemptId: ticketId,
      role: 'executor',
      runtime: 'codex',
      state: 'running',
      model: null,
      externalSessionId: null,
    },
    pendingInterventionCount,
    latestCheckpointId: 12,
    progress: progressPercent === null ? null : {
      current: progressPercent,
      total: 100,
      percent: progressPercent,
      label: '实现进度',
      source: 'explicit',
      checkpointId: 12,
    },
  };
}
