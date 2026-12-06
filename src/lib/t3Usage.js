const CODEX_WINDOWS = {
  session: { kind: "session", label: "Codex session" },
  weekly: { kind: "weekly", label: "Codex weekly" },
  review_session: { kind: "session", label: "Code review session" },
  review_weekly: { kind: "weekly", label: "Code review weekly" },
  spark_session: { kind: "session", label: "Spark session" },
  spark_weekly: { kind: "weekly", label: "Spark weekly" },
};

export function toT3CodexUsage(connectionId, usage, providerInstanceId = "codex") {
  const windows = [];
  if (!usage?.message && !usage?.error) {
    for (const [id, info] of Object.entries(CODEX_WINDOWS)) {
      const quota = usage?.quotas?.[id];
      if (!quota || quota.unlimited || quota.total !== 100 ||
          typeof quota.used !== "number" || !Number.isFinite(quota.used) ||
          quota.used < 0 || quota.used > 100) continue;
      const window = { id, ...info, usedPercent: quota.used };
      if (typeof quota.resetAt === "string" && Number.isFinite(Date.parse(quota.resetAt))) {
        window.resetsAt = new Date(quota.resetAt).toISOString();
      }
      windows.push(window);
    }
  }
  return {
    version: 1,
    accounts: [{
      id: `9router:codex:${connectionId}`,
      label: "9Router Codex",
      providerInstanceId,
      windows,
    }],
  };
}
