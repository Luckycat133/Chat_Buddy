import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeChat, normalizeMessage, getDirectPeerId, getChatActivityTimestamp, isTaskParticipant } from './ChatNormalizer';

const mocks = vi.hoisted(() => {
  const store = new Map();
  const processTurn = vi.fn();

  return {
    store,
    processTurn,
    storage: {
      get: vi.fn((key, defaultValue = null) => (store.has(key) ? store.get(key) : defaultValue)),
      set: vi.fn((key, value) => {
        store.set(key, value);
      }),
      remove: vi.fn((key) => {
        store.delete(key);
      }),
    },
    chatStorage: {
      migrateFromLocalStorage: vi.fn().mockResolvedValue(undefined),
      loadChats: vi.fn().mockResolvedValue(null),
      saveChats:vi.fn().mockResolvedValue({status:'committed'}),
    },
    cleanMessageContent: vi.fn((content) => String(content || '').trim()),
    callAI: vi.fn(),
    extractGroupMemoriesAsync: vi.fn().mockResolvedValue(undefined),
    getPresenceMap: vi.fn(() => ({ 'ai-1': 'online' })),
    getMoodMap: vi.fn(() => ({ 'ai-1': { promptHint: 'happy' } })),
    checkReEngagement: vi.fn(() => null),
    addBookmark: vi.fn(() => true),
    removeBookmark: vi.fn(() => true),
    getBookmarks: vi.fn(() => []),
    isBookmarked: vi.fn(() => false),
  };
});

vi.mock('../../services/storage/StorageService', () => ({
  storage: mocks.storage,
}));

vi.mock('../../services/storage/ChatStorageService', () => ({
  default: mocks.chatStorage,
}));

vi.mock('./AIPipeline', () => ({
  AIPipeline: class {
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.processTurn = mocks.processTurn;
    }
  },
}));

vi.mock('../../features/chat/services/chatService', () => ({
  cleanMessageContent: mocks.cleanMessageContent,
  callAI: mocks.callAI,
}));

vi.mock('../memory/ContextCompressor', () => ({
  extractGroupMemoriesAsync: mocks.extractGroupMemoriesAsync,
}));

vi.mock('../presence/PresenceService', () => ({
  getPresenceMap: mocks.getPresenceMap,
}));

vi.mock('../presence/MoodService', () => ({
  getMoodMap: mocks.getMoodMap,
}));

vi.mock('../presence/GreetingService', () => ({
  checkReEngagement: mocks.checkReEngagement,
}));

vi.mock('../../features/chat/services/BookmarkService', () => ({
  addBookmark: mocks.addBookmark,
  removeBookmark: mocks.removeBookmark,
  getBookmarks: mocks.getBookmarks,
  isBookmarked: mocks.isBookmarked,
}));

import { ChatEngine } from './ChatEngine';

const personas = [
  { id: 'ai-1', name: 'Luna', agentType: 'task-specialist', personality: 'gentle', style: 'casual' },
  { id: 'ai-2', name: 'Max', agentType: 'companion', personality: 'fun', style: 'short' },
];
const createdEngines = [];

function seedCanonicalChats(chats) {
  mocks.store.set('chat-buddy-chats', chats);
}

function createEngineWithChats(chats) {
  seedCanonicalChats(chats);
  const engine = new ChatEngine();
  engine.init(personas);
  createdEngines.push(engine);
  return engine;
}

describe('ChatEngine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.store.clear();
    mocks.storage.get.mockClear();
    mocks.storage.set.mockClear();
    mocks.chatStorage.migrateFromLocalStorage.mockReset();
    mocks.chatStorage.migrateFromLocalStorage.mockResolvedValue(undefined);
    mocks.chatStorage.loadChats.mockReset();
    mocks.chatStorage.loadChats.mockResolvedValue(null);
    mocks.chatStorage.saveChats.mockReset();
    mocks.chatStorage.saveChats.mockResolvedValue({status:'committed'});
    mocks.cleanMessageContent.mockReset();
    mocks.cleanMessageContent.mockImplementation((content) => String(content || '').trim());
    mocks.callAI.mockReset();
    mocks.extractGroupMemoriesAsync.mockClear();
    mocks.processTurn.mockClear();
    mocks.checkReEngagement.mockReset();
    mocks.checkReEngagement.mockReturnValue(null);
    mocks.addBookmark.mockClear();
    mocks.removeBookmark.mockClear();
    mocks.getBookmarks.mockClear();
    mocks.isBookmarked.mockClear();
  });

  afterEach(async () => {
    const chains=[];
    while (createdEngines.length > 0) {
      const engine = createdEngines.pop();
      engine.destroy();chains.push(engine._storageChain);
    }
    await Promise.all(chains);
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each(['local', 'indexedDB'])('R27 cold %s hydration preserves both independent local custom-assistant topics', async source => {
    const id = 'custom-agent-old';
    const topics = ['topic-one', 'topic-two'].map((topic, index) => ({ id: topic, name: topic,
      participants: ['user-me', id], messages: [{ id: `message-${index}`, senderId: 'user-me', content: topic, timestamp: '2024-01-01T00:00:00Z' }] }));
    if (source === 'local') seedCanonicalChats(topics);
    else mocks.chatStorage.loadChats.mockResolvedValueOnce(topics);
    const engine = new ChatEngine(); createdEngines.push(engine);
    await engine.init([...personas]);
    expect(engine.chats.map(chat => chat.id).sort()).toEqual(['topic-one', 'topic-two']);
    expect(engine.chats.flatMap(chat => chat.messages.map(message => message.content)).sort()).toEqual(['topic-one', 'topic-two']);
  });

  it('R27 persona changes publish immutable snapshots without mutating the caller’s base catalog', () => {
    const initial = [{ id: 'ai-one', name: 'One', agentType: 'social-companion' }];
    const engine = new ChatEngine(); createdEngines.push(engine); engine.init(initial);
    const before = engine.getState(); const listener = vi.fn(); engine.subscribe(listener);
    engine.addPersona({ id: 'custom-agent-one', name: 'Custom', agentType: 'task-specialist' });
    expect(initial).toHaveLength(1);
    expect(before.personas).toEqual(initial);
    expect(engine.getState().personas.map(persona => persona.id)).toEqual(['ai-one', 'custom-agent-one']);
    expect(listener).toHaveBeenCalled();
    const added = engine.getState().personas;
    engine.removePersona('custom-agent-one');
    expect(added).toHaveLength(2);
    expect(engine.getState().personas).toEqual(initial);
  });

  it('test_when_legacy_storage_key_exists_should_migrate_and_store_metadata', async () => {
    // Given
    mocks.store.set('chat-buddy:chat-buddy-chats', [
      { id: 'chat-legacy', participants: ['user-me', 'ai-1'], messages: [] },
    ]);

    // When
    const engine = new ChatEngine();
    const hydration=engine.init(personas);
    createdEngines.push(engine);

    // Then
    expect(engine.chats).toHaveLength(1);
    expect(mocks.storage.set).not.toHaveBeenCalled();
    await hydration;
    expect(mocks.storage.set).toHaveBeenCalledWith('chat-buddy-chats', expect.any(Array));
    expect(mocks.storage.set).toHaveBeenCalledWith(
      'migrations',
      expect.objectContaining({
        chatStorageV2: expect.objectContaining({
          from: 'chat-buddy:chat-buddy-chats',
          to: 'chat-buddy-chats',
        }),
      })
    );
  });

  it.each([
    ['local', false], ['local', true], ['indexedDB', false], ['indexedDB', true],
  ])('keeps recalls after consolidating and reopening %s snapshots (canonical recalled: %s)', async (source, canonicalRecalled) => {
    const shared = { id: 'shared', senderId: 'ai-2', content: 'withdrawn', timestamp: '2024-01-02T00:00:00Z' };
    const next = { ...shared, id: 'next', timestamp: '2024-01-03T00:00:00Z' };
    // A more recently active chat can contain an older copy of an individual message.
    const latestCopy = { ...shared, readBy: ['user-me'], ...(canonicalRecalled ? { recalled: true } : {}) };
    const newer = { id: 'new', participants: ['user-me', 'ai-2'], messages: [latestCopy, next], lastMessage: next };
    const older = { id: 'old', participants: newer.participants, messages: [
      { ...shared, recalled: !canonicalRecalled },
      // An invalid ID-less entry must not recall another message by text/sender.
      { ...shared, id: undefined, recalled: true },
      // Nor may a stale record for a different sender recall the retained sender's message.
      { ...next, senderId: 'user-me', recalled: true },
      { ...next, senderId: undefined, recalled: true },
    ], lastMessage: shared };
    const copies = canonicalRecalled ? [older, newer] : [newer, older];
    if (source === 'local') seedCanonicalChats(copies);
    else mocks.chatStorage.loadChats.mockResolvedValueOnce(copies);
    const engine = new ChatEngine();
    createdEngines.push(engine);
    const check = () => {
      for (const snapshot of [engine.getState().chats, mocks.store.get('chat-buddy-chats')]) {
        expect(snapshot).toHaveLength(1);
        expect(snapshot[0].id).toBe('new');
        expect(snapshot[0].messages.map(m => m.id)).toEqual(['shared', 'next']);
        expect(snapshot[0].messages[0]).toMatchObject({ id: 'shared', recalled: true, readBy: ['user-me'] });
        expect(snapshot[0].messages.filter(m => !m.recalled).map(m => m.id)).toEqual(['next']);
        expect(snapshot[0].lastMessage.id).toBe('next');
      }
    };
    await engine.init(personas);
    check();
    await engine.init(personas);
    check();
    expect(latestCopy.recalled).toBe(canonicalRecalled || undefined);
  });

  it('test_when_send_message_with_empty_cleaned_content_should_not_mutate_chat', () => {
    // Given
    const engine = createEngineWithChats([
      { id: 'chat-1', participants: ['user-me', 'ai-1'], messages: [] },
    ]);
    mocks.storage.set.mockClear();
    mocks.cleanMessageContent.mockReturnValue('');

    // When
    engine.sendMessage('chat-1', '   ');

    // Then
    expect(engine.chats[0].messages).toHaveLength(0);
    expect(mocks.storage.set).not.toHaveBeenCalled();
  });

  it('test_when_send_message_to_valid_chat_should_append_message_and_trigger_ai_flow', async () => {
    // Given
    const engine = createEngineWithChats([
      { id: 'chat-1', name: 'Task Chat', participants: ['user-me', 'ai-1'], messages: [] },
    ]);
    const onUserMessage = vi.fn();
    engine.registerOnUserMessage(onUserMessage);

    // When
    engine.sendMessage('chat-1', 'hello world');
    await Promise.resolve();

    // Then
    expect(engine.chats[0].messages).toHaveLength(1);
    expect(onUserMessage).toHaveBeenCalledWith('chat-1', ['ai-1']);
    expect(mocks.callAI).not.toHaveBeenCalled();
    expect(engine.chats[0].name).toBe('hello world');
    expect(mocks.processTurn).toHaveBeenCalled();
  });

  it('test_when_user_message_contains_brackets_should_preserve_the_original_text', () => {
    const engine = createEngineWithChats([
      { id: 'chat-1', name: 'Code Chat', participants: ['user-me', 'ai-1'], messages: [] },
    ]);
    const codeMessage = 'function first(xs) { return xs[1]; }';

    engine.sendMessage('chat-1', codeMessage);

    expect(engine.chats[0].messages[0].content).toBe(codeMessage);
    expect(mocks.cleanMessageContent).not.toHaveBeenCalled();
  });

  it('test_when_ai_message_is_received_should_apply_control_marker_cleaning', () => {
    const engine = createEngineWithChats([
      { id: 'chat-1', name: 'Code Chat', participants: ['user-me', 'ai-1'], messages: [] },
    ]);
    mocks.cleanMessageContent.mockReturnValue('const first = xs[0];');

    engine.sendMessage('chat-1', '[SCHEDULE:1] const first = xs[0];', 'ai-1');

    expect(mocks.cleanMessageContent).toHaveBeenCalledWith('[SCHEDULE:1] const first = xs[0];');
    expect(engine.chats[0].messages[0].content).toBe('const first = xs[0];');
  });

  it('test_when_ai_repeats_its_speaker_label_should_strip_all_leading_labels', () => {
    const engine = createEngineWithChats([
      { id: 'chat-1', name: 'Luna', participants: ['user-me', 'ai-1'], messages: [] },
    ]);
    mocks.cleanMessageContent.mockImplementation((content) => content);

    engine.sendMessage('chat-1', 'Luna: Luna：月光正好。', 'ai-1');

    expect(engine.chats[0].messages[0].content).toBe('月光正好。');
  });

  it('test_when_direct_chat_ai_is_busy_should_keep_the_next_user_message_unsent', () => {
    const engine = createEngineWithChats([
      { id: 'chat-1', name: 'Luna', participants: ['user-me', 'ai-1'], messages: [] },
    ]);
    engine.typingIndicators['chat-1'] = ['ai-1'];

    const result = engine.sendMessage('chat-1', '等你回复完再说');

    expect(result).toEqual({ success: false, error: 'ai_busy' });
    expect(engine.chats[0].messages).toHaveLength(0);
    expect(mocks.processTurn).not.toHaveBeenCalled();
  });

  it('test_when_direct_ai_turn_starts_should_mark_busy_immediately_until_pipeline_finishes', async () => {
    let resolveTurn;
    mocks.processTurn.mockImplementationOnce(() => new Promise(resolve => { resolveTurn = resolve; }));
    const engine = createEngineWithChats([
      { id: 'chat-1', name: 'Luna', participants: ['user-me', 'ai-1'], messages: [] },
    ]);

    engine.sendMessage('chat-1', '第一条');

    expect(engine.typingIndicators['chat-1']).toEqual(['ai-1']);
    expect(engine.sendMessage('chat-1', '第二条')).toEqual({ success: false, error: 'ai_busy' });

    resolveTurn();
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.typingIndicators['chat-1']).toBeUndefined();
  });

  it('test_when_ai_turn_fails_should_store_a_retryable_error_and_retry_the_same_user_turn', async () => {
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        name: 'Luna',
        participants: ['user-me', 'ai-1'],
        messages: [{ id: 'user-1', senderId: 'user-me', content: '你好', timestamp: '2026-08-13T00:00:00.000Z' }],
      },
    ]);

    engine.aiPipeline.callbacks.onError('chat-1', 'ai-1', {
      status: 504,
      userMessageId: 'user-1',
      language: 'zh',
    });
    const errorMessage = engine.chats[0].messages.at(-1);

    expect(errorMessage).toMatchObject({
      senderId: 'ai-1',
      type: 'ai_error',
      status: 'error',
      retryUserMessageId: 'user-1',
    });
    expect(errorMessage.content).toContain('504');

    const retryResult = engine.retryAIResponse('chat-1', errorMessage.id);
    expect(retryResult).toEqual({ success: true });
    expect(engine.chats[0].messages.some(message => message.id === errorMessage.id)).toBe(false);
    expect(mocks.processTurn).toHaveBeenCalledWith(
      expect.objectContaining({ lastMessage: expect.objectContaining({ id: 'user-1' }) }),
      personas,
      expect.objectContaining({ id: 'ai-1' }),
      expect.any(Object),
    );
  });

  it('test_when_user_moves_on_after_a_failed_turn_should_remove_the_stale_retry_card', () => {
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        name: 'Luna',
        participants: ['user-me', 'ai-1'],
        messages: [
          { id: 'user-1', senderId: 'user-me', content: '第一问', timestamp: '2026-08-13T00:00:00.000Z' },
          { id: 'error-1', senderId: 'ai-1', type: 'ai_error', content: '失败', retryUserMessageId: 'user-1', timestamp: '2026-08-13T00:01:00.000Z' },
        ],
      },
    ]);

    engine.sendMessage('chat-1', '换个话题继续');

    expect(engine.chats[0].messages.map(message => message.id)).not.toContain('error-1');
    expect(engine.chats[0].messages.at(-1).content).toBe('换个话题继续');
  });

  it('test_when_model_only_returns_reasoning_should_show_an_explicit_safe_error', () => {
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        name: 'Luna',
        participants: ['user-me', 'ai-1'],
        messages: [{ id: 'user-1', senderId: 'user-me', content: '详细分析', timestamp: '2026-08-13T00:00:00.000Z' }],
      },
    ]);

    engine.aiPipeline.callbacks.onError('chat-1', 'ai-1', {
      code: 'reasoning_only_response',
      userMessageId: 'user-1',
      language: 'zh',
    });

    expect(engine.chats[0].messages.at(-1)).toMatchObject({
      type: 'ai_error',
      errorCode: 'reasoning_only_response',
      content: expect.stringContaining('内部推理'),
    });
  });

  it('test_when_ai_streams_should_update_one_ephemeral_message_then_finalize_and_persist_it', () => {
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        name: 'Luna',
        participants: ['user-me', 'ai-1'],
        messages: [{ id: 'user-1', senderId: 'user-me', content: '请详细回答', timestamp: '2026-08-13T00:00:00.000Z' }],
      },
    ]);

    engine.aiPipeline.callbacks.onStream('chat-1', 'ai-1', '第一段');
    const streamId = engine.chats[0].messages.at(-1).id;
    engine.aiPipeline.callbacks.onStream('chat-1', 'ai-1', '第一段和第二段');

    expect(engine.chats[0].messages).toHaveLength(2);
    expect(engine.chats[0].messages.at(-1)).toMatchObject({
      id: streamId,
      type: 'ai_stream',
      status: 'streaming',
      content: '第一段和第二段',
    });

    engine.aiPipeline.callbacks.onMessage('chat-1', 'ai-1 最终回答', 'ai-1');

    expect(engine.chats[0].messages).toHaveLength(2);
    expect(engine.chats[0].messages.at(-1)).toMatchObject({
      id: streamId,
      status: 'sent',
      content: 'ai-1 最终回答',
    });
    expect(engine.chats[0].messages.at(-1)).not.toHaveProperty('type');
  });

});
