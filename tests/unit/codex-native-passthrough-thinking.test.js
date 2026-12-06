import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock, forcedSSEToJsonMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  forcedSSEToJsonMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: executeMock,
  }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/handlers/chatCore/sseToJsonHandler.js", () => ({
  handleForcedSSEToJson: forcedSSEToJsonMock,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

async function runNativeCodexRequest(model, reasoning, stream = false) {
  const body = {
    model,
    input: "hello",
    stream,
    ...(reasoning ? { reasoning } : {}),
  };

  const result = await handleChatCore({
    body,
    modelInfo: { provider: "codex", model },
    credentials: { accessToken: "test-token", providerSpecificData: {} },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    connectionId: "test-connection",
    rtkEnabled: false,
    headroomEnabled: false,
    cavemanEnabled: false,
    ponytailEnabled: false,
    pxpipeEnabled: false,
    sourceFormatOverride: "openai-responses",
    clientRawRequest: {
      endpoint: "/v1/responses",
      body,
      headers: {
        accept: "application/json",
        "user-agent": "codex-cli/0.144.1",
      },
    },
  });

  return { body: executeMock.mock.calls.at(-1)[0].body, result };
}

describe("native Codex passthrough thinking suffixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue({
      response: new Response("", { status: 200 }),
      url: "https://chatgpt.com/backend-api/codex/responses",
      headers: {},
      transformedBody: null,
    });
    forcedSSEToJsonMock.mockResolvedValue({
      success: true,
      response: new Response("{}", { status: 200 }),
    });
  });

  it("forwards Ultra for Sol", async () => {
    const { body } = await runNativeCodexRequest("gpt-5.6-sol(ultra)");

    expect(body.model).toBe("gpt-5.6-sol");
    expect(body.reasoning).toEqual({ effort: "ultra" });
  });

  it("converts unsupported Luna Ultra to Max without dropping reasoning metadata", async () => {
    const { body } = await runNativeCodexRequest("gpt-5.6-luna(ultra)", {
      effort: "low",
      summary: "detailed",
    });

    expect(body.model).toBe("gpt-5.6-luna");
    expect(body.reasoning).toEqual({ effort: "max", summary: "detailed" });
  });

  it("forwards Ultra through a Terra review alias", async () => {
    const { body } = await runNativeCodexRequest("gpt-5.6-terra-review(ultra)", {
      effort: "low",
    });

    expect(body.model).toBe("gpt-5.6-terra");
    expect(body.reasoning).toEqual({ effort: "ultra" });
  });

  it("preserves upstream subscription headers when forced SSE becomes JSON", async () => {
    executeMock.mockResolvedValue({
      response: new Response("", { headers: {
        "x-codex-primary-used-percent": "12.5",
        "x-codex-secondary-reset-at": "1800000000",
        "set-cookie": "private",
      } }),
    });
    const { result } = await runNativeCodexRequest("gpt-5.6-sol");
    expect(result.response.headers.get("x-codex-primary-used-percent")).toBe("12.5");
    expect(result.response.headers.get("x-codex-secondary-reset-at")).toBe("1800000000");
    expect(result.response.headers.has("set-cookie")).toBe(false);
  });

  it("preserves subscription headers on streamed Responses replies", async () => {
    executeMock.mockResolvedValue({
      response: new Response("data: [DONE]\n\n", { headers: {
        "content-type": "text/event-stream",
        "x-codex-primary-used-percent": "72",
        "x-codex-primary-reset-at": "1800000000",
      } }),
    });
    const { result } = await runNativeCodexRequest("gpt-5.6-sol", null, true);
    expect(result.response.headers.get("x-codex-primary-used-percent")).toBe("72");
    expect(result.response.headers.get("x-codex-primary-reset-at")).toBe("1800000000");
    await result.response.text();
  });

  it("preserves exhausted quota and retry timing on errors", async () => {
    executeMock.mockResolvedValue({
      response: new Response(JSON.stringify({ error: { message: "Usage limit reached" } }), {
        status: 429,
        headers: {
          "content-type": "application/json", "x-codex-primary-used-percent": "100",
          "x-codex-primary-reset-at": "1800000000", "retry-after": "60",
        },
      }),
    });
    const { result } = await runNativeCodexRequest("gpt-5.6-sol");
    expect(result.response.status).toBe(429);
    expect(result.response.headers.get("x-codex-primary-used-percent")).toBe("100");
    expect(result.response.headers.get("retry-after")).toBe("60");
  });
});
