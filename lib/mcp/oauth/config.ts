import { publicOrigin } from "@/lib/assistant/channels/config";

/** The settings of the LMS's own sign-in for Claude (OAuth 2.1). SERVER ONLY. */

export const MCP_SCOPE = "lms";
export const ACCESS_TOKEN_TTL_S = 3600;
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 3600;
export const AUTH_CODE_TTL_S = 300;
/** A refresh token used again this soon is a retry after a lost answer, not a theft. */
export const REFRESH_REUSE_GRACE_S = 60;

/** The address people open the LMS at; also the OAuth issuer. */
export const mcpOrigin = (): string => publicOrigin();
/** The MCP server's address, and the only resource a token is for. */
export const mcpResourceUrl = (): string => `${mcpOrigin()}/api/mcp`;
export const protectedResourceMetadataUrl = (): string => `${mcpOrigin()}/.well-known/oauth-protected-resource/api/mcp`;
