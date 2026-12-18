/** Answers of the sign-in endpoints: never cached, errors in OAuth's own shape. */

export interface OAuthError {
  error: string;
  error_description: string;
}

export const oauthJson = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

export const oauthError = (error: string, description: string, status = 400, headers: Record<string, string> = {}): Response =>
  oauthJson({ error, error_description: description } satisfies OAuthError, status, headers);
