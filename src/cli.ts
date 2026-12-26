#!/usr/bin/env node
import { serve } from "./serve.js";
const mode = process.argv[2];
if (mode === "serve") serve();
else if (mode === "mcp") await (await import("./mcp.js")).mcpStdio();
else {
  console.log(
    "umeko-cua serve    JSON Lines for Umeko Desktop\numeko-cua mcp      MCP over stdio (requires client consent forms)",
  );
  if (mode && mode !== "--help" && mode !== "-h") process.exitCode = 2;
}
