export const FORWARDED_RESPONSE_HEADERS = new Set(["retry-after", "x-should-retry"]);
export const FORWARDED_RESPONSE_PREFIXES = ["anthropic-ratelimit-"];

// Codex parses these headers into token_count/account rate-limit snapshots.
// Include named limit families, but never forward unrelated x-codex metadata.
export const CODEX_QUOTA_HEADER = /^x-codex-(?:(?:[a-z0-9]+-)*(?:primary|secondary)-(?:used-percent|window-minutes|reset-at)|(?:[a-z0-9]+-)*limit-name|credits-(?:has-credits|unlimited|balance)|rate-limit-reached-type)$/;
