import { getProviderConnectionById } from "@/lib/localDb";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { GET as getConnectionUsage } from "@/app/api/usage/[connectionId]/route.js";
import { toT3CodexUsage, toT3ClaudeUsage } from "@/lib/t3Usage.js";

export const dynamic = "force-dynamic";

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** GET /v1/usage/t3/:connectionId — T3 Code HTTP quota source (Codex/Claude OAuth). */
export async function GET(request, { params }) {
  try {
    // Require a router key even on localhost; dashboard cookies/CLI bypass do
    // not grant this machine-readable subscription endpoint access.
    const bearer = request.headers.get("authorization");
    const apiKey = request.headers.get("x-api-key") ||
      (bearer?.startsWith("Bearer ") ? bearer.slice(7) : null);
    const key = apiKey ? await getApiKeyByKey(apiKey) : null;
    if (!key?.isActive) return json({ error: "Valid API key required" }, 401);
    // Model-restricted inference keys do not grant account-wide quota access.
    if (key.access?.restricted) return json({ error: "Unrestricted API key required for subscription quota" }, 403);

    const { connectionId } = await params;
    const connection = await getProviderConnectionById(connectionId);
    if (!connection || connection.isActive === false || !["codex", "claude"].includes(connection.provider) || connection.authType !== "oauth") {
      return json({ error: "Active Codex or Claude OAuth connection not found" }, 404);
    }
    const query = new URL(request.url).searchParams;
    const providerInstanceId = (query.get("providerInstanceId") ??
      (connection.provider === "claude" ? "claudeAgent" : "codex")).trim();
    if (!providerInstanceId || providerInstanceId.length > 200) {
      return json({ error: "Invalid providerInstanceId" }, 400);
    }
    const accountLabel = (query.get("label") ?? "").trim();
    if (accountLabel.length > 60 || /\p{Cc}/u.test(accountLabel)) {
      return json({ error: "Label must be at most 60 characters without control characters" }, 400);
    }

    // Reuse dashboard quota path, including proxy selection, safe credential
    // refresh and one forced refresh on expired upstream authentication.
    const response = await getConnectionUsage(request, { params: Promise.resolve({ connectionId }) });
    const usage = await response.json();
    if (!response.ok || usage?.message || usage?.error) {
      return json({ error: "Subscription quota temporarily unavailable" }, 502);
    }
    const convert = connection.provider === "claude" ? toT3ClaudeUsage : toT3CodexUsage;
    return json(convert(connectionId, usage, providerInstanceId, accountLabel));
  } catch {
    // Upstream errors can include credentials/proxy URLs. Keep them private.
    return json({ error: "Subscription quota temporarily unavailable" }, 502);
  }
}
