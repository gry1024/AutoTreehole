#!/usr/bin/env node
/** 在 stdio 客户端和站点的只读 /mcp 接口之间转发工具目录与调用。 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const base = (process.env.AUTOTREEHOLE_URL || "").replace(/\/+$/, "");
if (!base) {
  console.error("[autothole-mcp] 请设置 AUTOTREEHOLE_URL 为站点地址");
  process.exit(1);
}
const endpoint = new URL(base + "/mcp");
const token = process.env.AUTOTREEHOLE_TOKEN;
const info = { name: "autothole-mcp", version: "1.1.0" };
let connection;

function upstream() {
  if (!connection) {
    const client = new Client(info);
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} },
    });
    const pending = client.connect(transport).then(() => client).catch(async (error) => {
      await client.close();
      if (connection === pending) connection = undefined;
      throw error;
    });
    client.onclose = () => {
      if (connection === pending) connection = undefined;
    };
    connection = pending;
  }
  return connection;
}

const server = new Server(info, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async (request) =>
  (await upstream()).listTools(request.params)
);
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    return await (await upstream()).callTool(request.params);
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: `工具调用失败: ${error.message}` }] };
  }
});
server.onclose = () => { connection?.then((client) => client.close()).catch(() => {}); };
await server.connect(new StdioServerTransport());
