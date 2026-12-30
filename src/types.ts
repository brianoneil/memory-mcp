export interface Env {
  DB: D1Database;
  API_KEY: string;
  AI: Ai;
  /** Set only when the public address differs from the request, as in wrangler dev with a custom-domain route. */
  PUBLIC_ORIGIN?: string;
  /** Absent when the hub is not bound: the dashboard then falls back to polling */
  LIVE?: DurableObjectNamespace;
}

export type MemoryClass = 'long_term' | 'working_state';
export const SCOPES = ['shared', 'project', 'agent', 'session'] as const;
export type Scope = (typeof SCOPES)[number];
export const SOURCES = ['user_stated', 'observed', 'inferred', 'unknown'] as const;
export type Source = (typeof SOURCES)[number] | 'consolidated';

export interface Memory {
  id: string;
  agent_id: string;
  content: string;
  summary: string;
  /** The words it came from, or empty. */
  exchange: string;
  tags: string[];
  importance: number;
  memory_class: MemoryClass;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
  scope: Scope;
  scope_id: string;
  source: Source;
  valid_from: number | null;
  superseded_by: string | null;
  superseded_at: number | null;
}

export type MemoryRow = Omit<Memory, 'tags' | 'metadata'> & { tags: string; metadata: string };

export function rowToMemory(row: MemoryRow): Memory {
  return {
    ...row,
    tags: JSON.parse(row.tags) as string[],
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
  };
}

/** Who is asking. Every read and write is checked against this. */
export interface Viewer {
  agent_id: string;
  admin: boolean;
  can_share: boolean;
  project?: string;
  session_id?: string;
}

/** A problem the caller can fix; its message is safe to return. */
export class UserError extends Error {}
