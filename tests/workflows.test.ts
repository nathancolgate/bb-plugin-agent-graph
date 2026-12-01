import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, { type Graph } from "../server.ts";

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
    phases: [{ title: "Inspect", calls: [working] }], unphasedCalls: [queued],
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
  const calls = first.filter(node => node.parentId === workflow.id);
  assert.deepEqual(calls.map(node => [node.kind, node.label, node.status, node.threadId]), [
    ["agent", "Inspect", "running", "thr_worker"],
    ["agent", "Review", "queued", null],
  ]);

  assert.equal(calls[0]!.openThreadOnSelect, true);
  assert.equal(calls[1]!.openThreadOnSelect, false);

  lookups.length = 0;
  const overview = await snapshot(null);
  assert.equal(overview.find(node => node.id === origin.id)?.parentId, parent.id);
  assert.deepEqual(
    overview.filter(node => node.kind === "workflow" || node.kind === "agent"),
    [workflow, ...calls],
  );
  assert.deepEqual(lookups.sort(), [origin.id, parent.id].sort());

  working.status = "succeeded";
  queued.status = "running";
  queued.childThreadId = "thr_reviewer";
  const updated = await snapshot();
  assert.equal(updated.find(node => node.id === calls[0]!.id)?.status, "done");
  const reviewer = updated.find(node => node.id === calls[1]!.id);
  assert.equal(reviewer?.status, "running");
  assert.equal(reviewer.threadId, "thr_reviewer");
  assert.equal(reviewer.openThreadOnSelect, true);

  assert.deepEqual((await snapshot(null)).find(node => node.id === reviewer.id), reviewer);

  runs = [];
  assert.deepEqual((await snapshot()).map(node => node.id), [origin.id]);
  assert.ok(!(await snapshot(null)).some(node => node.kind === "workflow" || node.kind === "agent"));
  harness.sdk.stub("plugins.callRpc", () => {
    throw new Error("Workflows disabled");
  });
  assert.deepEqual((await snapshot()).map(node => node.id), [origin.id]);
});
