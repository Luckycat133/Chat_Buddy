import { beforeEach, describe, expect, it, vi } from "vitest";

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
  beforeEach(() => {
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

  it("test_when_text_tool_marker_appears_should_execute_once_and_return_result_without_second_llm", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.executeTool.mockResolvedValue("tool output");
    mocks.callAI.mockResolvedValueOnce('[TOOL_CALL: execute_math {"expression":"1+1"}]');

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(mocks.executeTool).toHaveBeenCalledWith(
      "execute_math",
      { expression: "1+1" },
      { personas, requesterId: "ai-1", delegationDepth: 0 },
    );
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      "tool output",
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });

  it("test_when_model_requests_another_model_backed_tool_should_block_the_hidden_request", async () => {
    const { pipeline, callbacks } = createPipeline();
    const muse = {
      ...personas[0],
      tools: [{ name: "check_grammar" }],
    };
    mocks.callAI.mockResolvedValueOnce('[TOOL_CALL: check_grammar {"text":"hello"}]');

    await pipeline.processTurn(baseChat, [muse], { id: "ai-1" });

    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.stringContaining("additional hidden model workflow"),
      "ai-1",
    );
  });

  it("test_when_tools_are_disabled_should_reject_text_tool_call_without_execution", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    const disabledPersonas = [{ ...personas[0], toolsEnabled: false }];
    mocks.callAI.mockResolvedValueOnce('[TOOL_CALL: execute_math {"expression":"1+1"}]');

    // When
    await pipeline.processTurn(baseChat, disabledPersonas, { id: "ai-1" });

    // Then
    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(callbacks.onToolStart).not.toHaveBeenCalled();
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.stringContaining("工具执行失败"),
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });

  it("test_when_tool_is_not_declared_should_reject_native_tool_call_without_execution", async () => {
    // Given
    const { pipeline } = createPipeline();
    const nativePayload = JSON.stringify({
      function: { name: "run_code", arguments: JSON.stringify({ code: "fetch('/')" }) },
    });
    mocks.callAI
      .mockResolvedValueOnce(`[TOOL_CALL_NATIVE:${nativePayload}]`)
      .mockResolvedValueOnce("native tool was denied");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(mocks.executeTool).not.toHaveBeenCalled();
  });

  it("test_when_native_tool_response_contains_multiple_calls_should_execute_then_synthesize_once", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    const nativePayload = JSON.stringify([
      {
        function: {
          name: "execute_math",
          arguments: JSON.stringify({ expression: "1+1" }),
        },
      },
      {
        function: {
          name: "execute_math",
          arguments: JSON.stringify({ expression: "2+2" }),
        },
      },
    ]);
    mocks.executeTool
      .mockResolvedValueOnce("2")
      .mockResolvedValueOnce("4");
    mocks.callAI
      .mockResolvedValueOnce(`[TOOL_CALL_NATIVE:${nativePayload}]`)
      .mockResolvedValueOnce("The verified results are 2 and 4.");

    // When
    await pipeline.processTurn({
      ...baseChat,
      messages: [{ ...baseChat.messages[0], content: "帮我计算这两个表达式的结果" }],
    }, personas, { id: "ai-1" });

    // Then
    expect(mocks.executeTool).toHaveBeenNthCalledWith(
      1,
      "execute_math",
      { expression: "1+1" },
      { personas, requesterId: "ai-1", delegationDepth: 0 },
    );
    expect(mocks.executeTool).toHaveBeenNthCalledWith(
      2,
      "execute_math",
      { expression: "2+2" },
      { personas, requesterId: "ai-1", delegationDepth: 0 },
    );
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      "The verified results are 2 and 4.",
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(2);
    expect(mocks.callAI.mock.calls[0][1].tools).toHaveLength(1);
    expect(mocks.callAI.mock.calls[1][1].tools).toBeUndefined();
    expect(mocks.callAI.mock.calls[1][0].at(-1).content)
      .toContain("distinguish area, circumference, and volume");
    expect(mocks.callAI.mock.calls[1][0].at(-1).content)
      .toContain("Quote the full value after `Result:`");
    expect(callbacks.onToolStart).toHaveBeenNthCalledWith(
      1,
      "chat-1",
      "ai-1",
      "execute_math",
      { expression: "1+1" },
    );
    expect(callbacks.onToolEnd).toHaveBeenNthCalledWith(
      1,
      "chat-1",
      "tool-msg-1",
      "2",
      null,
    );
  });

  it("test_when_native_tool_execution_throws_should_report_error_and_continue", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    const nativePayload = JSON.stringify({
      function: {
        name: "execute_math",
        arguments: JSON.stringify({ expression: "bad()" }),
      },
    });
    mocks.executeTool.mockRejectedValueOnce(new Error("tool failed"));
    mocks.callAI.mockResolvedValueOnce(`[TOOL_CALL_NATIVE:${nativePayload}]`);

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onToolEnd).toHaveBeenCalledWith(
      "chat-1",
      "tool-msg-1",
      null,
      "tool failed",
    );
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.stringContaining("工具执行失败：tool failed"),
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });

  it("test_when_tool_call_json_is_invalid_should_report_locally_without_retrying_llm", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.callAI.mockResolvedValueOnce("[TOOL_CALL: execute_math {oops}]");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.stringContaining("工具执行失败"),
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });

  it("test_when_memory_request_marker_appears_should_return_local_result_without_second_llm", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.executeTool.mockResolvedValue("memory result");
    mocks.callAI.mockResolvedValueOnce("[MEMORY_REQUEST: target=Luna, topic=food]");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(mocks.executeTool).toHaveBeenCalledWith(
      "MEMORY_REQUEST",
      { target: "Luna", topic: "food" },
      { personas, requesterId: "ai-1" },
    );
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      "memory result",
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });

  it("test_when_memory_request_tool_throws_should_report_locally_without_second_llm", async () => {
    // Given
    const { pipeline, callbacks } = createPipeline();
    mocks.executeTool.mockRejectedValue(new Error("memory unavailable"));
    mocks.callAI.mockResolvedValueOnce("[MEMORY_REQUEST: target=Luna, topic=history]");

    // When
    await pipeline.processTurn(baseChat, personas, { id: "ai-1" });

    // Then
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.stringContaining("记忆请求失败：memory unavailable"),
      "ai-1",
    );
    expect(mocks.callAI).toHaveBeenCalledTimes(1);
  });
});
