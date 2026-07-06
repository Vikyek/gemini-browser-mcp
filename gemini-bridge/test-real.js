import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "node",
  args: ["gemini-bridge/server.js"]
});

const client = new Client(
  { name: "test-real-client", version: "1.0.0" },
  { capabilities: {} }
);

try {
  await client.connect(transport);
  console.log("Connected to MCP server!");

  console.log("Calling ask_gemini_web tool with the relativitiy prompt...");
  const response = await client.callTool({
    name: "ask_gemini_web",
    arguments: {
      prompt: "Explique-moi la théorie de la relativité en deux paragraphes"
    }
  }, undefined, {
    timeout: 180000
  });

  console.log("Response content:");
  console.log(JSON.stringify(response, null, 2));
} catch (e) {
  console.error("Error running test:", e);
}
