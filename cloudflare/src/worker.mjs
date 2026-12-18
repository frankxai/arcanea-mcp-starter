import { DurableObject } from 'cloudflare:workers';
import { createOAuthAuthenticator } from './auth.mjs';
import { applyStateAction, createFoundryServer } from './runtime.mjs';

const tools = [{
  name: 'kit_status',
  description: 'Return the remote starter status and its release version.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: { status: { type: 'string' }, version: { type: 'string' } },
    required: ['status', 'version'],
    additionalProperties: false,
  },
  scope: 'kit:read',
  annotations: { readOnlyHint: true, openWorldHint: false },
  run() { return { status: 'ready', version: '0.1.0' }; },
}];

export class StarterState extends DurableObject {
  async execute(action, payload) {
    const now = Date.now();
    return this.ctx.storage.transaction((storage) => applyStateAction(storage, action, payload, now));
  }
}

const handlers = new WeakMap();

export default {
  fetch(request, env) {
    if (new URL(request.url).pathname === '/health') return Response.json({ service: 'remote-mcp-starter', status: 'ready' });
    if (!env.PUBLIC_ORIGIN || !env.OAUTH_ISSUER || !env.OAUTH_JWKS_URI) {
      return Response.json({ error: 'Configure the OAuth issuer and resource origin' }, { status: 503 });
    }
    let handler = handlers.get(env.STATE);
    if (!handler) {
      const resource = new URL('/mcp', env.PUBLIC_ORIGIN).href;
      handler = createFoundryServer({
        resource,
        issuer: env.OAUTH_ISSUER,
        initialScopes: ['kit:read'],
        tools,
        authenticate: createOAuthAuthenticator({ issuer: env.OAUTH_ISSUER, jwksUri: env.OAUTH_JWKS_URI, resource }),
        state: { execute: (partition, action, payload) => env.STATE.getByName(partition).execute(action, payload) },
      });
      handlers.set(env.STATE, handler);
    }
    return handler(request);
  },
};
