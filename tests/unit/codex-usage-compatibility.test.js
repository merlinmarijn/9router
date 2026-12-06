import { beforeEach, describe, expect, it, vi } from "vitest";
import { upstreamResponseHeaders } from "../../open-sse/utils/upstreamHeaders.js";

const { proxyAwareFetch } = vi.hoisted(() => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch }));
const { getCodexUsage } = await import("../../open-sse/services/usage/codex.js");
const { getUsageForProvider } = await import("../../open-sse/services/usage.js");

describe("Codex subscription usage compatibility", () => {
  beforeEach(() => vi.clearAllMocks());

  it("preserves quota headers and named limit families without leaking metadata", () => {
    const quota = {
      "x-codex-primary-used-percent": "12.5",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": "1800000000",
      "x-codex-secondary-used-percent": "82",
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-secondary-reset-at": "1800500000",
      "x-codex-bengalfox-primary-used-percent": "33",
      "x-codex-bengalfox-limit-name": "spark",
      "x-codex-credits-has-credits": "true",
      "x-codex-credits-unlimited": "false",
      "x-codex-credits-balance": "20.5",
      "x-codex-rate-limit-reached-type": "primary",
      "retry-after": "60",
      "x-should-retry": "true",
      "anthropic-ratelimit-unified-5h-utilization": "0.2",
    };
    expect(upstreamResponseHeaders(new Headers({
      ...quota, "set-cookie": "private", authorization: "private",
      "x-codex-turn-state": "private", "chatgpt-account-id": "private",
    }))).toEqual(quota);
    expect(upstreamResponseHeaders(new Headers())).toEqual({});
    expect(upstreamResponseHeaders(null)).toEqual({});
  });

  it("fetches quota for selected workspace, retaining normal/review/Spark windows", async () => {
    const primary = { used_percent: 12.5, reset_at: 1800000000 };
    const secondary = { percent_used: "82", resets_at: "1800500000" };
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({
      plan_type: "team",
      rate_limit: { primary_window: primary, secondary_window: secondary },
      code_review_rate_limit: { primary_window: primary },
      spark_rate_limit: { secondary_window: secondary },
    })));
    const result = await getUsageForProvider({
      provider: "codex", accessToken: "fixture-token",
      providerSpecificData: { workspaceId: "workspace-1", accountId: "account-2" },
    }, { strictProxy: false });
    expect(proxyAwareFetch).toHaveBeenCalledWith(
      expect.stringContaining("/wham/usage"),
      expect.objectContaining({ headers: expect.objectContaining({
        Authorization: "Bearer fixture-token", "ChatGPT-Account-ID": "workspace-1",
      }) }), { strictProxy: false },
    );
    expect(result.quotas.session).toEqual({
      used: 12.5, total: 100, remaining: 87.5,
      resetAt: "2027-01-15T08:00:00.000Z", unlimited: false,
    });
    expect(result.quotas.weekly.used).toBe(82);
    expect(result.quotas.review_session).toEqual(result.quotas.session);
    expect(result.quotas.spark_weekly).toEqual(result.quotas.weekly);
  });

  it.each([undefined, null, "", "bad", false, -1, 101])("omits unknown/invalid usage %s", async (used_percent) => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({
      rate_limit: { primary_window: { used_percent }, secondary_window: { used_percent: 0 } },
    })));
    const result = await getCodexUsage("fixture-token");
    expect(result.quotas).not.toHaveProperty("session");
    expect(result.quotas.weekly.used).toBe(0);
    expect(proxyAwareFetch.mock.calls[0][1].headers).not.toHaveProperty("ChatGPT-Account-ID");
  });

  it("keeps failed upstream reads unavailable", async () => {
    proxyAwareFetch.mockResolvedValue(new Response("", { status: 401 }));
    expect(await getCodexUsage("fixture-token")).toEqual({ message: expect.stringContaining("401") });
  });
});
