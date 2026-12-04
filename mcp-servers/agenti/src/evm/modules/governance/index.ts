/**
 * @author nich
 * @website x.com/nichxbt
 * @github github.com/Sperax
 * @license Apache-2.0
 */
import { type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerGovernanceTools } from "./tools.js"
import { registerGovernancePrompts } from "./prompts.js"

export function registerGovernance(server: McpServer) {
  registerGovernanceTools(server)
  registerGovernancePrompts(server)
}
