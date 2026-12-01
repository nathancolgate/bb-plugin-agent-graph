import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, { type Graph, type GraphNode } from "../server.ts";
import { cardAction } from "../shared.ts";

test("both graph scopes follow active workflow calls while the origin is idle", async (t) => {
  const parent = makeThreadResponse({ id: "thr_parent", status: "idle", updatedAt: 900 });
  const origin = { ...parent, id: "thr_origin", parentThreadId: parent.id };
  const old = { ...parent, id: "thr_old", updatedAt: -24 * 3_600_000 };
  const queued = {
    id: "call_2", label: "Review", status: "queued", childThreadId: null as string | null,
    startedAt: null, finishedAt: null,
  };
  const working = {
    ...queued, id: "call_1", label: "Inspect", status: "running",
    childThreadId: "thr_worker", startedAt: 100,
  };
  const run = {
    id: "run_1", name: "Review workflow", status: "running", currentPhase: "Inspect",
    description: "Inspect and review", startedAt: 90, finishedAt: null,
    phases: [
      { title: "Review", calls: [
        { ...working, id: "approved", status: "succeeded" },
        { ...working, id: "cancelled", status: "cancelled" },
      ] },
      { title: "Revise", calls: [{ ...working, id: "failed", status: "failed" }] },
      { title: "Inspect", calls: [working] },
      { title: "Publish", calls: [] },
    ],
    unphasedCalls: [queued, working], // A repeated call keeps its phase membership.
  };
  let runs = [run];
  const lookups: string[] = [];
  const { bb, harness } = createFakePluginHost({
    sdk: {
      subscribe: () => () => {},
      threads: {
        get: () => origin,
        list: (args) => args?.parentThreadId ? [] : [parent, origin, old],
        timeline: () => ({ rows: [] }),
      },
      projects: { list: () => [] },
      plugins: {
        callRpc: ({ pluginId, method, input, outputSchema }) => {
          assert.equal(pluginId, "workflows");
          assert.equal(method, "workflowActiveRuns");
          const { threadId } = input as { threadId: string };
          lookups.push(threadId);
          return outputSchema.parse({ runs: threadId === origin.id ? runs : [] });
        },
      },
    },
  });
  t.after(() => harness.dispose());
  await plugin(bb);
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  async function snapshot(threadId: string | null = origin.id) {
    t.mock.timers.tick(1000); // Past the graph's 750 ms build cache.
    const graph = await harness.callRpc("graph", { threadId }) as Graph;
    return graph.nodes;
  }

  const first = await snapshot();
  const workflow = first.find(node => node.kind === "workflow");
  assert.ok(workflow, "expected the active workflow under the idle origin");
  assert.equal(workflow.parentId, origin.id);
  assert.equal(workflow.status, "running");
  const children = (nodes: GraphNode[], id: string) => nodes.filter(node => node.parentId === id);
  const groups = children(first, workflow.id);
  assert.deepEqual(groups.map(node => [node.kind, node.label, node.sublabel, node.status]), [
    ["phase", "Review", "2/2", "interrupted"],
    ["phase", "Revise", "1/1", "error"],
    ["phase", "Inspect", "0/1", "running"],
    ["phase", "Publish", "not started", "idle"],
    ["agent", "Review", null, "queued"],
  ]);
  const callId = (id: string) => `${workflow.id}:call:${id}`;
  assert.deepEqual(
    groups.map(group => children(first, group.id).map(node => node.id)),
    [[callId("approved"), callId("cancelled")], [callId("failed")], [callId("call_1")], [], []],
  );
  const inspector = children(first, groups[2]!.id)[0]!;
  assert.equal(inspector.threadId, working.childThreadId);
  assert.equal(inspector.openThreadOnSelect, true);
  const unphased = groups[4]!;
  assert.equal(unphased.threadId, null);
  assert.equal(unphased.openThreadOnSelect, false);
  const workflowNodes = (nodes: GraphNode[]) => nodes.filter(node =>
    node.kind === "workflow" || node.kind === "phase" || node.kind === "agent");

  lookups.length = 0;
  const overview = await snapshot(null);
  assert.equal(overview.find(node => node.id === origin.id)?.parentId, parent.id);
  assert.deepEqual(workflowNodes(overview), workflowNodes(first));
  for (const nodes of [first, overview]) {
    for (const node of workflowNodes(nodes)) {
      const childCount = children(nodes, node.id).length;
      if (node.kind === "agent") {
        assert.equal(cardAction(node, childCount, true), node.threadId ? "open" : "details");
      } else {
        assert.equal(node.threadId, null, "run and phase headers have no chat destination");
        assert.equal(cardAction(node, childCount, true), childCount ? "toggle" : "details");
      }
    }
  }
  assert.deepEqual(lookups.sort(), [origin.id, parent.id].sort());

  working.status = "succeeded";
  queued.status = "running";
  queued.childThreadId = "thr_reviewer";
  const updated = await snapshot();
  assert.equal(updated.find(node => node.id === inspector.id)?.status, "done");
  const currentPhase = updated.find(node => node.id === groups[2]!.id);
  assert.equal(currentPhase?.status, "running"); // Current even after its only call finishes.
  assert.equal(currentPhase.sublabel, "1/1");
  const reviewer = updated.find(node => node.id === unphased.id);
  assert.equal(reviewer?.status, "running");
  assert.equal(reviewer.threadId, "thr_reviewer");
  assert.equal(reviewer.openThreadOnSelect, true);

  assert.deepEqual((await snapshot(null)).find(node => node.id === reviewer.id), reviewer);

  // A run with no declared phases has the same worker IDs, directly under the run.
  runs = [{ ...run, phases: [], unphasedCalls: [working, queued] }];
  for (const scope of [origin.id, null]) {
    const flat = children(await snapshot(scope), workflow.id);
    assert.deepEqual(flat.map(node => node.id), [inspector.id, unphased.id]);
  }

  runs = [];
  assert.deepEqual((await snapshot()).map(node => node.id), [origin.id]);
  assert.ok(!(await snapshot(null)).some(node => node.kind === "workflow" || node.kind === "agent"));
  harness.sdk.stub("plugins.callRpc", () => {
    throw new Error("Workflows disabled");
  });
  assert.deepEqual((await snapshot()).map(node => node.id), [origin.id]);
});

test("ordinary graph cards retain their hierarchy, details and thread targets in both scopes", async (t) => {
  const thread = makeThreadResponse({ id: "thr_origin", status: "idle", updatedAt: Date.now() });
  const timeline = [
    { kind: "conversation", role: "user", text: "/openspec-loop" },
    { kind: "turn", turnId: "t1", status: "completed", children: [
      { kind: "work", id: "poll", workKind: "command", command: "bb workflows status" },
      { kind: "work", id: "delegate", workKind: "delegation", description: "Inspect",
        childRef: "thr_provider", output: "Inspection complete", childRows: [
          { kind: "work", id: "read", workKind: "tool", toolName: "Read" },
        ] },
      { kind: "work", id: "flow", workKind: "workflow", workflowName: "Provider workflow",
        workflow: { agents: [{ index: 0, attempt: 1, label: "Provider worker" }] } },
    ] },
    { kind: "conversation", role: "assistant", turnId: "t1", text: "Done" },
  ];
  const { bb, harness } = createFakePluginHost({ sdk: {
    subscribe: () => () => {},
    threads: {
      get: () => thread, list: args => args?.parentThreadId ? [] : [thread],
      timeline: () => ({ rows: timeline }),
    },
    projects: { list: () => [] },
    plugins: { callRpc: () => ({ runs: [] }) },
  } });
  t.after(() => harness.dispose());
  await plugin(bb);
  for (const scope of [thread.id, null]) {
    const { nodes } = await harness.callRpc("graph", { threadId: scope }) as Graph;
    const project = "project:" + thread.projectId;
    const turn = thread.id + ":turn:t1";
    const delegate = thread.id + ":delegate";
    const flow = thread.id + ":flow";
    assert.deepEqual(nodes.map(n => [n.kind, n.id, n.parentId, n.threadId]), [
      ...(scope ? [] : [["root", "root", null, null], ["project", project, "root", null]]),
      ["thread", thread.id, scope ? null : project, thread.id],
      ["turn", turn, thread.id, thread.id],
      ["tool", thread.id + ":poll", turn, thread.id],
      ["subagent", delegate, turn, thread.id],
      ["tool", thread.id + ":read", delegate, thread.id],
      ["workflow", flow, turn, thread.id],
      ["agent", flow + ":agent:0:1", flow, thread.id],
    ]);
    for (const node of nodes) {
      assert.equal(cardAction(node, nodes.filter(n => n.parentId === node.id).length, true), "details");
    }
    const turnNode = nodes.find(n => n.id === turn)!;
    assert.deepEqual([turnNode.input, turnNode.output], ["/openspec-loop", "Done"]);
    const subagent = nodes.find(n => n.id === delegate)!;
    assert.deepEqual([subagent.output, subagent.meta.thread], ["Inspection complete", "thr_provider"]);
  }
});
