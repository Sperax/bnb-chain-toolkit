/**
 * @author nich
 * @website x.com/nichxbt
 * @github github.com/Sperax
 * @license Apache-2.0
 */
import { type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerDomainsTools } from "./tools.js"
import { registerDomainsPrompts } from "./prompts.js"

export function registerDomains(server: McpServer) {
  registerDomainsTools(server)
  registerDomainsPrompts(server)
}
