import type { ClaudeAccount } from "./claudeAccount";

/** One MCP request: who asked (the Tech member who connected), through which connection, and the account that does the work. */
export interface McpSession {
  person: { id: string; displayName: string };
  tokenId: string;
  familyId: string;
  clientId: string;
  claude: ClaudeAccount;
  origin: string;
}
