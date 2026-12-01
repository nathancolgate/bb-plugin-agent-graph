// Values shared by the backend (server.ts) and the frontend (app.tsx,
// graph.tsx). Keep this file free of server-only imports: the frontend
// bundle includes it.

import type { Graph, GraphNode } from "./server";

export function cardAction(node: GraphNode, childCount: number, canOpenThread: boolean) {
  if (node.bbWorkflowGroup && childCount > 0) return "toggle";
  if (node.openThreadOnSelect && node.threadId && canOpenThread) return "open";
  return "details";
}

/** Realtime channel the server publishes on when the graph may have changed. */
export const GRAPH_CHANGED = "graph-changed";

export interface GraphChangedPayload {
  /** Threads that changed; empty means "anything may have changed". */
  threadIds: string[];
}

/** A newly attached worker's first event carries an ID the previous graph cannot know. */
export function graphIncludesChange(graph: Graph, threadIds?: string[]) {
  if (!threadIds?.length) return true;
  const changed = new Set(threadIds);
  return graph.nodes.some(node =>
    (node.threadId !== null && changed.has(node.threadId)) ||
    (node.openThreadOnSelect === false && node.threadId === null &&
      (node.status === "queued" || node.status === "running")),
  );
}

export function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private mode); the choice just won't stick.
  }
}
