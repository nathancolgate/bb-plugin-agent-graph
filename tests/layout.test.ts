import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphNode } from "../server.ts";
import {
  defaultCollapsed,
  filterActive,
  FOLD_AFTER,
  FOLD_SUFFIX,
  layoutGraph,
  UNFOLD_SUFFIX,
} from "../layout.ts";

function node(id: string, parentId: string | null, extra: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    parentId,
    kind: "tool",
    label: id,
    sublabel: null,
    status: "done",
    threadId: "thr",
    startedAt: null,
    completedAt: null,
    input: null,
    output: null,
    meta: {},
    ...extra,
  };
}

test("centers a parent on its children, left to right", () => {
  const layout = layoutGraph(
    [node("root", null, { kind: "root" }), node("a", "root"), node("b", "root")],
    new Map(),
  );
  const [root, a, b] = layout.nodes;
  assert.equal(root!.x, 0);
  assert.ok(a!.x > root!.x);
  assert.equal(root!.y, (a!.y + b!.y) / 2);
  assert.equal(layout.edges.length, 2);
});

test("folds older tool calls into one expandable node", () => {
  const tools = Array.from({ length: FOLD_AFTER + 5 }, (_, i) => node(`t${i}`, "turn"));
  const nodes = [node("turn", null, { kind: "turn", status: "running" }), ...tools];
  const folded = layoutGraph(nodes, new Map());
  const placeholder = folded.nodes.find((item) => item.node.id === `turn${FOLD_SUFFIX}`);
  assert.ok(placeholder);
  assert.equal(placeholder.node.label, "+5 earlier steps");
  assert.equal(folded.nodes.length, 1 + FOLD_AFTER + 1);

  const unfolded = layoutGraph(nodes, new Map([[`turn${UNFOLD_SUFFIX}`, true]]));
  assert.equal(unfolded.nodes.length, nodes.length);
});

test("collapses finished turns except the newest, never active ones", () => {
  const t1 = node("t1", "thr", { kind: "turn" });
  const t2 = node("t2", "thr", { kind: "turn" });
  assert.equal(defaultCollapsed(t1, [t1, t2], 3), true);
  assert.equal(defaultCollapsed(t2, [t1, t2], 3), false);
  assert.equal(defaultCollapsed({ ...t1, status: "running" }, [t1, t2], 3), false);
  assert.equal(defaultCollapsed(t1, [t1, t2], 0), false);
});

test("active-only keeps running work and its ancestors", () => {
  const kept = filterActive([
    node("root", null, { kind: "root" }),
    node("idle", "root"),
    node("busy", "root", { kind: "thread" }),
    node("tool", "busy", { status: "running" }),
  ]);
  assert.deepEqual(kept.map((n) => n.id), ["root", "busy", "tool"]);
});

test("phase defaults follow activity and explicit choices survive refreshed nodes", () => {
  const phase = node("run:phase:Review", "run", { kind: "phase" });
  const run = node("run", null, { kind: "workflow", status: "running" });
  const worker = node("call", phase.id, { kind: "agent" });
  const visible = (status: GraphNode["status"], overrides = new Map<string, boolean>()) =>
    layoutGraph([run, { ...phase, status }, worker], overrides).nodes.some(item => item.node.id === worker.id);

  assert.equal(visible("done"), false);
  assert.equal(visible("interrupted"), false);
  assert.equal(visible("queued"), false);
  assert.equal(visible("running"), true);
  assert.equal(visible("error"), true);
  const overrides = new Map([[phase.id, false]]);
  assert.equal(visible("done", overrides), true);
  overrides.set(phase.id, true);
  assert.equal(visible("running", overrides), false);
  assert.equal(visible("error", overrides), false);
});

test("live connectors follow each active branch to its visible root", () => {
  function graph(originRunning: boolean) {
    return [
      node("root", null, { kind: "root", status: "running" }),
      node("project", "root", { kind: "project", status: originRunning ? "running" : "idle" }),
      node("origin", "project", { kind: "thread", status: originRunning ? "running" : "idle" }),
      node("turn", "origin", { kind: "turn", status: originRunning ? "running" : "done" }),
      node("tool", "turn"),
      node("run", "origin", { kind: "workflow", status: "running" }),
      node("review", "run", { kind: "phase" }),
      node("apply", "run", { kind: "phase", status: "running" }),
      node("worker", "apply", { kind: "agent", status: "running" }),
    ];
  }
  function liveEdges(nodes: GraphNode[], overrides = new Map<string, boolean>()) {
    return layoutGraph(nodes, overrides).edges
      .filter(edge => edge.activeStatus === "running").map(edge => edge.id).sort();
  }

  const workflowPath = ["root->project", "project->origin", "origin->run", "run->apply", "apply->worker"];
  const idleOrigin = graph(false);
  assert.deepEqual(liveEdges(idleOrigin), [...workflowPath].sort());
  assert.deepEqual(liveEdges(graph(true)), [...workflowPath, "origin->turn"].sort());
  assert.deepEqual(liveEdges(idleOrigin.slice(2)), workflowPath.slice(2).sort());
  assert.deepEqual(liveEdges(idleOrigin, new Map([["origin", true]])), workflowPath.slice(0, 2).sort());
  assert.equal(idleOrigin.find(n => n.id === "origin")?.status, "idle");

  // A finished workflow disappears on refresh. Activity on the root itself
  // must never light an unrelated project, origin or completed turn below it.
  assert.deepEqual(liveEdges(idleOrigin.slice(0, 5)), []);
});

test("shared connectors inherit a consistent color while active cards keep their own", () => {
  const nodes = [
    node("project", null), node("idle", "project", { status: "idle" }),
    node("queued", "idle", { status: "queued" }),
    node("waiting", "idle", { status: "waiting" }),
    node("running", "waiting", { status: "running" }),
  ];
  for (const snapshot of [nodes, [...nodes].reverse()]) {
    const { edges } = layoutGraph(snapshot, new Map([["waiting", true]]));
    const status = (id: string) => edges.find(edge => edge.to.node.id === id)?.activeStatus;
    assert.equal(status("idle"), "running");
    assert.equal(status("waiting"), "waiting");
    assert.equal(status("queued"), "queued");
  }
});
