import http from 'http';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';
import { CONFIG, ensureDataDirs } from './config.js';
import { MCP_TOOLS, executeMcpTool, MCP_PROMPTS, getMcpPrompt, listMcpResources, readMcpResource } from './mcpRegistry.js';

ensureDataDirs();

const sseClients = new Map();

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,Accept,Mcp-Session-Id',
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function handleJsonRpc(rpc) {
  const { id = null, method, params = {} } = rpc;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: {
          tools: { listChanged: false },
          prompts: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: {
          name: 'youtube-research-watcher-mcp',
          version: '1.0.0',
        },
      },
    };
  }

  if (method === 'notifications/initialized' || method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } };
  }
  if (method === 'prompts/get') {
    return { jsonrpc: '2.0', id, result: getMcpPrompt(params.name, params.arguments || {}) };
  }
  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: listMcpResources() } };
  }
  if (method === 'resources/read') {
    return { jsonrpc: '2.0', id, result: readMcpResource(params.uri) };
  }
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === 'tools/call') {
    try {
      const result = await executeMcpTool(params.name, params.arguments || {});
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

let activeNgrokUrl = null;

export function createMcpServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization,Accept,Mcp-Session-Id',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return sendJson(res, 200, {
        status: 'ok',
        server: 'youtube-research-watcher-mcp',
        local_mcp_url: `http://${CONFIG.HOST}:${CONFIG.PORT}/mcp`,
        local_sse_url: `http://${CONFIG.HOST}:${CONFIG.PORT}/sse`,
        ngrok_url: activeNgrokUrl ? `${activeNgrokUrl}/mcp` : null,
        tools_count: MCP_TOOLS.length,
        tools: MCP_TOOLS.map((t) => t.name),
      });
    }

    // Legacy / Standard MCP SSE transport
    if (req.method === 'GET' && url.pathname === '/sse') {
      const sessionId = crypto.randomBytes(8).toString('hex');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      sseClients.set(sessionId, res);
      res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);
      req.on('close', () => sseClients.delete(sessionId));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/messages') {
      const sessionId = url.searchParams.get('sessionId');
      const clientRes = sseClients.get(sessionId);
      const rpc = await readBody(req);
      const reply = await handleJsonRpc(rpc);
      if (clientRes) {
        clientRes.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      }
      return sendJson(res, 202, reply);
    }

    // Streamable HTTP MCP endpoint
    if (req.method === 'POST' && url.pathname === '/mcp') {
      try {
        const payload = await readBody(req);
        if (Array.isArray(payload)) {
          const replies = await Promise.all(payload.map(handleJsonRpc));
          return sendJson(res, 200, replies);
        }
        const reply = await handleJsonRpc(payload);
        return sendJson(res, 200, reply);
      } catch (err) {
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err?.message || 'Parse error' },
        });
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  });

  return server;
}

async function maybeStartNgrok(port) {
  if (!CONFIG.NGROK_AUTHTOKEN) return null;
  try {
    const ngrokMod = await import('@ngrok/ngrok');
    const ngrok = ngrokMod.default || ngrokMod;
    const listener = await ngrok.forward({
      addr: port,
      authtoken: CONFIG.NGROK_AUTHTOKEN,
      ...(CONFIG.NGROK_DOMAIN ? { domain: CONFIG.NGROK_DOMAIN } : {}),
    });
    return listener.url();
  } catch (err) {
    console.error(`  - ngrok error     : ${err?.message || err}`);
    return null;
  }
}

// Start server if invoked directly via `npm run mcp` / `node src/server.js`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createMcpServer();
  server.listen(CONFIG.PORT, CONFIG.HOST, async () => {
    const localUrl = `http://${CONFIG.HOST}:${CONFIG.PORT}`;
    console.log(`[MCP] YouTube Research & Video Watcher MCP running at:`);
    console.log(`  - Streamable HTTP : ${localUrl}/mcp`);
    console.log(`  - SSE Transport   : ${localUrl}/sse`);
    console.log(`  - Health & Tools  : ${localUrl}/health`);

    if (CONFIG.NGROK_AUTHTOKEN) {
      activeNgrokUrl = await maybeStartNgrok(CONFIG.PORT);
      if (activeNgrokUrl) {
        console.log(`  - ngrok Public URL: ${activeNgrokUrl}/mcp`);
      } else {
        console.log(`  - ngrok           : failed to start tunnel (see ngrok error above).`);
      }
    }
  });
}
