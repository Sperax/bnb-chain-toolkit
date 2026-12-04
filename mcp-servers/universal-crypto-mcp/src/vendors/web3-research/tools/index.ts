/**
 * Web3 Research Tools Index
 * 
 * @author nich
 * @website https://x.com/nichxbt
 * @github https://github.com/Sperax
 * @license Apache-2.0
 */
import { type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type ResearchStorage from "../storage/researchStorage.js";
import { registerResearchTools } from "./researchTools.js";

export function registerAllTools(
  server: McpServer,
  storage: ResearchStorage
): void {
  registerResearchTools(server, storage);
}
