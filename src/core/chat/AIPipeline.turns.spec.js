import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMemoryConsent, rotateMemoryConsent, setMemoryConsent, setMemorySharingConsent } from "../memory/memoryConsent";

const mocks = vi.hoisted(() => ({
  callAI: vi.fn(),
  calculateTypingDelay: vi.fn(() => 0),
  getRandomDelay: vi.fn(() => 0),
  executeTool: vi.fn(),
  compressContext: vi.fn(),
  extractMemoriesAsync: vi.fn(),
  buildMemoryBlock: vi.fn(),
  buildGroupContextBlock: vi.fn(),
  tryProactiveImageGen: vi.fn(),
  analyzeContextForImageGen: vi.fn(() => ({ willTrigger: false })),
  buildSkillsSystemBlock: vi.fn(() => ''),
}));

vi.mock("../../features/chat/services/chatService", () => ({
  callAI: mocks.callAI,
  calculateTypingDelay: mocks.calculateTypingDelay,
  getRandomDelay: mocks.getRandomDelay,
  TRUNCATED_RESPONSE_MARKER: "[RESPONSE_TRUNCATED]",
}));

vi.mock("../../features/chat/services/toolService", () => ({
  executeTool: mocks.executeTool,
}));

vi.mock("../memory/ContextCompressor", () => ({
  compressContext: mocks.compressContext,
  extractMemoriesAsync: mocks.extractMemoriesAsync,
}));

vi.mock("../memory/MemoryInjector", () => ({
  buildMemoryBlock: mocks.buildMemoryBlock,
  buildGroupContextBlock: mocks.buildGroupContextBlock,
}));

vi.mock("../../services/proactiveImageService", () => ({
  tryProactiveImageGen: mocks.tryProactiveImageGen,
  analyzeContextForImageGen: mocks.analyzeContextForImageGen,
}));

vi.mock("../../services/minimaxSkillsManifest", () => ({
  buildSkillsSystemBlock: mocks.buildSkillsSystemBlock,
}));

import { AIPipeline, buildScholarSearchQuery, extractArithmeticExpression } from "./AIPipeline";
import { deliverFinalResponse, simulateTypingAndSend } from "./AIPipelineResponseSender";
import { executeAuthorizedToolCall, runPreflightToolCall } from "./AIPipelineToolExecution";

function createPipeline(options = {}) {
  const callbacks = {
    onTyping: vi.fn(),
    onEditing: vi.fn(),
    onMessage: vi.fn(),
    onStream: vi.fn(),
    onSchedule: vi.fn(),
    onLog: vi.fn(),
    onRecall: vi.fn(),
    onError: vi.fn(),
    onToolStart: vi.fn(() => 'tool-msg-1'),
    onToolEnd: vi.fn(),
  };
  const pipeline = new AIPipeline(callbacks, {
    enableRecallSimulation: false,
    random: () => 0.99,
    ...options,
  });
  pipeline._wait = vi.fn().mockResolvedValue(undefined);
  return { pipeline, callbacks };
}

const personas = [
  {
    id: "ai-1",
    name: "Luna",
    personality: "gentle",
    style: "casual",
    typingSpeed: "normal",
    agentType: "task-specialist",
    toolsEnabled: true,
    tools: [{ name: "execute_math" }],
    memory: { enabled: true, longTermEnabled: true },
  },
];

const baseChat = {
  id: "chat-1",
  polls: [{ id: "poll-1", question: "Pick one", options: [{ text: "A" }] }],
  messages: [
    {
      id: "m1",
      senderId: "user-me",
      content: "hello",
      timestamp: "2026-02-23T00:00:00.000Z",
    },
  ],
};

describe("AIPipeline", () => {
  beforeEach(async () => {
    localStorage.clear(); await setMemoryConsent("ai-1", true); await setMemoryConsent("ai-2", true);
    Object.values(mocks).forEach((mockFn) => mockFn.mockReset());
    mocks.calculateTypingDelay.mockReturnValue(0);
    mocks.getRandomDelay.mockReturnValue(0);
    mocks.compressContext.mockReturnValue({
      compressed: false,
      messages: baseChat.messages,
    });
    mocks.buildMemoryBlock.mockResolvedValue("");
    mocks.buildGroupContextBlock.mockReturnValue("");
  });

  it("test_when_trigger_ai_not_found_should_exit_early", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();

    // When
    await pipeline.processTurn(baseChat, personas, { id: "not-found" });

    // Then
    expect(callbacks.onTyping).not.toHaveBeenCalled();
    expect(mocks.callAI).not.toHaveBeenCalled();
  });

  it("keeps each concurrent turn's tool persona snapshot independent", async () => {
    const { pipeline } = createPipeline();
    let firstMemoryEntered;
    let releaseFirstMemory;
    const entered = new Promise(resolve => { firstMemoryEntered = resolve; });
    const blocked = new Promise(resolve => { releaseFirstMemory = resolve; });
    const first = [...personas, { id: "different-peer", name: "First peer" }];
    const second = [{ id: "ai-2", name: "Second persona" }];
    mocks.buildMemoryBlock.mockImplementation(async id => {
      if (id === "ai-1") { firstMemoryEntered(); await blocked; }
      return "";
    });
    mocks.callAI.mockImplementation(async (_messages, options) => options.agentId === "ai-1"
      ? '[TOOL_CALL: execute_math {"expression":"1+1"}]'
      : "Second reply");
    mocks.executeTool.mockResolvedValue("Result: 2");
    const pending = pipeline.processTurn(baseChat, first, first[0]);
    await entered;
    try {
      await pipeline.processTurn({ ...baseChat, id: "chat-2" }, second, second[0]);
    } finally {
      releaseFirstMemory();
      await pending;
    }
    expect(mocks.executeTool).toHaveBeenCalledTimes(1);
    expect(mocks.executeTool.mock.calls[0][2].personas).toBe(first);
    expect(mocks.executeTool.mock.calls[0][2].requesterId).toBe("ai-1");
  });

  it("test_when_call_ai_returns_null_should_stop_typing", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.callAI.mockResolvedValue(null);

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", true);
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", false);
    expect(callbacks.onMessage).not.toHaveBeenCalled();
  });

  it("test_when_provider_fails_should_report_a_retryable_turn_error", async () => {
    const { pipeline, callbacks } = createPipeline();
    mocks.callAI.mockImplementationOnce((_messages, options) => {
      options.onError?.({ code: "http_error", status: 504 });
      return Promise.resolve(null);
    });

    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    expect(callbacks.onError).toHaveBeenCalledWith(
      "chat-1",
      "ai-1",
      expect.objectContaining({
        code: "http_error",
        status: 504,
        userMessageId: "m1",
      }),
    );
  });

  it("test_when_normal_chat_has_agent_tools_should_use_exactly_one_llm_call_without_tool_schemas", async () => {
    const { pipeline } = createPipeline();
    mocks.callAI.mockResolvedValueOnce("好的，我们继续聊。");

    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
    expect(mocks.callAI.mock.calls[0][1]).toEqual(expect.objectContaining({
      maxTokens: 3000,
      temperature: 0.4,
      stream: true,
      tools: undefined,
      toolChoice: undefined,
      disableReasoning: true,
    }));
  });

  it("test_when_social_persona_replies_should_stream_without_adding_a_request", async () => {
    const { pipeline, callbacks } = createPipeline();
    const socialPersona = {
      ...personas[0],
      agentType: "social-companion",
      toolsEnabled: false,
      tools: [],
    };
    mocks.callAI.mockImplementationOnce((_messages, options) => {
      options.onStreamChunk?.("先说", "先说结论");
      return Promise.resolve("先说结论");
    });

    await pipeline.processTurn(baseChat, [socialPersona], { id: "ai-1" });

    expect(mocks.callAI).toHaveBeenCalledTimes(1);
    expect(mocks.callAI.mock.calls[0][1].stream).toBe(true);
    expect(callbacks.onStream).toHaveBeenCalledWith("chat-1", "ai-1", "先说结论");
    expect(callbacks.onMessage).toHaveBeenCalledWith("chat-1", "先说结论", "ai-1");
  });

  it("test_when_explicit_math_request_should_answer_locally_without_an_llm_call", async () => {
    const { pipeline, callbacks } = createPipeline();
    const chat = {
      ...baseChat,
      messages: [{ ...baseChat.messages[0], content: "帮我计算 3 * 27 - 15" }],
    };
    mocks.executeTool.mockResolvedValueOnce("[Math Result]\nExpression: 3 * 27 - 15\nResult: 66");

    await pipeline.processTurn(chat, personas, { id: "ai-1" });

    expect(mocks.executeTool).toHaveBeenCalledWith(
      "execute_math",
      { expression: "3 * 27 - 15" },
      { personas, requesterId: "ai-1", delegationDepth: 0 },
    );
    expect(mocks.callAI).not.toHaveBeenCalled();
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      "工具计算结果：`66`（3 × 27 - 15）。",
      "ai-1",
    );
  });

  it("test_when_direct_math_has_a_symbolic_form_should_preserve_it_without_an_llm_call", async () => {
    const { pipeline, callbacks } = createPipeline();
    const chat = {
      ...baseChat,
      messages: [{ ...baseChat.messages[0], content: "请计算 2 * 3" }],
    };
    mocks.executeTool.mockResolvedValueOnce(
      "[Math Result]\nExpression: 2 * 3\nResult: 6\nSimplified: 2 * 3",
    );

    await pipeline.processTurn(chat, personas, { id: "ai-1" });

    expect(mocks.callAI).not.toHaveBeenCalled();
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      "工具计算结果：`6`；精确形式：`2 * 3`（2 × 3）。",
      "ai-1",
    );
  });

  it("test_when_user_asks_natural_language_budget_should_compute_with_zero_llm_calls", async () => {
    const { pipeline } = createPipeline();
    const chat = {
      ...baseChat,
      messages: [{
        ...baseChat.messages[0],
        content: "我在算搬家纸箱预算，3箱每箱27元，再减15元优惠，最后多少钱？",
      }],
    };
    mocks.executeTool.mockResolvedValueOnce("[Math Result]\nResult: 66");

    await pipeline.processTurn(chat, personas, { id: "ai-1" });

    expect(mocks.executeTool).toHaveBeenCalledWith(
      "execute_math",
      { expression: "3 * 27 - 15" },
      { personas, requesterId: "ai-1", delegationDepth: 0 },
    );
    expect(mocks.callAI).not.toHaveBeenCalled();
  });

  it("test_when_math_wording_is_ambiguous_should_not_guess_an_expression", () => {
    expect(extractArithmeticExpression("帮我算一下这份复杂预算")).toBeNull();
    expect(extractArithmeticExpression("3 boxes at $27 each minus 15")).toBe("3 * 27 - 15");
    expect(extractArithmeticExpression(
      "我买了3箱苹果，每箱27个，送给邻居15个，还剩多少？",
    )).toBe("3 * 27 - 15");
  });

  it("test_when_user_asks_a_natural_language_inventory_problem_should_use_zero_llm_calls", async () => {
    const { pipeline } = createPipeline();
    const chat = {
      ...baseChat,
      messages: [{
        ...baseChat.messages[0],
        content: "我买了3箱苹果，每箱27个，送给邻居15个，还剩多少？请直接告诉我结果。",
      }],
    };
    mocks.executeTool.mockResolvedValueOnce("[Math Result]\nExpression: 3 * 27 - 15\nResult: 66");

    await pipeline.processTurn(chat, personas, { id: "ai-1" });

    expect(mocks.executeTool).toHaveBeenCalledWith(
      "execute_math",
      { expression: "3 * 27 - 15" },
      { personas, requesterId: "ai-1", delegationDepth: 0 },
    );
    expect(mocks.callAI).not.toHaveBeenCalled();
  });

  it("test_when_openrouter_free_router_is_compared_should_use_a_precise_official_search_query", () => {
    expect(buildScholarSearchQuery(
      "请用 OpenRouter 官方资料比较 free router 和固定 :free 模型",
    )).toBe(
      "OpenRouter Free Models Router openrouter/free versus :free model variant official documentation",
    );
    expect(buildScholarSearchQuery("查询今天的天气")).toBe("查询今天的天气");
  });

  it("test_when_history_contains_recalled_or_error_messages_should_exclude_them_from_context", async () => {
    const { pipeline } = createPipeline();
    const chat = {
      ...baseChat,
      messages: [
        baseChat.messages[0],
        { id: "draft", senderId: "ai-1", content: "discarded", recalled: true },
        { id: "error", senderId: "ai-1", content: "failed", type: "ai_error" },
        { id: "m2", senderId: "user-me", content: "continue" },
      ],
    };
    mocks.compressContext.mockImplementationOnce((messages) => ({ compressed: false, messages }));
    mocks.callAI.mockResolvedValueOnce("answer");

    await pipeline.processTurn(chat, personas, { id: "ai-1" });

    expect(mocks.compressContext).toHaveBeenCalledWith(
      [baseChat.messages[0], chat.messages[3]],
      personas,
    );
  });

  it("test_when_response_contains_silence_should_not_send_message", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.callAI.mockResolvedValue("[SILENCE]");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onMessage).not.toHaveBeenCalled();
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", false);
  });

  it("test_when_response_contains_multi_and_schedule_should_emit_multiple_messages_and_schedule", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.callAI.mockResolvedValue("[SCHEDULE:5][MULTI:first|second] tail");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onSchedule).toHaveBeenCalledWith("chat-1", personas[0], 5);
    expect(callbacks.onMessage).toHaveBeenNthCalledWith(
      1,
      "chat-1",
      "first",
      "ai-1",
    );
    expect(callbacks.onMessage).toHaveBeenNthCalledWith(
      2,
      "chat-1",
      "second",
      "ai-1",
    );
    expect(callbacks.onMessage).toHaveBeenNthCalledWith(
      3,
      "chat-1",
      "tail",
      "ai-1",
    );
  });

  it("test_when_response_is_empty_should_stop_typing_without_sending_message", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.callAI.mockResolvedValue("");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", false);
    expect(callbacks.onMessage).not.toHaveBeenCalled();
  });

  it("test_when_context_is_compressed_should_capture_latest_memory_locally_without_extra_llm_call", async () => {
    // Given
    const { pipeline } = createPipeline();
    const manyMessages = Array.from({ length: 20 }, (_, idx) => ({
      id: `m-${idx}`,
      senderId: idx % 2 === 0 ? "user-me" : "ai-1",
      content: `msg-${idx}`,
      timestamp: new Date(Date.now() + idx + 1000).toISOString(),
    }));
    mocks.compressContext.mockReturnValue({
      compressed: true,
      summary: "[summary]",
      recentMessages: manyMessages.slice(-8),
    });
    mocks.callAI.mockResolvedValue("done");

    // When
    await pipeline.processTurn(
      { ...baseChat, messages: manyMessages },
      personas,
      { id: "ai-1" },
      { memoryCaptureMessageId: manyMessages.at(-2).id },
    );

    // Then
    expect(mocks.extractMemoriesAsync).toHaveBeenCalledWith(
      [manyMessages.at(-2)],
      "ai-1",
      "Luna",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });

  it("test_when_context_is_long_should_toggle_editing_before_typing", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.callAI.mockResolvedValue("done");
    const longChat = {
      ...baseChat,
      messages: [
        {
          id: "long-1",
          senderId: "user-me",
          content: "x".repeat(700),
          timestamp: "2026-02-23T00:00:00.000Z",
        },
      ],
    };

    // When
    await pipeline.processTurn(longChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onEditing).toHaveBeenNthCalledWith(1, "chat-1", "ai-1", true);
    expect(callbacks.onEditing).toHaveBeenNthCalledWith(2, "chat-1", "ai-1", false);
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", true);
  });

  it("test_when_persona_delays_are_large_should_cap_artificial_waits_for_live_chat", async () => {
    const { pipeline } = createPipeline();
    mocks.getRandomDelay
      .mockReturnValueOnce(8_000)
      .mockReturnValueOnce(8_000);
    mocks.callAI.mockResolvedValueOnce("done");

    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    expect(pipeline._wait.mock.calls[0][0]).toBeLessThanOrEqual(250);
    expect(pipeline._wait.mock.calls[1][0]).toBeLessThanOrEqual(500);
  });

  it("test_when_rendered_reply_is_long_should_cap_post_response_typing_delay", async () => {
    const { pipeline, callbacks } = createPipeline();
    mocks.calculateTypingDelay.mockReturnValueOnce(3_000);

    await pipeline._simulateTypingAndSend("chat-1", personas[0], "a long answer");

    expect(pipeline._wait).toHaveBeenCalledWith(1_200);
    expect(callbacks.onMessage).toHaveBeenCalledWith("chat-1", "a long answer", "ai-1");
  });

  it("test_when_process_turn_dependencies_throw_should_catch_and_stop_typing", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.buildMemoryBlock.mockRejectedValue(new Error("memory db failed"));

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", false);
  });

  it("test_when_depth_exceeds_limit_should_stop_recursion", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();

    // When
    await pipeline._runReActLoop("chat-1", personas[0], "sys", [], 4, personas);

    // Then
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", false);
    expect(mocks.callAI).not.toHaveBeenCalled();
  });

  it("test_when_handle_final_response_receives_null_should_only_stop_typing", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();

    // When
    await pipeline._handleFinalResponse("chat-1", personas[0], null);

    // Then
    expect(callbacks.onTyping).toHaveBeenCalledWith("chat-1", "ai-1", false);
    expect(callbacks.onMessage).not.toHaveBeenCalled();
  });

  it("test_when_legacy_recall_option_is_enabled_should_still_keep_one_llm_request", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline({
      enableRecallSimulation: true,
      random: () => 0,
    });
    mocks.callAI.mockResolvedValueOnce("draft reply");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onRecall).not.toHaveBeenCalled();
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      "draft reply",
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });

});

it('R28 revocation while an async preflight tool is pending prevents the not-yet-sent memory prompt', async () => {
  localStorage.clear(); await setMemoryConsent("ai-1", true);
  mocks.callAI.mockReset().mockResolvedValue("Synthetic response");
  mocks.compressContext.mockReturnValue({ compressed: false, messages: baseChat.messages });
  mocks.buildMemoryBlock.mockResolvedValue("Previously admitted private memory");
  mocks.buildGroupContextBlock.mockReturnValue("");
  const { pipeline } = createPipeline();
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  pipeline._planExplicitTool = vi.fn(() => ({ name: "web_search", args: { query: "synthetic" } }));
  pipeline._runPreflightTool = vi.fn(() => { entered(); return new Promise(resolve => { release = resolve; }); });
  const pending = pipeline.processTurn(baseChat, personas, personas[0]);
  await ready;
  rotateMemoryConsent("ai-1");
  release(null);
  await pending;
  expect(mocks.callAI).not.toHaveBeenCalled();
});
it('R28 a shared memory tool records both current consent epochs before a later provider request', async () => {
  localStorage.clear(); await setMemoryConsent("ai-1", true);
  await setMemoryConsent("ai-peer", true); await setMemorySharingConsent("ai-peer", true);
  const { pipeline } = createPipeline();
  const target = { id: "ai-peer", name: "Peer" };
  const context = {};
  mocks.executeTool.mockResolvedValue("[Local memories shared by Peer with Luna]\n• Synthetic peer fact");
  const result = await pipeline._executeAuthorizedTool("chat-1", personas[0], "MEMORY_REQUEST", { target: "Peer", topic: "synthetic" }, { personas: [personas[0], target], turnContext: context });
  expect(result.ok).toBe(true);
  expect(context.memoryEpochs.get("ai-1")).toBe(getMemoryConsent("ai-1").epoch);
  expect(context.memoryEpochs.get("ai-peer")).toBe(getMemoryConsent("ai-peer").epoch);
  mocks.callAI.mockClear();
  rotateMemoryConsent("ai-peer");
  await pipeline._runReActLoop("chat-1", personas[0], "System", [{ role: "tool", content: result.output }], 1, personas, context);
  expect(mocks.callAI).not.toHaveBeenCalled();
});
it('R28 a memory-derived reply is not published after revocation during its final typing delay', async () => {
  localStorage.clear(); const consent = await setMemoryConsent("ai-1", true);
  const { pipeline, callbacks } = createPipeline();
  pipeline._sleep = vi.fn(async () => { rotateMemoryConsent("ai-1"); });
  await pipeline._handleFinalResponse("chat-1", personas[0], "Synthetic former memory reply", [], { memoryEpochs: new Map([["ai-1", consent.epoch]]) });
  expect(callbacks.onMessage).not.toHaveBeenCalled();
});

it('R40 a complete local quiz is published as one coherent result, not timed question/option/answer fragments',async()=>{
  const {pipeline,callbacks}=createPipeline();
  pipeline._sleep=vi.fn().mockResolvedValue(undefined);
  const response='[Quiz: Synthetic concept]\n\nWhat is the correct answer?\n\nA) One\nB) Two\n\nAnswer key for self-check; no score has been recorded.\n[ANSWER_KEY: 1]';
  await pipeline._handleFinalResponse('chat-1',personas[0],response,[],{
    preplannedTool:'generate_quiz',lastToolName:'generate_quiz',lastToolOutput:response,
  });
  expect(callbacks.onMessage).toHaveBeenCalledTimes(1);
  expect(callbacks.onMessage).toHaveBeenCalledWith('chat-1',response,'ai-1');
});

it('R40 an existing local learning receipt presents its literal topic label rather than treating label text as conversation control',async()=>{
  const {pipeline,callbacks}=createPipeline();
  pipeline._sleep=vi.fn().mockResolvedValue(undefined);
  const response='[Progress Tracked] Synthetic topic labels [SILENCE] [SCHEDULE:5] [MULTI: one | two] remain literal.';
  await pipeline._handleFinalResponse('chat-1',personas[0],response,[],{
    preplannedTool:'track_progress',lastToolName:'track_progress',lastToolOutput:response,
  });
  expect(callbacks.onMessage).toHaveBeenCalledTimes(1);
  expect(callbacks.onMessage).toHaveBeenCalledWith('chat-1',response,'ai-1');
  expect(callbacks.onSchedule).not.toHaveBeenCalled();
});
