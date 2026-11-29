import type { CallToolResult, GetPromptResult, ToolAnnotations } from '@modelcontextprotocol/server';

export interface Principal {
  issuer?: string;
  tenant: string;
  subject: string;
  scopes: readonly string[];
  entitlements: readonly string[];
}

export interface StateAdapter {
  execute(partition: string, action: string, payload?: unknown): Promise<unknown>;
}

export interface TransactionStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean | void>;
}

export type StateReducer = (
  storage: TransactionStorage, action: string, payload?: unknown, now?: number,
) => Promise<unknown>;

export interface ToolContext<Env = unknown> {
  principal: Readonly<Principal>;
  namespace: string;
  sessionId?: string;
  signal: AbortSignal;
  env: Env;
  state: {
    execute(partition: string, action: `job.${string}`, payload?: unknown): Promise<unknown>;
  };
  progress(event: { progress: number; total?: number; message?: string }): void;
}

export type ToolSchema = { type: 'object' } & Record<string, unknown>;

interface ScopedEntry {
  name: string;
  title?: string;
  description?: string;
  scope?: string | readonly string[];
  entitlement?: string;
  meta?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** Pair compiler-checked argument and result shapes with the wire schemas validated at runtime. */
export type ToolContract<Args extends object, Output extends object, Env = unknown> = ScopedEntry & {
  inputSchema: ToolSchema;
  outputSchema?: ToolSchema;
  annotations?: ToolAnnotations;
  run(args: Args, context: ToolContext<Env>): Output | CallToolResult | Promise<Output | CallToolResult>;
};

type ResourceContent = { uri: string; mimeType?: string; _meta?: Record<string, unknown> } & (
  { text: string } | { blob: string }
);

export interface ResourceContract<Env = unknown> extends ScopedEntry {
  uri: string;
  mimeType: string;
  read(context: ToolContext<Env>): string | ResourceContent[] | { contents: ResourceContent[] }
    | Promise<string | ResourceContent[] | { contents: ResourceContent[] }>;
}

export interface PromptContract<Env = unknown> extends ScopedEntry {
  arguments?: readonly { name: string; description?: string; required?: boolean }[];
  inputSchema?: ToolSchema;
  get(args: Record<string, string>, context: ToolContext<Env>): GetPromptResult | Promise<GetPromptResult>;
}

export interface AuditEvent {
  method: 'tools/call' | 'resources/read' | 'prompts/get';
  target: string;
  outcome: 'ok' | 'error' | 'denied';
  actor: string;
}

export interface ServerOptions<Env = unknown> {
  tools?: readonly ToolContract<never, object, Env>[];
  resources?: readonly ResourceContract<Env>[];
  prompts?: readonly PromptContract<Env>[];
  state: StateAdapter;
  authenticate(request: Request, env?: Env): Principal | null | Promise<Principal | null>;
  resource?: string;
  issuer?: string;
  path?: string;
  initialScopes?: readonly string[];
  allowedOrigins?: readonly string[];
  useLegacySessions?: boolean;
  rateLimit?: number;
  rateWindowMs?: number;
  appSupport?: boolean;
  onAudit?(event: AuditEvent): void | Promise<void>;
}

export const applyStateAction: StateReducer;

export class FoundryState implements StateAdapter {
  constructor(options?: { applyAction?: StateReducer; now?: () => number });
  execute(partition: string, action: string, payload?: unknown): Promise<unknown>;
}

export function createFoundryServer<Env = unknown>(options: ServerOptions<Env>): (
  request: Request, env?: Env,
) => Promise<Response>;
