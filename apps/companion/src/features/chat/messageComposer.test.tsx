// @vitest-environment happy-dom
// 会话的输入框（2026-10-25，参考 Kimi）：一张卡片，上面是待发的图片，中间是多行文字，下面是「+」、模型名和发送按钮。
// Enter 发送，Shift+Enter 换行，输入法组字时的 Enter 不发送；点「+」选图片，或者粘贴剪贴板里的图片；
// 每张图片是一个 64×64 的小图，可以删掉单张；文字和图片一起发给 Lead。daemon 不收图片时没有「+」。
import { DEFAULT_LEAD_NAME, CHAT_FILES_CAPABILITY, CHAT_IMAGES_CAPABILITY, type ConversationTurn, type LeadStatus, type Overview } from '@pi-lead-child/protocol';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { pickImageFiles, prepareChatImage } from '@/data/chatImagePicker';
import { pickChatFiles } from '@/data/chatFilePicker';
import { presentChatFile } from '@/data/chatFileOpen';
import { composerImage } from '@/data/chatImagePicker.types';

import { renderUI } from '../../../test/render';
import { CompanionRuntimeProvider } from '../../state/CompanionStateProvider';
import { createCompanionStateRuntime, type CompanionRuntimeDependencies } from '../../state/runtime';
import { LeadConversation } from './LeadConversation';

vi.mock('expo-crypto', () => ({ getRandomBytesAsync: vi.fn(), digest: vi.fn(), CryptoDigestAlgorithm: {} }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), useFocusEffect: () => {} }));
// 浏览器里的选图和缩小（canvas、createImageBitmap）happy-dom 没有：换成按文件名给出一张图的替身。
vi.mock('@/data/chatImagePicker', async () => {
  const types = await vi.importActual<typeof import('@/data/chatImagePicker.types')>('@/data/chatImagePicker.types');
  return {
    ChatImageError: types.ChatImageError,
    canPickImages: true,
    canTakePhoto: true,
    pickImageFiles: vi.fn(async () => []),
    prepareChatImage: vi.fn(async (file: File) => {
      if (file.name.startsWith('broken')) throw new types.ChatImageError('这张图片打不开');
      return types.composerImage(`key-${file.name}`, { mimeType: 'image/png', data: btoa(file.name) });
    }),
  };
});
// 文件选择换成替身（浏览器的文件框在测试里打不开）；读文件照旧用 FileReader。
vi.mock('@/data/chatFilePicker', async () => {
  const actual = await vi.importActual<typeof import('@/data/chatFilePicker')>('@/data/chatFilePicker');
  return { ...actual, pickChatFiles: vi.fn(async () => []) };
});
vi.mock('@/data/chatFileOpen', () => ({ presentChatFile: vi.fn(async () => {}) }));
vi.hoisted(() => {
  window.requestAnimationFrame = () => 0;
  window.cancelAnimationFrame = () => {};
});

const SESSION = 'lead-session';
const online: LeadStatus = {
  state: 'online', since: null, failures: 0, reason: null, detail: null, nextAttemptAt: null, lastSuccessAt: null,
};

function overview(): Overview {
  return {
    model: 'anthropic/claude-opus-5-5', sessionId: SESSION, busy: false, runningTicketIds: [],
    counts: { activeTickets: 0, reviewTickets: 0, blockedTickets: 0, pendingApprovals: 0, unreadNotices: 0 },
    aish: null, lead: online,
  };
}

function setup(options: { capabilities?: string[]; turns?: ConversationTurn[]; getChatImage?: unknown; compact?: boolean } = {}) {
  const runtime = createCompanionStateRuntime({
    client: (options.getChatImage ? { getChatImage: options.getChatImage } : {}) as CompanionRuntimeDependencies['client'],
    credentials: {} as CompanionRuntimeDependencies['credentials'],
    scheduler: { schedule: () => 0, cancel: () => {}, now: () => 0 },
  });
  runtime.control.setState({
    phase: 'ready', connectionState: 'connected', overview: overview(),
    capabilities: options.capabilities ?? [CHAT_IMAGES_CAPABILITY],
  });
  runtime.control.getState().replaceConversation(SESSION, options.turns ?? []);
  const sendChat = vi.spyOn(runtime, 'sendChat').mockResolvedValue({ clientMessageId: 'msg_1' });
  renderUI(<CompanionRuntimeProvider runtime={runtime}><LeadConversation compact={options.compact ?? false} /></CompanionRuntimeProvider>);
  return { runtime, sendChat };
}

const input = () => screen.getByTestId('composer-input') as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const enter = (init: KeyboardEventInit & { keyCode?: number } = {}) =>
  fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter', keyCode: 13, ...init });
const png = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });

async function paste(files: File[], text = '') {
  await act(async () => {
    fireEvent.paste(input(), {
      clipboardData: {
        getData: (kind: string) => (kind === 'text/plain' ? text : ''),
        items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
        files,
      },
    });
  });
}

const thumbnails = () => screen.queryAllByTestId(/^composer-image-\d+$/);

beforeEach(() => {
  vi.mocked(pickImageFiles).mockReset().mockResolvedValue([]);
  vi.mocked(prepareChatImage).mockClear();
  vi.mocked(pickChatFiles).mockReset().mockResolvedValue([]);
  vi.mocked(presentChatFile).mockClear();
});

describe('the message composer', () => {
  it('sends on Enter, puts a newline on Shift+Enter, and leaves the Enter that confirms a candidate alone', () => {
    const { sendChat } = setup();
    expect(input().tagName).toBe('TEXTAREA');
    expect(input().placeholder).toBe(`Message ${DEFAULT_LEAD_NAME}`);
    type('第一行');
    enter({ shiftKey: true });
    enter({ isComposing: true });
    enter({ keyCode: 229 });
    expect(sendChat).not.toHaveBeenCalled();
    type('第一行\n第二行');
    enter();
    // 只有文字的消息和以前一样发（不带图片参数）。
    expect(sendChat).toHaveBeenCalledWith('第一行\n第二行', undefined, undefined);
    expect(input().value).toBe('');
  });

  // 2026-11-02 用户：发完消息后输入框要有焦点，好接着打字。点发送按钮时浏览器先把焦点给了按钮，按钮随后变灰（没有可发的了），
  // 焦点掉到页面上。
  it('puts the focus back in the input after the send button sends', () => {
    const { sendChat } = setup();
    type('在吗');
    const send = screen.getByTestId('send-message');
    // 浏览器在按下鼠标时把焦点给按钮（happy-dom 的 click 不会）。
    send.focus();
    fireEvent.click(send);
    expect(sendChat).toHaveBeenCalledWith('在吗', undefined, undefined);
    expect(document.activeElement).toBe(input());
  });

  it('keeps the focus in the input when Enter sends', () => {
    setup();
    input().focus();
    type('在吗');
    enter();
    expect(document.activeElement).toBe(input());
  });

  it('keeps the send button grey and inactive until there is something to send', () => {
    const { sendChat } = setup();
    const send = screen.getByTestId('send-message');
    expect(send.getAttribute('aria-disabled')).toBe('true');
    enter();
    fireEvent.click(send);
    expect(sendChat).not.toHaveBeenCalled();
    type('在吗');
    expect(screen.getByTestId('send-message').getAttribute('aria-disabled')).toBeNull();
  });

  it('shows pasted images above the text, removes one, and sends the rest with the text', async () => {
    const { sendChat } = setup();
    await paste([png('a.png'), png('b.png')]);
    await waitFor(() => expect(thumbnails()).toHaveLength(2));
    expect(screen.getByTestId('composer-image-0').querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa('a.png')}`);

    fireEvent.click(screen.getByTestId('composer-image-0-remove'));
    expect(thumbnails()).toHaveLength(1);
    expect(screen.getByTestId('composer-image-0').getAttribute('aria-label')).toBe('Image 1');

    type('看这张');
    enter();
    expect(sendChat).toHaveBeenCalledWith('看这张', undefined, undefined, [{ mimeType: 'image/png', data: btoa('b.png') }]);
    expect(thumbnails()).toHaveLength(0);
  });

  // 2026-11-19：点一张待发的小图全屏看大图（通用的 ImageViewer），左右滑看别的，「删掉这张」去掉它；删光了自己关上。
  it('opens a waiting image full screen, and removes it from there', async () => {
    setup();
    await paste([png('a.png'), png('b.png')]);
    await waitFor(() => expect(thumbnails()).toHaveLength(2));
    fireEvent.click(screen.getByTestId('composer-image-1-open'));
    const viewer = await screen.findByTestId('composer-image-viewer');
    expect(viewer.getAttribute('aria-label')).toBe('Image 2 of 2, Image 2');
    fireEvent.click(screen.getByTestId('composer-image-viewer-action-remove'));
    expect(thumbnails()).toHaveLength(1);
    expect(screen.getByTestId('composer-image-viewer').getAttribute('aria-label')).toBe('Image 1 of 1, Image 1');
    fireEvent.click(screen.getByTestId('composer-image-viewer-action-remove'));
    expect(thumbnails()).toHaveLength(0);
    await waitFor(() => expect(screen.queryByTestId('composer-image-viewer')).toBeNull());
  });

  it('pastes text as text even when the clipboard also has an image', async () => {
    setup();
    await paste([png('cells.png')], 'A1\tB1');
    expect(prepareChatImage).not.toHaveBeenCalled();
    expect(thumbnails()).toHaveLength(0);
  });

  it('adds images picked from the + button, and sends an image without text', async () => {
    const { sendChat } = setup();
    vi.mocked(pickImageFiles).mockResolvedValue([png('photo.png')]);
    await act(async () => { fireEvent.click(screen.getByTestId('composer-attach')); });
    await waitFor(() => expect(thumbnails()).toHaveLength(1));
    fireEvent.click(screen.getByTestId('send-message'));
    expect(sendChat).toHaveBeenCalledWith('', undefined, undefined, [{ mimeType: 'image/png', data: btoa('photo.png') }]);
  });

  // 手机上的加号面板（主题 H-7，2026-11-19）：「拍照」打开相机，「图片」打开系统相册；选好的图进输入框。
  it('offers Camera and Photos in the phone plus sheet, and adds the photo it takes', async () => {
    setup({ compact: true });
    vi.mocked(pickImageFiles).mockResolvedValue([png('shot.png')]);
    await act(async () => { fireEvent.click(screen.getByTestId('composer-plus')); });
    expect(await screen.findByTestId('lead-plus-photos')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('lead-plus-camera')); });
    expect(pickImageFiles).toHaveBeenCalledWith('camera', 'en');
    await waitFor(() => expect(thumbnails()).toHaveLength(1));
  });

  it('says why the camera could not open', async () => {
    setup({ compact: true });
    const types = await vi.importActual<typeof import('@/data/chatImagePicker.types')>('@/data/chatImagePicker.types');
    vi.mocked(pickImageFiles).mockRejectedValue(new types.ChatImageError('Lead-Child cannot use the camera. Allow it in Settings.'));
    await act(async () => { fireEvent.click(screen.getByTestId('composer-plus')); });
    const camera = await screen.findByTestId('lead-plus-camera');
    await act(async () => { fireEvent.click(camera); });
    await waitFor(() => expect(screen.getByTestId('composer-notice').textContent).toBe('Lead-Child cannot use the camera. Allow it in Settings.'));
  });

  // 2026-11-19：daemon 收文件时，「+」什么文件都能选。图片照旧按图片发，别的是一张文件卡（主题 A-2），和文字一起发给 Lead。
  it('adds files from the + button as file cards, keeps pictures as images, and sends both', async () => {
    const { sendChat } = setup({ capabilities: [CHAT_IMAGES_CAPABILITY, CHAT_FILES_CAPABILITY] });
    const log = new File(['line 212: password is empty'], 'release.log', { type: 'text/plain' });
    vi.mocked(pickChatFiles).mockResolvedValue([
      { name: 'release.log', mimeType: 'text/plain', size: log.size, blob: log },
      { name: 'shot.png', mimeType: 'image/png', size: 4, blob: png('shot.png') },
    ]);
    await act(async () => { fireEvent.click(screen.getByTestId('composer-attach')); });
    await waitFor(() => expect(screen.getByTestId('composer-file-0').textContent).toContain('release.log'));
    expect(screen.getByTestId('composer-file-0').textContent).toContain('27 B · Text');
    await waitFor(() => expect(thumbnails()).toHaveLength(1));
    type('看日志');
    enter();
    expect(sendChat).toHaveBeenCalledWith('看日志', undefined, undefined, [{ mimeType: 'image/png', data: btoa('shot.png') }], undefined, undefined, [
      { name: 'release.log', mimeType: 'text/plain', data: btoa('line 212: password is empty') },
    ]);
    expect(screen.queryByTestId('composer-file-0')).toBeNull();
  });

  it('refuses a file over 10 MB and says why', async () => {
    setup({ capabilities: [CHAT_IMAGES_CAPABILITY, CHAT_FILES_CAPABILITY] });
    vi.mocked(pickChatFiles).mockResolvedValue([{ name: 'dump.bin', mimeType: 'application/octet-stream', size: 11 * 1024 * 1024 }]);
    await act(async () => { fireEvent.click(screen.getByTestId('composer-attach')); });
    await waitFor(() => expect(screen.getByTestId('composer-notice').textContent).toBe('dump.bin is larger than 10 MB.'));
    expect(screen.queryByTestId('composer-file-0')).toBeNull();
  });

  it('offers Files in the phone plus sheet only when the daemon takes files', async () => {
    setup({ compact: true, capabilities: [CHAT_IMAGES_CAPABILITY, CHAT_FILES_CAPABILITY] });
    await act(async () => { fireEvent.click(screen.getByTestId('composer-plus')); });
    const files = await screen.findByTestId('lead-plus-files');
    await act(async () => { fireEvent.click(files); });
    expect(pickChatFiles).toHaveBeenCalled();
  });

  it('shows the files you sent as cards that open the file', async () => {
    const getChatFile = vi.fn(async () => ({ id: 'file_1', name: 'release.log', mimeType: 'text/plain', size: 27, data: btoa('x') }));
    const runtime = createCompanionStateRuntime({
      client: { getChatFile } as unknown as CompanionRuntimeDependencies['client'],
      credentials: {} as CompanionRuntimeDependencies['credentials'],
      scheduler: { schedule: () => 0, cancel: () => {}, now: () => 0 },
    });
    runtime.control.setState({ phase: 'ready', connectionState: 'connected', overview: overview(), capabilities: [CHAT_FILES_CAPABILITY] });
    runtime.control.getState().replaceConversation(SESSION, [{
      id: 'turn-f', originBindingId: 1, originKind: 'paired:companion', ticketId: null, state: 'completed',
      userText: '看日志', assistantText: '好。', error: null, createdAt: '2026-11-19T03:00:00.000Z', updatedAt: '2026-11-19T03:00:05.000Z',
      files: [{ id: 'file_1', name: 'release.log', mimeType: 'text/plain', size: 27 }],
    }]);
    renderUI(<CompanionRuntimeProvider runtime={runtime}><LeadConversation /></CompanionRuntimeProvider>);
    const card = screen.getByTestId('user-message-file-0');
    expect(card.textContent).toContain('release.log');
    await act(async () => { fireEvent.click(screen.getByTestId('user-message-file-0-open')); });
    await waitFor(() => expect(presentChatFile).toHaveBeenCalledWith(expect.objectContaining({ name: 'release.log', data: btoa('x') })));
  });

  it('keeps at most 8 images and says why one could not be added', async () => {
    setup();
    await paste(Array.from({ length: 9 }, (_, index) => png(`${index}.png`)));
    await waitFor(() => expect(thumbnails()).toHaveLength(8));
    expect(screen.getByTestId('composer-notice').textContent).toBe('A message can have at most 8 images. The extra images were not added.');

    fireEvent.click(screen.getByTestId('composer-image-0-remove'));
    await paste([png('broken.png')]);
    await waitFor(() => expect(screen.getByTestId('composer-notice').textContent).toBe('这张图片打不开'));
    expect(thumbnails()).toHaveLength(7);
  });

  it('has no + button, and ignores pasted images, when the daemon does not accept images', async () => {
    setup({ capabilities: [] });
    expect(screen.queryByTestId('composer-attach')).toBeNull();
    await paste([png('a.png')]);
    expect(prepareChatImage).not.toHaveBeenCalled();
    expect(thumbnails()).toHaveLength(0);
  });

  // 2026-11-16 用户：桌面上的模型放回输入框原来的位置（工具栏右边、发送按钮前面）。
  it('shows the model on the toolbar, before the send button', () => {
    setup();
    const button = screen.getByTestId('lead-model-button');
    const send = screen.getByTestId('send-message');
    expect(button.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // /model 是界面自己的命令：打开换模型的浮层，从不发给 Lead。
  it('never sends /model to Lead: it opens the model picker and clears the input', async () => {
    const { sendChat } = setup();
    for (const command of ['/model', '  /MODEL  ']) {
      await act(async () => { type(command); });
      await act(async () => { enter(); });
      expect(input().value).toBe('');
      // 浮层打开了（手机宽度是底部面板，桌面是锚定浮层；两种都有「正在用」那一行）。
      expect(await screen.findByTestId('lead-model-in-use')).toBeTruthy();
      await act(async () => { fireEvent.click(screen.getByTestId('lead-model-picker-scrim')); });
      await waitFor(() => expect(screen.queryByTestId('lead-model-in-use')).toBeNull());
    }
    await act(async () => { fireEvent.click(screen.getByTestId('send-message')); });
    expect(sendChat).not.toHaveBeenCalled();
    // 只是开头像命令的话照常发。
    await act(async () => { type('/model please use opus'); });
    await act(async () => { enter(); });
    expect(sendChat).toHaveBeenCalledTimes(1);
    expect(sendChat.mock.calls[0]![0]).toBe('/model please use opus');
  });

  // 2026-11-18: /compact compacts Lead's context (POST /v1/lead/compact). It is not a message to Lead, and Lead's model stays.
  it('never sends /compact to Lead: it asks the daemon to compact, and says what happens', async () => {
    const { runtime, sendChat } = setup();
    const compact = vi.spyOn(runtime, 'compactLeadContext').mockResolvedValue({
      applied: 'after_turn', model: 'acme/gpt-6-luna', tokensBefore: 180_000, existing: false, requestApplied: true, candidates: [], reason: null,
    });
    await act(async () => { type('/compact acme/gpt-6-luna -- keep the details of ticket 12'); });
    await act(async () => { enter(); });
    expect(compact).toHaveBeenCalledWith({ model: 'acme/gpt-6-luna', instructions: 'keep the details of ticket 12' });
    expect(sendChat).not.toHaveBeenCalled();
    expect(input().value).toBe('');
    expect((await screen.findByTestId('composer-command-notice')).textContent)
      .toBe('The context is compacted with acme/gpt-6-luna after the current turn. The result shows in the conversation.');

    // Review 2026-11-18 (items 1 and 7): the user's own words name the model. Several matches: one short line with the
    // candidates, not the catalog. A failed request: the page's own text by the status, never the server's text.
    compact.mockResolvedValueOnce({
      applied: 'model_ambiguous', model: 'gpt 6 luna', tokensBefore: 180_000, existing: false, requestApplied: false,
      candidates: ['auto/gpt-6-luna', 'codex/gpt-6-luna'], reason: 'several models match',
    });
    await act(async () => { type('/compact gpt 6 luna'); });
    await act(async () => { enter(); });
    expect(compact).toHaveBeenLastCalledWith({ model: 'gpt 6 luna' });
    await waitFor(() => expect(screen.getByTestId('composer-command-notice').textContent)
      .toBe('Several models match "gpt 6 luna": auto/gpt-6-luna, codex/gpt-6-luna. Write the full name, for example /compact auto/gpt-6-luna.'));

    compact.mockRejectedValueOnce(Object.assign(new Error('the Lead session cannot compact'), { status: 409, code: 'conflict' }));
    await act(async () => { type('/compact'); });
    await act(async () => { enter(); });
    await waitFor(() => expect(screen.getByTestId('composer-command-notice').textContent).toBe('Lead cannot compact the context now. Try again in a moment.'));

    // The next message clears the line.
    await act(async () => { type('hello'); });
    await act(async () => { enter(); });
    expect(sendChat).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('composer-command-notice')).toBeNull();
  });
});

describe('images in the conversation', () => {
  it('shows the images you sent above your message, and an image-only message without a bubble', async () => {
    const getChatImage = vi.fn(async (id: string) => ({ id, mimeType: 'image/png', data: 'iVBORw0KGgo=' }));
    const turns: ConversationTurn[] = [
      {
        id: 'turn-1', originBindingId: 1, originKind: 'paired:companion', ticketId: null, state: 'completed',
        userText: '这是什么', assistantText: '一张图。', error: null,
        createdAt: '2026-10-25T01:00:00.000Z', updatedAt: '2026-10-25T01:00:01.000Z',
        images: [{ id: 'img_1', mimeType: 'image/png' }],
      },
      {
        id: 'turn-2', originBindingId: 1, originKind: 'paired:companion', ticketId: null, state: 'completed',
        userText: '', assistantText: '又一张。', error: null,
        createdAt: '2026-10-25T01:01:00.000Z', updatedAt: '2026-10-25T01:01:01.000Z',
        images: [{ id: 'img_2', mimeType: 'image/png' }],
      },
    ];
    setup({ turns, getChatImage });
    const messages = screen.getAllByTestId('user-message');
    expect(messages).toHaveLength(2);
    expect(messages[0]!.textContent).toContain('这是什么');
    await waitFor(() => expect(messages[0]!.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo='));
    expect(messages[0]!.querySelector('[data-testid="user-bubble"]')).not.toBeNull();
    // 只发了图片：有小图，没有空的气泡。
    expect(messages[1]!.querySelector('[data-testid="user-message-images"]')).not.toBeNull();
    expect(messages[1]!.querySelector('[data-testid="user-bubble"]')).toBeNull();
    expect(getChatImage).toHaveBeenCalledTimes(2);
  });
});

// composerImage 是替身和真实现共用的：地址就是图片的 data: URI。
describe('composerImage', () => {
  it('builds a data URI the thumbnail can show', () => {
    expect(composerImage('k', { mimeType: 'image/webp', data: 'UklGRg==' }).uri).toBe('data:image/webp;base64,UklGRg==');
  });
});
