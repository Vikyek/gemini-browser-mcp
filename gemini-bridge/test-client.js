import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "node",
  args: ["gemini-bridge/server.js"]
});

const client = new Client(
  { name: "test-client", version: "1.0.0" },
  { capabilities: {} }
);

try {
  await client.connect(transport);
  console.log("Connected to MCP server!");

  console.log("Waiting 15s for Chrome extension to reconnect...");
  await new Promise((r) => setTimeout(r, 15000));

  console.log("Calling ask_gemini_web tool...");
  const response = await client.callTool({
    name: "ask_gemini_web",
    arguments: {
      prompt: "Coucou ! Si tu reçois ce message, réponds simplement 'Test réussi !'"
    }
  }, undefined, {
    timeout: 180000
  });

  console.log("Response:", response);
} catch (e) {
  console.error("Error running test:", e);
}
