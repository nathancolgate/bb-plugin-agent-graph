import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, { type Graph } from "../server.ts";

test("the single-thread graph follows active workflow calls while the origin is idle", async (t) => {
  const origin = makeThreadResponse({ id: "thr_origin", status: "idle" });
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
  const { bb, harness } = createFakePluginHost({
    sdk: {
      subscribe: () => () => {},
      threads: { get: () => origin, list: () => [], timeline: () => ({ rows: [] }) },
      projects: { list: () => [] },
      plugins: {
        callRpc: ({ pluginId, method, input, outputSchema }) => {
          assert.equal(pluginId, "workflows");
          assert.equal(method, "workflowActiveRuns");
          assert.deepEqual(input, { threadId: origin.id });
          return outputSchema.parse({ runs });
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
  await snapshot(null);
  assert.equal(harness.sdk.callsTo("plugins.callRpc").length, 0);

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

  working.status = "succeeded";
  queued.status = "running";
  queued.childThreadId = "thr_reviewer";
  const updated = await snapshot();
  assert.equal(updated.find(node => node.id === calls[0]!.id)?.status, "done");
  const reviewer = updated.find(node => node.id === calls[1]!.id);
  assert.equal(reviewer?.status, "running");
  assert.equal(reviewer.threadId, "thr_reviewer");
  assert.equal(reviewer.openThreadOnSelect, true);

  runs = [];
  assert.deepEqual((await snapshot()).map(node => node.id), [origin.id]);
  harness.sdk.stub("plugins.callRpc", () => {
    throw new Error("Workflows disabled");
  });
  assert.deepEqual((await snapshot()).map(node => node.id), [origin.id]);
});
