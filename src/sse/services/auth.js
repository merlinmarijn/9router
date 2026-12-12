import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, getModelLockKey, getModelResetKey, isQuotaReset, MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import { MOST_QUOTA_STRATEGY, pickByQuota, rankByQuota, noteQuotaActivity, isOverQuotaBudget } from "./quotaRouting.js";
import { getSessionBinding, setSessionBinding, touchSessionBinding, deleteSessionBinding } from "@/lib/sessionAffinity.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { recoverClaudeRateLimitLocks, isClaudeUsageAvailable } from "./claudeQuotaRecovery.js";
import * as log from "../utils/logger.js";

// Providers whose usage endpoint can prove an upstream rate limit was reset early.
const RATE_LIMIT_RECOVERY = {
  codex: recoverCodexRateLimitLocks,
  claude: recoverClaudeRateLimitLocks,
};

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

// Auth/permission failures mean a pinned account is unusable, not just cooling down
const AFFINITY_PERMANENT_ERROR_CODES = new Set([401, 403]);

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Pick a connection with the configured fallback strategy (fill-first / round-robin / most-quota).
 * Round-robin persists lastUsedAt/consecutiveUseCount, so call it inside the selection mutex.
 */
async function pickByStrategy(availableConnections, strategy, providerOverride, settings, model = null) {
  if (strategy === MOST_QUOTA_STRATEGY) return pickByQuota(availableConnections, model);
  if (strategy !== "round-robin") {
    // Default: fill-first (already sorted by priority in getProviderConnections)
    return availableConnections[0];
  }

  const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

  // Sort by lastUsed (most recent first) to find current candidate
  const byRecency = [...availableConnections].sort((a, b) => {
    if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
    if (!a.lastUsedAt) return 1;
    if (!b.lastUsedAt) return -1;
    return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
  });

  const current = byRecency[0];
  const currentCount = current?.consecutiveUseCount || 0;

  if (current && current.lastUsedAt && currentCount < stickyLimit) {
    // Stay with current account; update lastUsedAt and increment count (await to ensure persistence)
    await updateProviderConnection(current.id, {
      lastUsedAt: new Date().toISOString(),
      consecutiveUseCount: currentCount + 1
    });
    return current;
  }

  // Pick the least recently used (excluding current if possible)
  const sortedByOldest = [...availableConnections].sort((a, b) => {
    if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
    if (!a.lastUsedAt) return -1;
    if (!b.lastUsedAt) return 1;
    return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
  });

  const connection = sortedByOldest[0];

  // Update lastUsedAt and reset count to 1 (await to ensure persistence)
  await updateProviderConnection(connection.id, {
    lastUsedAt: new Date().toISOString(),
    consecutiveUseCount: 1
  });
  return connection;
}

// Latest active cooldown that blocks a pinned connection for this model (model lock, account lock, AG quota)
function pinnedRetryAfter(connection, model, antigravityQuotaCache) {
  const now = Date.now();
  const candidates = [connection[getModelLockKey(model)], connection[getModelLockKey(null)]];
  if (antigravityQuotaCache && model) {
    const quotas = antigravityQuotaCache.get(connection.id);
    const quota = getAntigravityModelQuota(quotas, model) || quotas?.[model];
    if (quota?.remainingPercentage <= 0) candidates.push(quota.resetAt);
  }
  const active = candidates.filter((t) => t && new Date(t).getTime() > now).map((t) => new Date(t).getTime());
  return active.length ? new Date(Math.max(...active)).toISOString() : null;
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 * @param {object} options - Optional connection selection constraints
 * @param {string} [options.authType] - Require connections of the given authentication type
 * @param {object} [options.sessionAffinity] - { key, mode: "soft"|"strict", ttlMs } pins a client session to one account
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, options);
  const providerId = resolveProviderId(provider);
  const recoverRateLimitLocks = RATE_LIMIT_RECOVERY[providerId];
  if (!recoverRateLimitLocks) return credentials;

  // A Codex or Claude usage limit can be reset outside 9router (for example a
  // reset credit/grant consumed in the vendor app). The model lock only stores
  // the old reset deadline, so ask the live usage endpoint whether it still holds.
  // While another account serves the request, probe the locked ones in the
  // background (throttled per connection) so a reset is picked up without delay.
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(providerId, model);
    return credentials;
  }

  // Every account is locked: wait for the probe, then select again.
  if (!await recoverRateLimitLocks(providerId, model)) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, options);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  const affinity = options?.sessionAffinity?.key ? options.sessionAffinity : null;
  const requiredAuthType = options?.authType;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    const activeConnections = await getProviderConnections({ provider: providerId, isActive: true });
    const connections = requiredAuthType
      ? activeConnections.filter((connection) => connection.authType === requiredAuthType)
      : activeConnections;
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections.
    // blockedIds = temporarily unavailable (cooldown/quota), as opposed to ineligible for this model.
    const blockedIds = new Set();
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id) || isModelLockActive(c, model)) {
        blockedIds.add(c.id);
        return false;
      }
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          blockedIds.add(c.id);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Each account must clear all locks relevant to this model; then pick the first usable account.
      const pinnedId = affinity?.mode === "strict" ? getSessionBinding(affinity.key)?.connectionId : null;
      const pinned = connections.find(c => c.id === pinnedId && !AFFINITY_PERMANENT_ERROR_CODES.has(Number(c.errorCode)));
      const lockedConns = (pinned ? [pinned] : connections).filter(c => pinnedRetryAfter(c, model, antigravityQuotaCache));
      const expiries = lockedConns.map(c => pinnedRetryAfter(c, model, antigravityQuotaCache));
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns.find(c => pinnedRetryAfter(c, model, antigravityQuotaCache) === earliest);
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryConnectionId: earliestConn?.id,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest, isQuotaReset(earliestConn, model, earliest)),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (!connection && affinity) {
      const { key, mode, ttlMs } = affinity;
      let binding = getSessionBinding(key);
      const pinned = binding ? connections.find((c) => c.id === binding.connectionId) : null;
      const pinnedAvailable = !!pinned && availableConnections.includes(pinned);
      const pinnedBlocked = !!pinned && blockedIds.has(pinned.id);
      // Remap when the account was deleted/disabled, can no longer serve this model,
      // or is cooling down because of an auth/permission failure.
      if (binding && !pinnedAvailable && (!pinnedBlocked || AFFINITY_PERMANENT_ERROR_CODES.has(Number(pinned.errorCode)))) {
        log.info("AUTH", `${provider} | session binding to ${binding.connectionId?.slice(0, 8)} invalidated → reassigning`);
        deleteSessionBinding(key);
        binding = null;
      }
      // codex-lb budget pressure: an owner nearly out of quota hands the session to a
      // healthier account — only when one exists, otherwise moving just loses the cache.
      if (binding && pinnedAvailable && strategy === MOST_QUOTA_STRATEGY && isOverQuotaBudget(pinned)) {
        const best = rankByQuota(availableConnections, model)[0];
        if (best && best !== pinned && !isOverQuotaBudget(best)) {
          log.info("AUTH", `${provider} | session owner ${pinned.id?.slice(0, 8)} near quota limit → reassigning`);
          deleteSessionBinding(key);
          binding = null;
        }
      }

      if (!binding) {
        connection = await pickByStrategy(availableConnections, strategy, providerOverride, settings, model);
        setSessionBinding(key, providerId, connection.id, ttlMs);
        log.info("AUTH", `${provider} | session bound to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      } else if (pinnedAvailable) {
        connection = pinned;
        touchSessionBinding(key, ttlMs);
        if (strategy === MOST_QUOTA_STRATEGY) noteQuotaActivity(connection, model);
        log.debug("AUTH", `${provider} | session affinity → ${connection.id?.slice(0, 8)}`);
      } else if (mode === "strict") {
        // Temporarily blocked: keep ownership and surface the cooldown instead of moving the session
        touchSessionBinding(key, ttlMs);
        const retryAfter = pinnedRetryAfter(pinned, model, isAntigravity ? antigravityQuotaCache : null);
        log.warn("AUTH", `${provider} | session pinned to ${pinned.id?.slice(0, 8)} which is unavailable (strict affinity)`);
        if (!retryAfter) return null;
        return {
          allRateLimited: true,
          retryConnectionId: pinned.id,
          retryAfter,
          retryAfterHuman: formatRetryAfter(retryAfter, isQuotaReset(pinned, model, retryAfter)),
          lastError: pinned.lastError || null,
          lastErrorCode: pinned.errorCode || null
        };
      } else {
        // Soft: serve from a sticky stand-in while the owner cools down; the owner keeps the binding
        connection = availableConnections.find((c) => c.id === binding.fallbackConnectionId);
        if (!connection) {
          connection = await pickByStrategy(availableConnections, strategy, providerOverride, settings, model);
          binding.fallbackConnectionId = connection.id;
        }
        touchSessionBinding(key, ttlMs);
        log.info("AUTH", `${provider} | session owner ${pinned.id?.slice(0, 8)} cooling down → ${connection.id?.slice(0, 8)}`);
      }
    }
    if (!connection) {
      connection = await pickByStrategy(availableConnections, strategy, providerOverride, settings, model);
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      // Eligible accounts left for this request. Executors use it to tell whether an
      // in-stream overload can still fail over to another account.
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);
  const resetAtMs = githubResetAtMs || resetsAtMs;
  const now = Date.now();
  const validReset = Number.isFinite(resetAtMs) && resetAtMs > now && resetAtMs < 8.64e15;

  let shouldFallback, cooldownMs, newBackoffLevel;
  if (validReset) {
    shouldFallback = true;
    // Verified Claude/Antigravity quota resets must not be truncated to 30 minutes.
    cooldownMs = githubResetAtMs || ["antigravity", "claude"].includes(resolveProviderId(provider))
      ? resetAtMs - now
      : Math.min(resetAtMs - now, MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  // Retain quota error envelopes: gateway clients may parse them with reset timing.
  const reason = typeof errorText === "string" ? errorText.slice(0, validReset ? 2000 : 200) : "Provider error";
  const scope = githubResetAtMs ? null : model;
  const lockUpdate = buildModelLockUpdate(scope, cooldownMs);
  const quotaResetAt = validReset && cooldownMs === resetAtMs - now ? new Date(resetAtMs).toISOString() : null;
  if (quotaResetAt) lockUpdate[getModelLockKey(scope)] = quotaResetAt;

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    [getModelResetKey(scope)]: quotaResetAt,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  await updateProviderConnection(connectionId, clearObj);
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside 9router). Other errors (401/403/5xx) are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when usage proves capacity.
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  // Clear the released locks plus any expired ones.
  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // x-api-key first: Codex with `requires_openai_auth = true` puts its ChatGPT
  // token in Authorization and the 9Router key in x-api-key (see dashboardGuard).
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
