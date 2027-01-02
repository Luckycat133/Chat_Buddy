import {buildLocalPoll,pollDefinition} from './ChatPollManager';
import {notifyLocalChatArchiveChanged} from './localChatArchiveAuthority';
import { setMemoryConsent } from '../memory/memoryConsent';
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

  it('test_when_chat_changes_should_replace_array_reference_for_external_store_subscribers', () => {
    const engine = createEngineWithChats([
      { id: 'chat-1', name: 'Chat', participants: ['user-me', 'ai-2'], messages: [] },
    ]);
    const previousChats = engine.chats;
    const listener = vi.fn();
    engine.subscribe(listener);

    engine.sendMessage('chat-1', 'visible immediately');

    expect(engine.chats).not.toBe(previousChats);
    expect(listener).toHaveBeenCalled();
    expect(listener.mock.lastCall[0].chats).toBe(engine.chats);
  });

  it('test_when_group_chat_reaches_threshold_should_trigger_group_memory_extraction', async () => {
    // Given
    await setMemoryConsent('ai-1', true); await setMemoryConsent('ai-2', true);
    const oldMessages = Array.from({ length: 19 }, (_, idx) => ({
      id: `m-${idx}`,
      senderId: idx % 2 === 0 ? 'user-me' : 'ai-1',
      content: `message ${idx}`,
      timestamp: '2026-02-23T00:00:00.000Z',
      readBy: [],
    }));
    const engine = createEngineWithChats([
      {
        id: 'group-1',
        participants: ['user-me', 'ai-1', 'ai-2'],
        messages: oldMessages,
      },
    ]);

    engine.replacePersonaCatalog(personas.map(persona => persona.id === 'ai-1' ? { ...persona, memory: { enabled: true, longTermEnabled: true } } : persona));
    // When
    engine.sendMessage('group-1', 'message 20');
    await Promise.resolve();

    // Then
    expect(mocks.extractGroupMemoriesAsync).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ content: 'message 20' })]),
      'group-1',
      [
        { id: 'ai-1', name: 'Luna' },
        { id: 'ai-2', name: 'Max' },
      ],
      { signal: expect.any(AbortSignal) }
    );
  });

  it('test_when_vote_poll_expired_should_return_error', () => {
    // Given
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [],
        polls: [
          {
            id: 'poll-1',
            question: 'Question?',
            expiresAt: '2020-01-01T00:00:00.000Z',
            options: [{ id: 'opt-1', text: 'A', votes: [] }],
          },
        ],
      },
    ]);

    // When
    const result = engine.votePoll('chat-1', 'poll-1', 'opt-1', 'switch');

    // Then
    expect(result.success).toBe(false);
    expect(result.error).toBe('Poll has expired');
  });

  it('test_when_vote_poll_switch_should_toggle_and_clear_other_options', () => {
    // Given
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [],
        polls: [
          {
            id: 'poll-1',
            options: [
              { id: 'opt-1', text: 'A', votes: [] },
              { id: 'opt-2', text: 'B', votes: ['user-me'] },
            ],
          },
        ],
      },
    ]);

    // When
    const result = engine.votePoll('chat-1', 'poll-1', 'opt-1', 'switch');

    // Then
    expect(result.success).toBe(true);
    const poll = engine.chats[0].polls[0];
    expect(poll.options[0].votes).toContain('user-me');
    expect(poll.options[1].votes).not.toContain('user-me');
  });

  it('test_when_mark_messages_as_read_should_only_mark_other_senders', () => {
    // Given
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [
          { id: 'u1', senderId: 'user-me', content: 'mine', readBy: [] },
          { id: 'a1', senderId: 'ai-1', content: 'ai', readBy: [] },
        ],
      },
    ]);

    // When
    engine.markMessagesAsRead('chat-1', 'user-me');

    // Then
    const userMsg = engine.chats[0].messages.find((m) => m.id === 'u1');
    const aiMsg = engine.chats[0].messages.find((m) => m.id === 'a1');
    expect(userMsg.readBy).toEqual([]);
    expect(aiMsg.readBy).toEqual(['user-me']);
  });

  it('test_when_schedule_minutes_invalid_should_clamp_and_schedule_once', () => {
    // Given
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [{ id: 'm1', senderId: 'user-me', content: 'old', timestamp: '2020-01-01T00:00:00.000Z' }],
      },
    ]);

    // When
    engine._handleAISchedule('chat-1', personas[0], 0);
    engine._handleAISchedule('chat-1', personas[0], 99_999);
    vi.advanceTimersByTime(60_000);

    // Then
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 86_400_000);
    expect(mocks.processTurn).not.toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
    setTimeoutSpy.mockRestore();
  });

  it('test_when_clear_chat_messages_with_pending_schedule_should_cancel_timeouts', () => {
    // Given
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [{ id: 'm1', senderId: 'user-me', content: 'old', timestamp: '2020-01-01T00:00:00.000Z' }],
      },
    ]);
    engine._handleAISchedule('chat-1', personas[0], 1);

    // When
    engine.clearChatMessages('chat-1');

    // Then
    expect(engine._scheduledMessages.size).toBe(0);
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  it('test_when_scheduled_callback_runs_after_chat_cleared_should_not_throw', () => {
    // Given
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [{ id: 'm1', senderId: 'user-me', content: 'old', timestamp: '2020-01-01T00:00:00.000Z' }],
      },
    ]);
    engine._handleAISchedule('chat-1', personas[0], 1);
    engine.clearChatMessages('chat-1');

    // When / Then
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
    expect(mocks.processTurn).not.toHaveBeenCalled();
  });

  it('test_when_trigger_ai_response_in_group_should_respect_direct_mention_or_random_gate', () => {
    // Given
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const engine = createEngineWithChats([
      {
        id: 'group-1',
        participants: ['user-me', 'ai-1', 'ai-2'],
        messages: [{ id: 'm1', senderId: 'user-me', content: '@Luna reply please', timestamp: '2026-02-23T00:00:00.000Z' }],
        lastMessage: { id: 'm1', senderId: 'user-me', content: '@Luna reply please', timestamp: '2026-02-23T00:00:00.000Z' },
      },
    ]);

    // When
    engine._triggerAIResponse(engine.chats[0]);

    // Then
    expect(mocks.processTurn).toHaveBeenCalledTimes(1);
    expect(mocks.processTurn).toHaveBeenCalledWith(
      engine.chats[0],
      personas,
      expect.objectContaining({ id: 'ai-1' }),
      expect.objectContaining({ recentGroupMessages: expect.any(Array) })
    );
    randomSpy.mockRestore();
  });

  it('test_when_send_message_receives_null_or_undefined_should_not_mutate_chat', () => {
    // Given
    const engine = createEngineWithChats([
      { id: 'chat-1', participants: ['user-me', 'ai-1'], messages: [] },
    ]);
    mocks.cleanMessageContent.mockReturnValue('');
    mocks.storage.set.mockClear();

    // When
    engine.sendMessage('chat-1', null);
    engine.sendMessage('chat-1', undefined);

    // Then
    expect(engine.chats[0].messages).toHaveLength(0);
    expect(mocks.storage.set).not.toHaveBeenCalled();
  });

  it('test_when_vote_poll_uses_add_and_remove_actions_should_update_votes_consistently', () => {
    // Given
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [],
        polls: [
          {
            id: 'poll-1',
            options: [
              { id: 'opt-1', text: 'A', votes: [] },
              { id: 'opt-2', text: 'B', votes: [] },
            ],
          },
        ],
      },
    ]);

    // When
    engine.votePoll('chat-1', 'poll-1', 'opt-1', 'add');
    engine.votePoll('chat-1', 'poll-1', 'opt-1', 'remove');

    // Then
    const votes = engine.chats[0].polls[0].options.find((o) => o.id === 'opt-1').votes;
    expect(votes).toEqual([]);
  });

  it('test_when_get_message_read_status_receives_missing_chat_or_message_should_return_unread_defaults', () => {
    // Given
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [{ id: 'm1', senderId: 'ai-1', content: 'hi', readBy: [] }],
      },
    ]);

    // When
    const missingChat = engine.getMessageReadStatus('m1', 'chat-missing');
    const missingMessage = engine.getMessageReadStatus('missing', 'chat-1');

    // Then
    expect(missingChat).toEqual({ readBy: [], isRead: false });
    expect(missingMessage).toEqual({ readBy: [], isRead: false });
  });

  it('test_when_check_reengagement_returns_message_should_send_greeting_message', () => {
    // Given
    const engine = createEngineWithChats([
      {
        id: 'chat-1',
        participants: ['user-me', 'ai-1'],
        messages: [],
      },
    ]);
    mocks.checkReEngagement.mockReturnValue({
      chatId: 'chat-1',
      message: 'welcome back',
      personaId: 'ai-1',
    });

    // When
    engine._checkReEngagement();

    // Then
    expect(engine.chats[0].messages).toHaveLength(1);
    expect(engine.chats[0].messages[0].content).toBe('welcome back');
    expect(engine.chats[0].messages[0].senderId).toBe('ai-1');
  });

  it('test_when_normalize_receives_null_or_incomplete_entities_should_return_safe_defaults', () => {
    // When
    const invalidChat = normalizeChat(null);
    const invalidMessage = normalizeMessage({ id: 'm1', senderId: null, content: 'x' });
    const minimalMessage = normalizeMessage({ id: 'm2', senderId: 'ai-1', content: 'ok' });

    // Then
    expect(invalidChat).toBeNull();
    expect(invalidMessage).toBeNull();
    expect(minimalMessage.status).toBe('sent');
    expect(minimalMessage.readBy).toEqual([]);
  });

  it('test_when_bookmark_target_is_missing_should_return_not_found_error_without_side_effects', () => {
    // Given
    const engine = createEngineWithChats([
      { id: 'chat-1', participants: ['user-me', 'ai-1'], messages: [] },
    ]);

    // When
    const missingChat = engine.bookmarkMessage('missing', 'm1');
    const missingMessage = engine.bookmarkMessage('chat-1', 'missing');

    // Then
    expect(missingChat).toEqual({ success: false, error: 'Chat not found' });
    expect(missingMessage).toEqual({ success: false, error: 'Message not found' });
    expect(mocks.addBookmark).not.toHaveBeenCalled();
  });

  it('test_when_pin_and_unread_flags_change_should_update_chat_metadata', () => {
    // Given
    const engine = createEngineWithChats([
      { id: 'chat-1', participants: ['user-me', 'ai-1'], messages: [], isPinned: false, isUnread: false },
    ]);

    // When
    engine.pinChat('chat-1', true);
    engine.markChatUnread('chat-1', true);

    // Then
    expect(engine.chats[0]).toMatchObject({ isPinned: true, isUnread: true });
  });

  it('test_when_helper_guards_and_fallbacks_run_should_return_safe_values', () => {
    // When / Then
    expect(isTaskParticipant('user-me')).toBe(false);
    expect(isTaskParticipant('agent-custom')).toBe(true);
    expect(getDirectPeerId(null)).toBeNull();
    expect(getDirectPeerId({ participants: ['ai-1', 'ai-2'] })).toBeNull();
    expect(getDirectPeerId({ participants: ['user-me', 'ai-2'] })).toBe('ai-2');
    expect(getChatActivityTimestamp({ createdAt: '2024-01-01T00:00:00.000Z' })).toBe('2024-01-01T00:00:00.000Z');
    expect(getChatActivityTimestamp({})).toBe(new Date(0).toISOString());
  });

  const makePoll=(id='poll-new')=>buildLocalPoll({id,chatId:'chat-1',question:'Synthetic question?',options:['First','Second'],isMultiChoice:false,isAnonymous:false,expiresIn:''});
  const makeGroup=(over={})=>({id:'chat-1',name:'Group',participants:['user-me','ai-1','ai-2'],admins:['user-me'],messages:[],polls:[],...over});
  it('direct busy poll refuses metadata and marker together, then one explicit retry queues exactly one pair',()=>{
    const engine=createEngineWithChats([makeGroup({participants:['user-me','ai-1']})]),receipt=engine.captureLocalChatReceipt('chat-1'),poll=makePoll();
    const before=engine.chats;engine.typingIndicators['chat-1']=['ai-1'];
    const saves=vi.spyOn(engine,'save');
    expect(engine.applyLocalChatCommand(receipt,{kind:'poll',poll})).toMatchObject({success:false,error:'ai_busy'});
    expect(engine.chats).toBe(before);expect(saves).not.toHaveBeenCalled();expect(mocks.processTurn).not.toHaveBeenCalled();
    delete engine.typingIndicators['chat-1'];const result=engine.applyLocalChatCommand(receipt,{kind:'poll',poll});
    expect(result).toMatchObject({success:true,queued:true,pollId:poll.id,messageId:expect.any(String)});
    const stored=engine.chats[0];expect(stored.polls).toEqual([poll]);expect(stored.messages.map(m=>m.content)).toEqual(['[POLL:poll-new]']);expect(saves).toHaveBeenCalledOnce();
    expect(engine.applyLocalChatCommand(receipt,{kind:'poll',poll})).toMatchObject({success:true,unchanged:true});expect(saves).toHaveBeenCalledOnce();expect(engine.chats[0]).toBe(stored);
  });
  it('group poll publishes only co-located metadata and marker snapshots and preserves unrelated poll records',()=>{
    const old={id:'old',question:'Retained',options:[{id:'o',text:'One',votes:[]}],unknown:{keep:true}};
    const engine=createEngineWithChats([makeGroup({polls:[old]})]),receipt=engine.captureLocalChatReceipt('chat-1'),poll=makePoll(),snapshots=[];
    engine.subscribe(state=>snapshots.push(state.chats[0]));
    const result=engine.applyLocalChatCommand(receipt,{kind:'poll',poll});
    expect(result.success).toBe(true);expect(engine.chats[0].polls).toEqual([poll,old]);expect(snapshots.length).toBeGreaterThan(0);
    expect(snapshots.every(row=>row.polls.some(p=>p.id===poll.id)===row.messages.some(m=>m.content==='[POLL:poll-new]'))).toBe(true);
  });
  it('a post-queue observer failure is not a retryable group marker failure',()=>{
    const engine=createEngineWithChats([makeGroup()]),receipt=engine.captureLocalChatReceipt('chat-1'),poll=makePoll();
    engine.registerOnUserMessage(()=>{throw new Error('synthetic observer');});
    expect(engine.applyLocalChatCommand(receipt,{kind:'poll',poll})).toMatchObject({success:true,queued:true});
    expect(engine.chats[0].polls).toHaveLength(1);expect(engine.chats[0].messages).toHaveLength(1);
    expect(engine.applyLocalChatCommand(receipt,{kind:'poll',poll})).toMatchObject({success:true,unchanged:true});
    expect(engine.chats[0].messages).toHaveLength(1);
  });
  it('merges independent detail fields and rejects an old explicit name or same-field draft',()=>{
    const engine=createEngineWithChats([makeGroup({permissions:{allowReactions:true,allowImages:false,unknown:'retain'}})]),receipt=engine.captureLocalChatReceipt('chat-1');
    engine.updateChat('chat-1',{permissions:{allowReactions:true,allowImages:true,unknown:'retain'},name:'Newer'});
    expect(engine.applyLocalChatCommand(receipt,{kind:'permission',key:'allowReactions',expected:true,value:false})).toMatchObject({success:true});
    expect(engine.chats[0].permissions).toEqual({allowReactions:false,allowImages:true,unknown:'retain'});
    const old=engine.chats;expect(engine.applyLocalChatCommand(receipt,{kind:'rename',expected:'Group',value:'Stale draft'})).toMatchObject({success:false,error:'chat_details_conflict'});expect(engine.chats).toBe(old);
    expect(engine.applyLocalChatCommand(receipt,{kind:'permission',key:'allowReactions',expected:true,value:true})).toMatchObject({success:false});
  });
  it('announcement conflict preserves newer content; accepted publication shares a single message receipt',()=>{
    const a={content:'Old',updatedAt:'2026-01-01T00:00:00Z',updatedBy:'user-me',unknown:{keep:1}};
    const engine=createEngineWithChats([makeGroup({announcement:a})]),receipt=engine.captureLocalChatReceipt('chat-1');
    const replacement={...a,content:'Newer'};engine.updateChat('chat-1',{announcement:replacement});
    expect(engine.applyLocalChatCommand(receipt,{kind:'announcement',content:'Stale',expected:a,prefix:'Announcement:'})).toMatchObject({success:false});
    expect(engine.chats[0].announcement).toEqual(replacement);expect(engine.chats[0].messages).toEqual([]);
    expect(engine.applyLocalChatCommand(receipt,{kind:'announcement',content:'Accepted',expected:replacement,prefix:'Announcement:'})).toMatchObject({success:true,queued:true});
    expect(engine.chats[0].announcement).toMatchObject({content:'Accepted',unknown:{keep:1}});expect(engine.chats[0].messages.map(m=>m.content)).toEqual(['Announcement: Accepted']);
  });
  it('member admission revalidates the selected catalog, adds only absent members and retires old reply authority',()=>{
    const engine=createEngineWithChats([makeGroup()]),receipt=engine.captureLocalChatReceipt('chat-1');
    engine.addPersona({id:'ai-3',name:'Third',agentType:'companion'});const old=engine.chats;
    expect(engine.applyLocalChatCommand(receipt,{kind:'members',ids:['ai-3','missing'],language:'en'})).toMatchObject({success:false});expect(engine.chats).toBe(old);
    const turn=engine._turnRegistry.beginTurn('chat-1','ai-1');
    expect(engine.applyLocalChatCommand(receipt,{kind:'members',ids:['ai-2','ai-3','ai-3'],language:'en'})).toMatchObject({success:true,added:['ai-3']});
    expect(turn.signal.aborted).toBe(true);expect(engine.chats[0].participants).toEqual(['user-me','ai-1','ai-2','ai-3']);
    expect(engine.chats[0].messages.map(m=>m.content)).toEqual(['[System] Third joined the group']);
    expect(engine.applyLocalChatCommand(receipt,{kind:'members',ids:['ai-3'],language:'en'})).toMatchObject({success:true,unchanged:true});expect(engine.chats[0].messages).toHaveLength(1);
  });
  it('explicit non-owner group admin records do not inherit local administration, while legacy missing admins stays compatible',()=>{
    const engine=createEngineWithChats([makeGroup({admins:['ai-1']})]),receipt=engine.captureLocalChatReceipt('chat-1');
    expect(engine.applyLocalChatCommand(receipt,{kind:'announcement',content:'Not admitted',expected:null,prefix:'Announcement:'})).toMatchObject({success:false});
    engine.updateChat('chat-1',{admins:undefined});
    expect(engine.applyLocalChatCommand(receipt,{kind:'announcement',content:'Legacy owner',expected:null,prefix:'Announcement:'})).toMatchObject({success:true});
  });
  it('an open receipt loses authority on history clear, record replacement and observed archive restore',()=>{
    const engine=createEngineWithChats([makeGroup()]),receipt=engine.captureLocalChatReceipt('chat-1');
    expect(engine.applyLocalChatCommand(receipt,{kind:'clear'})).toMatchObject({success:true});
    expect(engine.applyLocalChatCommand(receipt,{kind:'poll',poll:makePoll()})).toMatchObject({success:false});
    const next=engine.captureLocalChatReceipt('chat-1');engine.chats=[structuredClone(engine.chats[0])];
    expect(engine.applyLocalChatCommand(next,{kind:'poll',poll:makePoll()})).toMatchObject({success:false});
    const after=engine.captureLocalChatReceipt('chat-1'),before=engine.chats;notifyLocalChatArchiveChanged();
    expect(engine.applyLocalChatCommand(after,{kind:'poll',poll:makePoll()})).toMatchObject({success:false});expect(engine.chats).toBe(before);
    expect(engine.captureLocalChatReceipt('chat-1')).toBeNull();expect(engine.getState().localChatActionsAvailable).toBe(false);
  });
  it('a rendered old poll cannot vote against a replacement with reused identifiers',()=>{
    const p=makePoll(),engine=createEngineWithChats([makeGroup({polls:[p],messages:[{id:'source',senderId:'user-me',content:'[POLL:poll-new]'}]})]),receipt=engine.captureLocalChatReceipt('chat-1');
    const newer={...p,question:'Replacement text'};engine.updateChat('chat-1',{polls:[newer]});
    const old=engine.chats;expect(engine.applyLocalChatCommand(receipt,{kind:'vote',pollId:p.id,optionId:'opt-0',action:'switch',definition:pollDefinition(p),sourceMessageId:'source'})).toMatchObject({success:false});
    expect(engine.chats).toBe(old);expect(engine.applyLocalChatCommand(receipt,{kind:'vote',pollId:p.id,optionId:'opt-0',action:'switch',definition:pollDefinition(newer),sourceMessageId:'source'})).toMatchObject({success:true});
    expect(engine.chats[0].polls[0].options[0].votes).toEqual(['user-me']);
  });

  it('an old ballot control cannot vote after its exact source marker is deleted',()=>{
    const p=makePoll(),engine=createEngineWithChats([makeGroup({polls:[p],messages:[{id:'source',senderId:'user-me',content:'[POLL:poll-new]'}]})]),receipt=engine.captureLocalChatReceipt('chat-1');
    engine.deleteMessage('chat-1','source');const before=engine.chats;
    expect(engine.applyLocalChatCommand(receipt,{kind:'vote',pollId:p.id,optionId:'opt-0',action:'switch',definition:pollDefinition(p),sourceMessageId:'source'})).toMatchObject({success:false});
    expect(engine.chats).toBe(before);expect(engine.chats[0].polls[0].options[0].votes).toEqual([]);
  });

});
