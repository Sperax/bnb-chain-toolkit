/**
 * @author nich
 * @website x.com/nichxbt
 * @github github.com/Sperax
 * @license Apache-2.0
 */
import { type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerContractPrompts } from "./prompts.js"
import { registerContractTools } from "./tools.js"

export function registerContracts(server: McpServer) {
  registerContractPrompts(server)
  registerContractTools(server)
}
