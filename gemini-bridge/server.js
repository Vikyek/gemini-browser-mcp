#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { WebSocket, WebSocketServer } from "ws";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const PORT = Number(process.env.GEMINI_BRIDGE_PORT) || 8085;
const EXTENSION_WAIT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 600_000;
const KEEPALIVE_INTERVAL_MS = 15_000;

// File logger, kept in the module dir and rotated to avoid unbounded growth
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logPath = path.join(__dirname, "server.log");
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB
function logToFile(msg) {
  try {
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > MAX_LOG_BYTES) {
        fs.writeFileSync(logPath, `[${new Date().toISOString()}] [log rotated] previous log truncated\n`);
      }
    } catch {}
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [pid:${process.pid}] ${msg}\n`);
  } catch (e) {}
}

logToFile("Server process starting...");

// Keep process alive on errors, but never let error reporting itself recurse.
// When the MCP client disconnects, stdio breaks and console.error throws EPIPE;
// an unguarded handler would re-trigger uncaughtException forever (this filled
// server.log with ~118GB once). On EPIPE the parent is gone, so we shut down.
let crashing = false;
process.on("uncaughtException", (err) => {
  if (crashing) return;
  crashing = true;
  logToFile(`Uncaught exception: ${err?.stack || err}`);
  try {
    console.error("[Bridge] Uncaught exception:", err);
  } catch {}
  if (err?.code === "EPIPE" || /EPIPE/i.test(err?.message || "")) {
    shutdown("epipe");
  }
});
process.on("unhandledRejection", (err) => {
  logToFile(`Unhandled rejection: ${err?.stack || err}`);
});

let mode = "init"; // "init" | "primary" | "proxy"
let wss = null;
let chromeClient = null;
let proxyClient = null;
let shuttingDown = false;
let startingBridge = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let requestIdCounter = 0;

const pendingRequests = new Map(); // Local MCP requests: reqId -> { resolve, timeout, viaProxy }
const directRequests = new Map();  // Primary-relayed WS requests: reqId -> { ws, timeout }
const routeWaiters = new Set();

function isOpen(ws) {
  return Boolean(ws && ws.readyState === WebSocket.OPEN);
}

function makeRequestId() {
  return `req_${process.pid}_${Date.now()}_${++requestIdCounter}`;
}

function notifyRouteWaiters() {
  for (const check of [...routeWaiters]) {
    check();
  }
}

function waitFor(predicate, timeoutMs) {
  if (predicate()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      routeWaiters.delete(check);
      resolve(ok);
    };
    const check = () => {
      if (shuttingDown) return finish(false);
      if (predicate()) return finish(true);
    };
    const timer = setTimeout(() => finish(predicate()), timeoutMs);
    routeWaiters.add(check);
  });
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  logToFile(`Shutting down (${reason})`);
  clearReconnectTimer();
  clearInterval(keepaliveInterval);
  notifyRouteWaiters();

  for (const [reqId, req] of pendingRequests.entries()) {
    clearTimeout(req.timeout);
    pendingRequests.delete(reqId);
  }
  for (const [reqId, entry] of directRequests.entries()) {
    clearTimeout(entry.timeout);
    directRequests.delete(reqId);
  }
  if (proxyClient) {
    try { proxyClient.terminate(); } catch {}
    proxyClient = null;
  }
  if (wss) {
    try { wss.close(); } catch {}
    wss = null;
  }
  process.exit(0);
}

// When the MCP client closes its stdin, the session is over. Exit promptly so
// we don't linger as an orphan holding port 8085 or keeping proxy sockets open.
process.stdin.on("end", () => shutdown("stdin end"));
process.stdin.on("close", () => shutdown("stdin close"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

function resolvePendingRequest(reqId, text) {
  let matchedId = reqId;
  let req = matchedId ? pendingRequests.get(matchedId) : null;
  if (!req && !matchedId && pendingRequests.size > 0) {
    matchedId = pendingRequests.keys().next().value;
    req = pendingRequests.get(matchedId);
    logToFile(`Warning: No requestId, fallback to req ${matchedId}`);
  }
  if (req) {
    logToFile(`MCP response (${text?.length ?? 0} chars) for req ${matchedId}`);
    clearTimeout(req.timeout);
    pendingRequests.delete(matchedId);
    req.resolve({ content: [{ type: "text", text }] });
    return true;
  }
  return false;
}

function failInFlightProxyRequests(ws) {
  for (const [reqId, req] of pendingRequests.entries()) {
    if (req.viaProxy === ws) {
      clearTimeout(req.timeout);
      pendingRequests.delete(reqId);
      req.resolve({
        content: [
          {
            type: "text",
            text: `Error: Primary bridge disconnected before returning response (req: ${reqId}). Please retry.`,
          },
        ],
      });
    }
  }
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer || startingBridge || mode === "primary") return;
  const base = Math.min(2000, 150 * Math.pow(1.5, Math.min(reconnectAttempts, 6)));
  const delay = Math.round(base + Math.random() * 120);
  reconnectAttempts++;
  logToFile(`Scheduling bridge bind/reconnect in ${delay}ms (attempt ${reconnectAttempts})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBridge();
  }, delay);
}

function setChromeClient(ws, source) {
  if (chromeClient && chromeClient !== ws) {
    logToFile(`Replacing previous chromeClient (${source})`);
  }
  chromeClient = ws;
  logToFile(`Set as chromeClient (${source})`);
  console.error("[Bridge] Extension connected");
  notifyRouteWaiters();
}

async function forwardAskToExtension(requesterWs, msg) {
  const reqId = msg.requestId || makeRequestId();

  if (!isOpen(chromeClient)) {
    logToFile(`Proxy ask (req: ${reqId}) waiting up to 20s for extension...`);
    await waitFor(() => isOpen(chromeClient) || !isOpen(requesterWs), EXTENSION_WAIT_MS);
  }

  if (shuttingDown || !isOpen(requesterWs)) {
    return;
  }

  if (!isOpen(chromeClient)) {
    logToFile(`Cannot forward ask (req: ${reqId}): extension not connected`);
    requesterWs.send(
      JSON.stringify({
        text: "Error: Chrome extension not connected. Open a Gemini page with the extension loaded.",
        requestId: reqId,
      })
    );
    return;
  }

  const timeout = setTimeout(() => {
    directRequests.delete(reqId);
    logToFile(`Error: Proxied request ${reqId} timed out after 600s`);
    if (isOpen(requesterWs)) {
      requesterWs.send(
        JSON.stringify({
          text: `Error: Request timed out after 600s. Gemini may still be generating (req: ${reqId}).`,
          requestId: reqId,
        })
      );
    }
  }, REQUEST_TIMEOUT_MS);

  directRequests.set(reqId, { ws: requesterWs, timeout });
  logToFile(`Forwarding ask to extension (req: ${reqId})`);

  chromeClient.send(
    JSON.stringify({ action: "ask", prompt: String(msg.prompt ?? ""), requestId: reqId }),
    (err) => {
      if (err) {
        logToFile(`Error forwarding req ${reqId}: ${err.message}`);
        const entry = directRequests.get(reqId);
        if (entry) {
          clearTimeout(entry.timeout);
          directRequests.delete(reqId);
        }
        if (isOpen(requesterWs)) {
          requesterWs.send(
            JSON.stringify({
              text: `Error sending to extension: ${err.message}`,
              requestId: reqId,
            })
          );
        }
      }
    }
  );
}

function attachPrimaryConnectionHandlers(ws, req) {
  let reqRole = null;
  try {
    reqRole = new URL(req?.url || "/", "http://localhost").searchParams.get("role");
  } catch {}

  ws._bridgeRole = reqRole || "unknown";
  logToFile(`New WebSocket client connected (role=${ws._bridgeRole})`);

  // Preserve backward compatibility with extension clients that don't send identify,
  // while never provisionally treating an explicit proxy connection as the extension.
  if (!chromeClient && ws._bridgeRole !== "proxy") {
    setChromeClient(ws, "provisional first client");
  }

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      logToFile(`Parse error: ${e?.message}`);
      return;
    }

    if (msg.action === "ping") return;

    if (msg.action === "identify") {
      if (msg.role === "extension") {
        ws._bridgeRole = "extension";
        setChromeClient(ws, "identified extension");
      } else if (msg.role) {
        ws._bridgeRole = msg.role;
        if (chromeClient === ws) {
          chromeClient = null;
          logToFile(`Cleared provisional chromeClient for role=${msg.role}`);
        }
      }
      return;
    }

    // If it's an "ask" request (from secondary proxy or direct WS client), forward to extension
    if (msg.action === "ask") {
      if (chromeClient === ws && ws._bridgeRole !== "extension") {
        chromeClient = null;
      }
      void forwardAskToExtension(ws, msg);
      return;
    }

    // Treat as a response to a pending request
    const reqId = msg.requestId;

    if (reqId && directRequests.has(reqId)) {
      logToFile(`Direct response (${msg.text?.length ?? 0} chars) for req ${reqId}`);
      const entry = directRequests.get(reqId);
      clearTimeout(entry.timeout);
      directRequests.delete(reqId);
      if (isOpen(entry.ws)) {
        entry.ws.send(JSON.stringify({ text: msg.text, requestId: reqId }));
      }
      return;
    }

    if (!resolvePendingRequest(reqId, msg.text)) {
      logToFile(`No matching pending request (reqId: ${reqId})`);
    }
  });

  const cleanupClient = (reason) => {
    if (chromeClient === ws) {
      chromeClient = null;
      logToFile(`chromeClient ${reason}, set to null`);
    }
    for (const [reqId, entry] of directRequests.entries()) {
      if (entry.ws === ws) {
        clearTimeout(entry.timeout);
        directRequests.delete(reqId);
      }
    }
  };

  ws.on("close", () => {
    logToFile(`WebSocket client disconnected (role=${ws._bridgeRole})`);
    cleanupClient("disconnected");
  });

  ws.on("error", (err) => {
    logToFile(`WebSocket error (role=${ws._bridgeRole}): ${err?.message}`);
    cleanupClient("errored");
  });
}

function connectAsProxy() {
  if (shuttingDown || mode === "primary") return;
  mode = "proxy";

  if (proxyClient) {
    const old = proxyClient;
    proxyClient = null;
    try { old.terminate(); } catch {}
  }

  const ws = new WebSocket(`ws://localhost:${PORT}/?role=proxy`);
  proxyClient = ws;
  let opened = false;

  ws.on("open", () => {
    if (proxyClient !== ws || shuttingDown) {
      try { ws.close(); } catch {}
      return;
    }
    opened = true;
    reconnectAttempts = 0;
    ws._isAlive = true;
    logToFile(`Connected to primary bridge on port ${PORT} (proxy mode)`);
    console.error(`[Bridge] Connected to primary bridge on port ${PORT} (proxy)`);
    try {
      ws.send(JSON.stringify({ action: "identify", role: "proxy", pid: process.pid }));
    } catch {}
    notifyRouteWaiters();
  });

  ws.on("pong", () => {
    ws._isAlive = true;
  });

  ws.on("message", (data) => {
    ws._isAlive = true;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      logToFile(`Proxy parse error: ${e?.message}`);
      return;
    }
    if (msg.action === "ping") return;
    if (!resolvePendingRequest(msg.requestId, msg.text)) {
      logToFile(`Proxy received unmatched response (reqId: ${msg.requestId})`);
    }
  });

  ws.on("close", () => {
    if (proxyClient !== ws) return;
    proxyClient = null;
    logToFile(opened ? "Primary bridge connection closed" : "Proxy connection closed before opening");
    failInFlightProxyRequests(ws);
    if (!shuttingDown) {
      mode = "init";
      scheduleReconnect();
    }
  });

  ws.on("error", (err) => {
    logToFile(`Proxy WebSocket error: ${err?.message || err}`);
  });
}

function startBridge() {
  if (shuttingDown || startingBridge || mode === "primary") return;
  clearReconnectTimer();
  startingBridge = true;

  const candidate = new WebSocketServer({ port: PORT });

  candidate.once("listening", () => {
    startingBridge = false;
    if (shuttingDown) {
      try { candidate.close(); } catch {}
      return;
    }
    if (proxyClient) {
      const old = proxyClient;
      proxyClient = null;
      try { old.terminate(); } catch {}
    }
    wss = candidate;
    mode = "primary";
    reconnectAttempts = 0;
    logToFile(`WebSocket server listening on port ${PORT} (primary mode)`);
    console.error(`[Bridge] Primary WebSocket server listening on port ${PORT}`);
    notifyRouteWaiters();
  });

  candidate.on("connection", (ws, req) => attachPrimaryConnectionHandlers(ws, req));

  candidate.on("error", (err) => {
    if (wss === candidate && mode === "primary") {
      logToFile(`WebSocket server error: ${err?.stack || err}`);
      console.error("[Bridge] WebSocket server error:", err);
      return;
    }
    startingBridge = false;
    try { candidate.close(); } catch {}
    if (err?.code === "EADDRINUSE") {
      logToFile(`Port ${PORT} busy — connecting as proxy client`);
      connectAsProxy();
    } else {
      logToFile(`WebSocket server bind error: ${err?.stack || err}`);
      console.error("[Bridge] WebSocket server error:", err);
      scheduleReconnect();
    }
  });
}

// Keep connections alive and detect dead proxy links
const keepaliveInterval = setInterval(() => {
  if (mode === "primary" && wss) {
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  } else if (mode === "proxy" && isOpen(proxyClient)) {
    if (proxyClient._isAlive === false) {
      logToFile("Proxy keepalive timed out — terminating connection to primary");
      proxyClient.terminate();
      return;
    }
    proxyClient._isAlive = false;
    proxyClient.ping();
  }
}, KEEPALIVE_INTERVAL_MS);

startBridge();

const server = new Server(
  { name: "gemini-web-bridge", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  logToFile("ListToolsRequest called by MCP client");
  return {
    tools: [
      {
        name: "ask_gemini_web",
        description:
          "Send a prompt to Gemini Pro via browser extension and return the response.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "The prompt to send to Gemini",
            },
          },
          required: ["prompt"],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  logToFile(`CallToolRequest: ${request.params.name}`);
  if (request.params.name !== "ask_gemini_web") {
    logToFile(`Error: Unknown tool ${request.params.name}`);
    throw new Error(`Unknown tool: ${request.params.name}`);
  }

  const ready = await waitFor(
    () => (mode === "primary" && isOpen(chromeClient)) || (mode === "proxy" && isOpen(proxyClient)),
    EXTENSION_WAIT_MS
  );

  if (!ready) {
    const errText =
      mode === "primary"
        ? "Error: Chrome extension not connected. Open a Gemini page with the extension loaded."
        : `Error: Could not reach Chrome extension or primary bridge on port ${PORT}.`;
    logToFile(`Error: ${errText}`);
    return { content: [{ type: "text", text: errText }] };
  }

  const viaProxy = mode === "proxy" ? proxyClient : null;
  const targetWs = viaProxy || chromeClient;
  if (!isOpen(targetWs)) {
    return {
      content: [{ type: "text", text: "Error: Bridge connection closed before sending prompt. Please retry." }],
    };
  }

  const prompt = String(request.params.arguments?.prompt ?? "");
  const requestId = makeRequestId();
  logToFile(`Sending prompt (${prompt.length} chars) via ${viaProxy ? "proxy" : "primary"} (req: ${requestId})...`);
  console.error(`[Bridge] Sending prompt (${prompt.length} chars, req: ${requestId})...`);

  try {
    return await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        logToFile(`Error: Request ${requestId} timed out after 600s`);
        pendingRequests.delete(requestId);
        resolve({
          content: [
            {
              type: "text",
              text: `Error: Request timed out after 600s. Gemini may still be generating (req: ${requestId}).`,
            },
          ],
        });
      }, REQUEST_TIMEOUT_MS);

      pendingRequests.set(requestId, { resolve, timeout, viaProxy });

      targetWs.send(JSON.stringify({ action: "ask", prompt, requestId }), (err) => {
        if (err) {
          logToFile(`Error sending req ${requestId} via ${viaProxy ? "proxy" : "extension"}: ${err.message}`);
          clearTimeout(timeout);
          pendingRequests.delete(requestId);
          resolve({
            content: [{ type: "text", text: `Error sending to bridge: ${err.message}` }],
          });
        }
      });
    });
  } catch (err) {
    logToFile(`Request error wrapper: ${err?.message}`);
    console.error("[Bridge] Request error:", err);
    return {
      content: [{ type: "text", text: `Internal error: ${err.message}` }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
logToFile("MCP server ready on stdio");
console.error("[Bridge] MCP server ready on stdio");
