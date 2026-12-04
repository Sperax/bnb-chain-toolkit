/**
 * @author nich
 * @website x.com/nichxbt
 * @github github.com/Sperax
 * @license Apache-2.0
 */
import { type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerMulticallTools } from "./tools.js"
import { registerMulticallPrompts } from "./prompts.js"

export function registerMulticall(server: McpServer) {
  registerMulticallTools(server)
  registerMulticallPrompts(server)
}
