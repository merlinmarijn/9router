import { beforeEach, describe, expect, it, vi } from "vitest";
import { toT3CodexUsage, toT3ClaudeUsage } from "@/lib/t3Usage.js";

const mocks = vi.hoisted(() => ({
  getApiKeyByKey: vi.fn(), getProviderConnectionById: vi.fn(), getConnectionUsage: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: mocks.getProviderConnectionById }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: mocks.getApiKeyByKey }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({ GET: mocks.getConnectionUsage }));
const { GET } = await import("@/app/api/v1/usage/t3/[connectionId]/route.js");

const quota = { used: 35.25, total: 100, resetAt: "2027-01-01T00:00:00Z" };
const usage = { quotas: { session: quota, weekly: { ...quota, used: 0 } } };
function read(headers = { authorization: "Bearer fixture-key" }, query = "") {
  return GET(new Request(`http://localhost/v1/usage/t3/conn-1${query}`, { headers }), {
    params: Promise.resolve({ connectionId: "conn-1" }),
  });
}

describe("T3 subscription quota adapter", () => {
  it("maps Claude session, weekly and model-specific windows without mixing accounts", () => {
    expect(toT3ClaudeUsage("claude-1", { quotas: {
      "session (5h)": quota,
      "weekly (7d)": { ...quota, used: 100 },
      "weekly sonnet (7d)": { ...quota, used: 0 },
      "weekly fable (7d)": { ...quota, resetAt: null },
      "extra usage": quota,
    } })).toEqual({ version: 1, accounts: [{
      id: "9router:claude:claude-1", label: "9Router Claude", providerInstanceId: "claudeAgent", windows: [
        { id: "session", kind: "session", label: "Claude session", usedPercent: 35.25, resetsAt: "2027-01-01T00:00:00.000Z" },
        { id: "weekly", kind: "weekly", label: "Claude weekly", usedPercent: 100, resetsAt: "2027-01-01T00:00:00.000Z" },
        { id: "weekly:sonnet", kind: "weekly", label: "Claude weekly sonnet", usedPercent: 0, resetsAt: "2027-01-01T00:00:00.000Z" },
        { id: "weekly:fable", kind: "weekly", label: "Claude weekly fable", usedPercent: 35.25 },
      ],
    }] });
  });

  it("omits unknown or malformed Claude quota and stale error payloads", () => {
    const result = toT3ClaudeUsage("claude-1", { quotas: {
      "session (5h)": { ...quota, used: -1 },
      "weekly (7d)": { ...quota, used: 101 },
      "weekly opus (7d)": { ...quota, total: 1000 },
      "weekly sonnet (7d)": { ...quota, used: "35" },
      "weekly fable (7d)": { ...quota, used: NaN },
      "weekly other (7d)": { ...quota, unlimited: true },
    } }, "work-claude");
    expect(result.accounts[0].providerInstanceId).toBe("work-claude");
    expect(result.accounts[0].windows).toEqual([]);
    expect(toT3ClaudeUsage("claude-1", {}).accounts[0].windows).toEqual([]);
    expect(toT3ClaudeUsage("claude-1", { quotas: { "session (5h)": quota }, error: "stale" }).accounts[0].windows).toEqual([]);
  });

  it("exports version 1, stable account identity and exact used percentages", () => {
    expect(toT3CodexUsage("conn-1", usage)).toEqual({
      version: 1,
      accounts: [{ id: "9router:codex:conn-1", label: "9Router Codex", providerInstanceId: "codex", windows: [
        { id: "session", kind: "session", label: "Codex session", usedPercent: 35.25, resetsAt: "2027-01-01T00:00:00.000Z" },
        { id: "weekly", kind: "weekly", label: "Codex weekly", usedPercent: 0, resetsAt: "2027-01-01T00:00:00.000Z" },
      ] }],
    });
  });

  it("preserves missing reset and missing quota as unknown, includes separate Spark/review windows", () => {
    const result = toT3CodexUsage("conn-1", { quotas: {
      session: { ...quota, used: null }, weekly: { ...quota, used: NaN },
      spark_session: { ...quota, resetAt: "invalid" }, review_weekly: quota,
      spark_weekly: { ...quota, unlimited: true },
    } }, "work-codex");
    expect(result.accounts[0].providerInstanceId).toBe("work-codex");
    expect(result.accounts[0].windows.map((w) => w.id)).toEqual(["review_weekly", "spark_session"]);
    expect(result.accounts[0].windows[1]).not.toHaveProperty("resetsAt");
    expect(toT3CodexUsage("conn-1", {}).accounts[0].windows).toEqual([]);
    expect(toT3CodexUsage("conn-1", { ...usage, message: "unavailable" }).accounts[0].windows).toEqual([]);
  });
});

describe("T3 HTTP quota route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getApiKeyByKey.mockResolvedValue({ isActive: true, access: { restricted: false } });
    mocks.getProviderConnectionById.mockResolvedValue({ provider: "codex", authType: "oauth", isActive: true });
    mocks.getConnectionUsage.mockImplementation(async () => Response.json(usage));
  });

  it("requires key even on localhost, before reading connection", async () => {
    expect((await read({})).status).toBe(401);
    mocks.getApiKeyByKey.mockResolvedValue(null);
    expect((await read()).status).toBe(401);
    mocks.getApiKeyByKey.mockResolvedValue({ isActive: false });
    expect((await read()).status).toBe(401);
    expect(mocks.getProviderConnectionById).not.toHaveBeenCalled();
  });

  it("denies model-restricted keys before quota access", async () => {
    mocks.getApiKeyByKey.mockResolvedValue({ isActive: true, access: { restricted: true } });
    expect((await read()).status).toBe(403);
    expect(mocks.getProviderConnectionById).not.toHaveBeenCalled();
  });

  it.each([null, { provider: "other", authType: "oauth" }, { provider: "claude", authType: "apikey" },
    { provider: "claude", authType: "oauth", isActive: false }, { provider: "codex", authType: "apikey" },
    { provider: "codex", authType: "oauth", isActive: false }])("rejects unavailable connection %j", async (connection) => {
    mocks.getProviderConnectionById.mockResolvedValue(connection);
    expect((await read()).status).toBe(404);
    expect(mocks.getConnectionUsage).not.toHaveBeenCalled();
  });

  it("supports bearer and x-api-key, sets no-store, binds requested provider instance", async () => {
    const response = await read({ "x-api-key": "router-key", authorization: "Bearer upstream-token" }, "?providerInstanceId=work-codex");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getApiKeyByKey).toHaveBeenCalledWith("router-key");
    expect(await response.json()).toEqual(toT3CodexUsage("conn-1", usage, "work-codex"));
    expect(mocks.getConnectionUsage).toHaveBeenCalledOnce();
  });

  it.each(["", "?providerInstanceId=work-claude"])("supports Claude OAuth with default or explicit binding (%s)", async (query) => {
    const claudeUsage = { quotas: { "session (5h)": quota, "weekly opus (7d)": quota } };
    mocks.getProviderConnectionById.mockResolvedValue({ provider: "claude", authType: "oauth", isActive: true });
    mocks.getConnectionUsage.mockResolvedValue(Response.json(claudeUsage));
    const response = await read(undefined, query);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(toT3ClaudeUsage("conn-1", claudeUsage, query ? "work-claude" : "claudeAgent"));
  });

  it("rejects empty provider instance", async () => {
    expect((await read(undefined, "?providerInstanceId=")).status).toBe(400);
    expect(mocks.getConnectionUsage).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"])("shows custom account and row labels for %s without changing identity", async (provider) => {
    mocks.getProviderConnectionById.mockResolvedValue({ provider, authType: "oauth", isActive: true });
    mocks.getConnectionUsage.mockImplementation(async () => Response.json({ quotas: provider === "claude" ? {
      "session (5h)": quota, "weekly (7d)": quota, "weekly sonnet (7d)": quota,
    } : { session: quota, weekly: quota, review_weekly: quota } }));
    const response = await read(undefined, "?label=%20KPN%20%26%20Work%20");
    expect(response.status).toBe(200);
    const account = (await response.json()).accounts[0];
    expect(account.id).toBe(`9router:${provider}:conn-1`);
    expect(account.label).toBe("KPN & Work");
    expect(account.windows.map((w) => w.label)).toEqual([
      "KPN & Work · Session", "KPN & Work · Weekly",
      provider === "claude" ? "KPN & Work · Weekly sonnet" : "KPN & Work · Code review weekly",
    ]);
    expect(account.windows.every((w) => w.usedPercent === quota.used)).toBe(true);
  });

  it.each(["?label=", "?label=%20%20"])("keeps existing labels for empty custom name (%s)", async (query) => {
    const response = await read(undefined, query);
    expect(await response.json()).toEqual(toT3CodexUsage("conn-1", usage));
  });

  it.each([`?label=${"x".repeat(61)}`, "?label=KPN%0AWork", "?label=KPN%00Work"])("rejects invalid label before fetching quota (%s)", async (query) => {
    expect((await read(undefined, query)).status).toBe(400);
    expect(mocks.getConnectionUsage).not.toHaveBeenCalled();
  });

  it("returns empty windows when upstream has no known limits", async () => {
    mocks.getConnectionUsage.mockResolvedValue(Response.json({ quotas: {} }));
    const response = await read();
    expect(response.status).toBe(200);
    expect((await response.json()).accounts[0].windows).toEqual([]);
  });

  it.each([200, 401, 500])("does not leak upstream failures or invent quota (HTTP %s)", async (status) => {
    mocks.getConnectionUsage.mockResolvedValue(Response.json({ message: "private upstream details" }, { status }));
    const response = await read();
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("private");
  });

  it("sanitizes thrown errors", async () => {
    mocks.getConnectionUsage.mockRejectedValue(new Error("private upstream details"));
    const response = await read();
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private");
  });
});
