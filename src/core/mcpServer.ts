import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { McpToolDef, McpToolResult } from './mcpTools';

// ---------------------------------------------------------------------------------------------------------------------
// Servidor MCP por HTTP ("Streamable HTTP" do protocolo), só em 127.0.0.1 e só com o token (cabeçalho `Authorization: Bearer`).
// Sem estado: cada POST cria o servidor do SDK, responde em JSON e acaba. Sem `vscode`: os testes sobem o mesmo servidor em Node.
//
// Defesas: escuta só no loopback; recusa `Host` que não seja 127.0.0.1/localhost na porta (uma página que aponte um domínio para
// 127.0.0.1, "DNS rebinding", manda outro Host); exige o token, comparado em tempo constante; sem CORS (navegador não lê nada).
// ---------------------------------------------------------------------------------------------------------------------

// O SDK (~700 KB) só é carregado quando o servidor sobe: no pacote ele mora em out/vendor/mcp-sdk.js (ver esbuild.mjs).
const sdkServer = () => require('@modelcontextprotocol/sdk/server/index.js') as typeof import('@modelcontextprotocol/sdk/server/index.js');
const sdkHttp = () => require('@modelcontextprotocol/sdk/server/streamableHttp.js') as typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js');
const sdkTypes = () => require('@modelcontextprotocol/sdk/types.js') as typeof import('@modelcontextprotocol/sdk/types.js');

export interface McpHttpOptions {
  /** 0 = uma porta livre qualquer (testes). */
  port: number;
  token: string;
  info: { name: string; version: string };
  instructions?: string;
  tools: () => McpToolDef[];
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpToolResult>;
  /** Erro inesperado ao atender um pedido (o pedido recebe 500; o servidor continua). */
  onError?(e: unknown): void;
}

export interface RunningMcpServer {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/** Endereço do servidor numa porta. */
export const mcpUrl = (port: number) => `http://127.0.0.1:${port}/mcp`;

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

/** Sobe o servidor. Porta ocupada: a promessa falha com o erro do Node (`code === 'EADDRINUSE'`). */
export async function startMcpHttpServer(options: McpHttpOptions): Promise<RunningMcpServer> {
  const expected = digest(options.token);
  const authorized = (req: IncomingMessage) => {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
    return !!m && timingSafeEqual(digest(m[1]!), expected);
  };
  let port = options.port;

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? '')) return reply(res, 403, 'Forbidden host.');
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path !== '/mcp') return reply(res, 404, 'Not found.');
    if (!authorized(req)) return reply(res, 401, 'Missing or wrong token.', { 'WWW-Authenticate': 'Bearer' });
    // sem estado: não há fluxo SSE (GET) nem sessão para encerrar (DELETE)
    if (req.method !== 'POST') return reply(res, 405, 'Method not allowed.', { Allow: 'POST' });

    const { Server } = sdkServer();
    const { StreamableHTTPServerTransport } = sdkHttp();
    const { CallToolRequestSchema, ListToolsRequestSchema } = sdkTypes();
    const server = new Server(options.info, { capabilities: { tools: {} }, ...(options.instructions ? { instructions: options.instructions } : {}) });
    // o cliente desistiu (fechou a conexão) ou cancelou: a ferramenta para (cancela a consulta, não executa o que esperava aprovação)
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: options.tools() }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const out = await options.call(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>, AbortSignal.any([extra.signal, gone.signal]));
      return { content: [{ type: 'text' as const, text: out.text }], ...(out.isError ? { isError: true } : {}) };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };

  const http = createServer((req, res) => {
    handle(req, res).catch((e) => {
      options.onError?.(e);
      if (!res.headersSent) reply(res, 500, 'Internal error.');
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  const address = http.address();
  port = typeof address === 'object' && address ? address.port : options.port;
  return {
    port,
    url: mcpUrl(port),
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}
