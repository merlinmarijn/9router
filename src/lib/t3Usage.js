const CODEX_WINDOWS = {
  session: { kind: "session", label: "Codex session" },
  weekly: { kind: "weekly", label: "Codex weekly" },
  review_session: { kind: "session", label: "Code review session" },
  review_weekly: { kind: "weekly", label: "Code review weekly" },
  spark_session: { kind: "session", label: "Spark session" },
  spark_weekly: { kind: "weekly", label: "Spark weekly" },
};

export function toT3CodexUsage(connectionId, usage, providerInstanceId = "codex", accountLabel = "") {
  return toT3Usage(connectionId, usage, providerInstanceId, "codex", "Codex", CODEX_WINDOWS, accountLabel);
}

export function toT3ClaudeUsage(connectionId, usage, providerInstanceId = "claudeAgent", accountLabel = "") {
  const windows = {
    "session (5h)": { id: "session", kind: "session", label: "Claude session" },
    "weekly (7d)": { id: "weekly", kind: "weekly", label: "Claude weekly" },
  };
  for (const name of Object.keys(usage?.quotas || {})) {
    const match = /^weekly (.+) \(7d\)$/.exec(name);
    if (match) windows[name] = { id: `weekly:${match[1]}`, kind: "weekly", label: `Claude weekly ${match[1]}` };
  }
  return toT3Usage(connectionId, usage, providerInstanceId, "claude", "Claude", windows, accountLabel);
}

function toT3Usage(connectionId, usage, providerInstanceId, provider, label, definitions, accountLabel) {
  const windows = [];
  if (!usage?.message && !usage?.error) {
    for (const [id, info] of Object.entries(definitions)) {
      const quota = usage?.quotas?.[id];
      if (!quota || quota.unlimited || quota.total !== 100 ||
          typeof quota.used !== "number" || !Number.isFinite(quota.used) ||
          quota.used < 0 || quota.used > 100) continue;
      const window = { id, ...info, usedPercent: quota.used };
      if (accountLabel) {
        const suffix = info.label.startsWith(`${label} `) ? info.label.slice(label.length + 1) : info.label;
        window.label = `${accountLabel} · ${suffix[0].toUpperCase()}${suffix.slice(1)}`;
      }
      if (typeof quota.resetAt === "string" && Number.isFinite(Date.parse(quota.resetAt))) {
        window.resetsAt = new Date(quota.resetAt).toISOString();
      }
      windows.push(window);
    }
  }
  return {
    version: 1,
    accounts: [{
      id: `9router:${provider}:${connectionId}`,
      label: accountLabel || `9Router ${label}`,
      providerInstanceId,
      windows,
    }],
  };
}
