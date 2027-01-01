import { clientAddressFrom, tokenByClient, tooManyAttemptsMessage } from "@/lib/auth/attemptLimiter";
import { TokenValidationResult, validatePersonalAccessToken } from "@/lib/auth/tokens";

export type BearerAuth =
  | Extract<TokenValidationResult, { valid: true }>
  | { valid: false; status: 401 | 429; error: string; headers: Record<string, string> };

/**
 * Authenticate a request's `Authorization: Bearer` access token, counting
 * failures against the client's address when that is known.
 */
export async function authenticateBearer(request: Request): Promise<BearerAuth> {
  const header = request.headers.get("authorization");
  if (!header || !/^Bearer /i.test(header)) {
    return {
      valid: false,
      status: 401,
      error: "Unauthorized. Please provide a Bearer Personal Access Token.",
      headers: { "WWW-Authenticate": "Bearer" },
    };
  }

  const client = clientAddressFrom(request.headers);
  const wait = client ? tokenByClient.retryAfterMs(client) : 0;
  if (wait > 0) {
    return {
      valid: false,
      status: 429,
      error: tooManyAttemptsMessage(wait),
      headers: { "Retry-After": String(Math.ceil(wait / 1000)) },
    };
  }

  const auth = await validatePersonalAccessToken(header.slice("Bearer ".length).trim());
  if (!auth.valid) {
    if (client) tokenByClient.recordFailure(client);
    return { valid: false, status: 401, error: auth.error, headers: { "WWW-Authenticate": "Bearer" } };
  }
  return auth;
}
