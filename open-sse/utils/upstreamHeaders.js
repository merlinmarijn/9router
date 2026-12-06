import { FORWARDED_RESPONSE_HEADERS, FORWARDED_RESPONSE_PREFIXES, CODEX_QUOTA_HEADER } from "../config/upstreamHeaders.js";

export function upstreamResponseHeaders(headers) {
  const out = {};
  if (typeof headers?.forEach !== "function") return out;
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (FORWARDED_RESPONSE_HEADERS.has(key) || FORWARDED_RESPONSE_PREFIXES.some((prefix) => key.startsWith(prefix)) || CODEX_QUOTA_HEADER.test(key)) out[key] = value;
  });
  return out;
}
