import { MCP_SCOPE, mcpOrigin, mcpResourceUrl } from "./config";

/** What Claude reads to find out how to sign in (RFC 9728 and RFC 8414). */

export const protectedResourceMetadata = () => ({
  resource: mcpResourceUrl(),
  authorization_servers: [mcpOrigin()],
  scopes_supported: [MCP_SCOPE],
  bearer_methods_supported: ["header"],
});

export function authorizationServerMetadata() {
  const origin = mcpOrigin();
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/mcp/connect`,
    token_endpoint: `${origin}/api/mcp/oauth/token`,
    registration_endpoint: `${origin}/api/mcp/oauth/register`,
    revocation_endpoint: `${origin}/api/mcp/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [MCP_SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}
