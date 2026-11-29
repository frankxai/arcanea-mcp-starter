import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  classifyInboundRequest,
  createMcpHandler,
  fromJsonSchema,
} from '@modelcontextprotocol/server';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { bearerChallenge, protectedResourceMetadata, resourceMetadataUrl } from './auth.mjs';
export { applyStateAction, FoundryState } from './state.mjs';

const schemaValidator = new CfWorkerJsonSchemaValidator();
const objectSchema = { type: 'object', additionalProperties: false };
const sessionIdPattern = /^[a-z0-9-]{36}$/;
const sessionTtlMs = 30 * 60 * 1000;
const bytesLimit = 128 * 1024;
const discoveryPath = '/.well-known/oauth-protected-resource';
const serverInfo = { name: 'mcp-app-foundry', title: 'MCP App Foundry', version: '0.1.0' };
const methodTarget = {
  'tools/call': ['tools', 'name'],
  'resources/read': ['resources', 'uri'],
  'prompts/get': ['prompts', 'name'],
};

function rpcError(code, message, id = null) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toToolResult(result) {
  if (Array.isArray(result?.content)) return result;
  return {
    content: [{ type: 'text', text: JSON.stringify(result) ?? '' }],
    structuredContent: result,
  };
}

function lookup(items, key) {
  const entries = new Map();
  for (const item of [...items].sort((left, right) => left[key].localeCompare(right[key], 'en'))) {
    if (entries.has(item[key])) throw new TypeError(`Duplicate MCP ${key}: ${item[key]}`);
    entries.set(item[key], item);
  }
  return entries;
}

function requiredScopes(item) {
  return Array.isArray(item.scope) ? item.scope : item.scope ? [item.scope] : [];
}

function decodedName(value) {
  if (!value?.startsWith('=?base64?') || !value.endsWith('?=')) return value;
  try {
    const bytes = Uint8Array.from(atob(value.slice(9, -2)), (character) => character.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function allowed(item, principal) {
  return requiredScopes(item).every((scope) => principal.scopes.includes(scope))
    && (!item.entitlement || principal.entitlements.includes(item.entitlement));
}

function promptSchema(args = []) {
  return {
    type: 'object',
    properties: Object.fromEntries(args.map(({ name, description }) => [name, { type: 'string', maxLength: 4000, description }])),
    required: args.filter((arg) => arg.required).map((arg) => arg.name),
    additionalProperties: false,
  };
}

function makeSdkFactory({ registry, principal, namespace, sessionId, state, audit, appSupport, runtimeEnv }) {
  const available = (entries) => [...entries.values()].filter((item) => allowed(item, principal));
  const tools = available(registry.tools);
  const resources = available(registry.resources);
  const prompts = available(registry.prompts);
  const scopedState = Object.freeze({
    execute(partition, action, payload) {
      if (partition !== namespace || !action.startsWith('job.')) throw new TypeError('Invalid tool state action');
      return state.execute(namespace, action, payload);
    },
  });
  return () => {
    const server = new McpServer(serverInfo, {
      jsonSchemaValidator: schemaValidator,
      capabilities: {
        ...(tools.length && { tools: { listChanged: false } }),
        ...(resources.length && { resources: { listChanged: false } }),
        ...(prompts.length && { prompts: { listChanged: false } }),
        ...(appSupport && resources.some(({ uri }) => uri.startsWith('ui://')) && {
          extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
        }),
      },
    });
    const toolContext = (ctx) => ({
      principal,
      namespace,
      sessionId,
      state: scopedState,
      env: runtimeEnv,
      signal: ctx.mcpReq.signal,
      progress({ progress, total, message }) {
        const progressToken = ctx.mcpReq._meta?.progressToken;
        if (progressToken === undefined || ctx.mcpReq.signal.aborted) return;
        void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress, total, message } }).catch(() => {});
      },
    });
    for (const tool of tools) {
      server.registerTool(tool.name, {
        title: tool.title,
        description: tool.description,
        inputSchema: fromJsonSchema(tool.inputSchema ?? objectSchema, schemaValidator),
        outputSchema: tool.outputSchema && fromJsonSchema(tool.outputSchema, schemaValidator),
        annotations: tool.annotations,
        _meta: tool.meta ?? tool._meta,
      }, async (args, ctx) => {
        let result;
        try {
          result = toToolResult(await (tool.run ?? tool.handler)(args, toolContext(ctx)));
          if (!result.isError && tool.outputSchema && !schemaValidator.getValidator(tool.outputSchema)(result.structuredContent).valid) {
            throw new TypeError('Tool returned data outside its output schema');
          }
        } catch {
          await audit('tools/call', tool.name, 'error');
          return { isError: true, content: [{ type: 'text', text: 'Tool execution failed.' }] };
        }
        await audit('tools/call', tool.name, result.isError ? 'error' : 'ok');
        return result;
      });
    }
    for (const resource of resources) {
      const meta = resource.meta ?? resource._meta;
      server.registerResource(resource.name, resource.uri, {
        title: resource.title,
        description: resource.description,
        mimeType: resource.mimeType,
        _meta: meta,
      }, async (_uri, ctx) => {
        let contents;
        try {
          const result = await resource.read(toolContext(ctx));
          contents = typeof result === 'string'
            ? [{ uri: resource.uri, text: result, mimeType: resource.mimeType, _meta: meta }]
            : Array.isArray(result) ? result : result.contents;
        } catch {
          await audit('resources/read', resource.uri, 'error');
          throw new Error('Resource read failed.');
        }
        await audit('resources/read', resource.uri, 'ok');
        return { contents };
      });
    }
    for (const prompt of prompts) {
      server.registerPrompt(prompt.name, {
        title: prompt.title,
        description: prompt.description,
        argsSchema: fromJsonSchema(prompt.inputSchema ?? promptSchema(prompt.arguments), schemaValidator),
        _meta: prompt.meta ?? prompt._meta,
      }, async (args, ctx) => {
        let result;
        try {
          result = await prompt.get(args, toolContext(ctx));
        } catch {
          await audit('prompts/get', prompt.name, 'error');
          throw new Error('Prompt execution failed.');
        }
        await audit('prompts/get', prompt.name, 'ok');
        return result;
      });
    }
    return server;
  };
}

async function readBody(request) {
  if (Number(request.headers.get('content-length')) > bytesLimit) return { oversize: true };
  const reader = request.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > bytesLimit) {
        void reader.cancel().catch(() => {});
        return { oversize: true };
      }
      text += decoder.decode(value, { stream: true });
    }
    return { parsedBody: JSON.parse(text + decoder.decode()) };
  } catch {
    return {};
  } finally {
    reader.releaseLock();
  }
}

function responseHeaders(response, additions) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(additions)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function principalFrom(info) {
  if (!info || typeof info.tenant !== 'string' || !info.tenant || typeof info.subject !== 'string' || !info.subject
    || !Array.isArray(info.scopes) || !Array.isArray(info.entitlements)) return null;
  return Object.freeze({ ...info, scopes: Object.freeze([...info.scopes]), entitlements: Object.freeze([...info.entitlements]) });
}

async function identityKey(...fields) {
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Creates dual-era MCP HTTP endpoint using the official TypeScript SDK. */
export function createFoundryServer({
  tools = [], resources = [], prompts = [], state, authenticate, resource, issuer,
  path = resource ? new URL(resource).pathname : '/mcp',
  initialScopes = [], allowedOrigins = [], useLegacySessions = true,
  rateLimit = 90, rateWindowMs = 60_000, appSupport = true, onAudit,
}) {
  if (!state || typeof authenticate !== 'function') throw new TypeError('A state adapter and authenticator are required');
  if (!Number.isSafeInteger(rateLimit) || rateLimit < 1 || !Number.isSafeInteger(rateWindowMs) || rateWindowMs < 1000) {
    throw new TypeError('Rate limit and window must be positive integers');
  }
  const registry = { tools: lookup(tools, 'name'), resources: lookup(resources, 'uri'), prompts: lookup(prompts, 'name') };
  const metadata = issuer ? protectedResourceMetadata({ resource, issuer, scopes: initialScopes }) : null;
  const metadataPath = metadata && new URL(resourceMetadataUrl(resource)).pathname;

  return async (request, runtimeEnv) => {
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== url.origin && !allowedOrigins.includes(origin)) {
      return Response.json(rpcError(-32000, 'Origin is not permitted.'), { status: 403 });
    }
    const cors = origin === null ? {} : {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate, Retry-After',
      Vary: 'Origin',
    };
    const finalize = (response, extra = {}) => responseHeaders(response, { ...cors, 'Cache-Control': 'no-store', ...extra });
    const metadataRequest = metadata && (url.pathname === metadataPath || url.pathname === discoveryPath);
    if (url.pathname !== path && !metadataRequest) return finalize(new Response('Not found.', { status: 404 }));
    if (request.method === 'OPTIONS') {
      return finalize(new Response(null, { status: 204 }), {
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name',
      });
    }
    if (metadataRequest) {
      return finalize(request.method === 'GET'
        ? Response.json(metadata)
        : new Response(null, { status: 405, headers: { Allow: 'GET, OPTIONS' } }));
    }
    if (!['GET', 'POST', 'DELETE'].includes(request.method)) {
      return finalize(new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS, DELETE' } }));
    }
    if (url.searchParams.has('access_token')) return finalize(Response.json(rpcError(-32600, 'Use the Authorization header.'), { status: 400 }));
    const challenge = (status, scope, error) => finalize(Response.json(
      rpcError(-32000, status === 401 ? 'Authorization required.' : 'Insufficient scope.'), { status },
    ), { 'WWW-Authenticate': bearerChallenge({ resource, issuer, scope, error }) });

    try {
      const principal = principalFrom(await authenticate(request, runtimeEnv));
      if (!principal) return challenge(401, initialScopes.join(' '), request.headers.has('authorization') ? 'invalid_token' : undefined);
      const namespace = `actor:${await identityKey(principal.issuer ?? issuer ?? '', principal.tenant, principal.subject)}`;
      const tenant = `tenant:${await identityKey(principal.issuer ?? issuer ?? '', principal.tenant)}`;
      const admission = await state.execute(namespace, 'usage.admit', { limit: rateLimit, windowMs: rateWindowMs });
      if (!admission.allowed) {
        return finalize(Response.json(rpcError(-32000, 'Rate limit exceeded.'), { status: 429 }), { 'Retry-After': String(admission.retryAfter) });
      }
      const audit = async (method, target, outcome) => {
        const event = { method, target, outcome, actor: namespace.slice(6) };
        await state.execute(tenant, 'usage.audit', event);
        await onAudit?.(event);
      };
      if (request.method === 'GET') return finalize(new Response(null, { status: 405, headers: { Allow: 'POST, DELETE, OPTIONS' } }));
      const providedId = request.headers.get('mcp-session-id');
      if (request.method === 'DELETE') {
        if (!useLegacySessions || !providedId || request.headers.get('mcp-protocol-version') === '2026-07-28') {
          return finalize(new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS' } }));
        }
        const deleted = sessionIdPattern.test(providedId) && await state.execute(namespace, 'session.delete', { id: providedId });
        return finalize(deleted ? new Response(null, { status: 204 }) : Response.json(rpcError(-32001, 'Session not found.'), { status: 404 }));
      }
      if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return finalize(Response.json(rpcError(-32600, 'Content-Type must be application/json.'), { status: 415 }));
      }
      const { parsedBody, oversize } = await readBody(request);
      if (oversize) return finalize(Response.json(rpcError(-32600, 'Request body is too large.'), { status: 413 }));
      if (parsedBody === undefined) return finalize(Response.json(rpcError(-32700, 'Invalid JSON.'), { status: 400 }));
      if (Array.isArray(parsedBody)) return finalize(Response.json(rpcError(-32600, 'A single JSON-RPC message is required.'), { status: 400 }));
      const classification = classifyInboundRequest({
        httpMethod: request.method,
        protocolVersionHeader: request.headers.get('mcp-protocol-version') ?? undefined,
        mcpMethodHeader: request.headers.get('mcp-method') ?? undefined,
        mcpNameHeader: request.headers.get('mcp-name') ?? undefined,
        body: parsedBody,
      });
      const legacy = classification.kind === 'legacy';
      const init = legacy && parsedBody?.method === 'initialize';
      let sessionId;
      if (legacy && useLegacySessions && !init) {
        if (!providedId) return finalize(Response.json(rpcError(-32000, 'Mcp-Session-Id is required.'), { status: 400 }));
        const session = sessionIdPattern.test(providedId) && await state.execute(namespace, 'session.read', { id: providedId });
        if (!session) return finalize(Response.json(rpcError(-32001, 'Session not found.'), { status: 404 }));
        if (request.headers.get('mcp-protocol-version') && request.headers.get('mcp-protocol-version') !== session.protocolVersion) {
          return finalize(Response.json(rpcError(-32022, 'Protocol version does not match session.'), { status: 400 }));
        }
        sessionId = providedId;
      }
      const method = parsedBody?.method;
      const address = typeof method === 'string' && Object.hasOwn(methodTarget, method) ? methodTarget[method] : undefined;
      const targetName = address && parsedBody?.params?.[address[1]];
      const target = address && registry[address[0]].get(targetName);
      const mirrored = legacy || (request.headers.has('mcp-protocol-version') && request.headers.has('mcp-method')
        && decodedName(request.headers.get('mcp-name')) === targetName);
      if (classification.kind !== 'reject' && mirrored && parsedBody?.jsonrpc === '2.0'
        && Object.hasOwn(parsedBody, 'id') && target && !allowed(target, principal)) {
        await audit(method, target.name ?? target.uri, 'denied');
        const missing = requiredScopes(target).filter((scope) => !principal.scopes.includes(scope));
        return missing.length
          ? challenge(403, missing.join(' '), 'insufficient_scope')
          : finalize(Response.json(rpcError(-32000, 'Entitlement required.', parsedBody.id), { status: 403 }));
      }
      if (classification.kind !== 'reject' && method === 'subscriptions/listen') {
        return finalize(Response.json(rpcError(-32601, 'Method not found.', parsedBody.id), { status: 404 }));
      }
      const factory = makeSdkFactory({ registry, principal, namespace, sessionId, state, audit, appSupport, runtimeEnv });
      const progress = parsedBody?.params?._meta?.progressToken;
      let response;
      if (legacy && progress === undefined) {
        const server = factory();
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        await server.connect(transport);
        try {
          response = await transport.handleRequest(request, { parsedBody });
        } finally {
          await server.close();
        }
      } else {
        response = await createMcpHandler(factory, { maxRequestBodySize: bytesLimit }).fetch(request, { parsedBody });
      }
      if (init && response.ok && useLegacySessions && response.headers.get('content-type')?.includes('application/json')) {
        const result = await response.clone().json();
        if (result.result?.protocolVersion) {
          const id = crypto.randomUUID();
          await state.execute(namespace, 'session.create', { id, expiresAt: Date.now() + sessionTtlMs, protocolVersion: result.result.protocolVersion });
          return finalize(response, { 'Mcp-Session-Id': id });
        }
      }
      return finalize(response);
    } catch {
      return finalize(Response.json(rpcError(-32603, 'MCP service is temporarily unavailable.'), { status: 503 }));
    }
  };
}
