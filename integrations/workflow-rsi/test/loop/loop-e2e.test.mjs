// Copyright (c) 2026 Workflow Controller Contributors
//
// Licensed under the MIT License (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://opensource.org/licenses/MIT
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// The local demo of test/loop, run as a test against a workflow-rsi checkout (WRSI_REPO; skipped without one), on a graph with Glacier's real shape: the tiling node, the node that
// writes the kernel subgraph file, `kernel-impl` as a `task_type: subgraph` node whose children carry the time, then the docs nodes.
// The stage budget on kernel-impl (45 minutes, judged once every child passed) is judged by the mock OpsBot, which reports
// budget.exceeded; RSI checks the total against its own node facts, pauses the Run and records F3. The overrun request goes through the
// request path: the scripted eval agent chooses the slice (the tiling node, the subgraph writer and kernel-impl), the base reproduces the
// overrun on it and the slice is frozen; the fix shortens the tiling node and the subgraph's run node; the candidate is timed on the frozen
// slice. After the merge RSI decides the rollback range from the merged graph and the stopped Run's node facts; the executor resets
// exactly that and reports it in the receipt.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setup, EVAL_AGENT_WRONG_SLICE, FIX_AGENT_OUTSIDE_SLICE, FIX_AGENT_SETTINGS } from './demo.mjs';
import { startFakeGitCode } from './fake-gitcode.mjs';
import { startMockOpsbot } from '../mock-opsbot.mjs';

const WRSI = process.env.WRSI_REPO ? resolve(process.env.WRSI_REPO) : null, skip = WRSI ? false : 'WRSI_REPO names no workflow-rsi checkout';
const { loopView } = WRSI ? await import(join(WRSI, 'lib', 'loop.mjs')) : {}, { serve } = WRSI ? await import(join(WRSI, 'lib', 'serve.mjs')) : {};

async function demo(t, opts = {}, mock = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wrsi-opsbot-demo-')));
  // the eval workspaces are read-only
  t.after(() => { if (process.env.OPSBOT_E2E_KEEP === '1') process.stderr.write(`kept ${dir}\n`); else { execFileSync('chmod', ['-R', 'u+w', dir]); rmSync(dir, { recursive: true, force: true }); } });
  // simulated time ×500: the subgraph's 90 minutes take 10.8 s
  const ops = await startMockOpsbot({ root: join(dir, 'opsbot'), tick_ms: 30_000, real_ms: 60, ...mock });
  const gc = await startFakeGitCode({ product: join(dir, 'product') });
  t.after(async () => { await ops.close(); await gc.close(); });
  const env0 = await setup(dir, { opsbotPort: Number(new URL(ops.url).port), gitcodePort: gc.port, ...opts });
  const env = { ...process.env, ...env0, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, OPSBOT_POLL_MS: '20' };
  const wie = args => new Promise((ok, fail) => execFile(join(dir, 'bin', 'wie'), args, { cwd: dir, env, maxBuffer: 64 << 20, timeout: 280_000 },
    (e, stdout, stderr) => { if (e) fail(new Error(`wie ${args.join(' ')} (${e.code}):\n${stderr}\n${stdout}`)); else { try { ok(JSON.parse(stdout)); } catch { fail(new Error(`not JSON:\n${stdout}\n${stderr}`)); } } }));
  Object.assign(process.env, { OPSBOT_URL: env.OPSBOT_URL, OPSBOT_POLL_MS: env.OPSBOT_POLL_MS, PATH: env.PATH });
  return { dir, ops, gc, env, wie, c: JSON.parse(readFileSync(env0.WIE_CONFIG, 'utf8')) };
}

test('stage budget, overrun request on a frozen slice, rollback range decided by RSI', { timeout: 600_000, skip }, async t => {
  const { dir, ops, gc, env, wie, c } = await demo(t);
  const { loop_id: id } = await wie(['loop', 'start', 'abs', 'baseline', '--loop-config', join(c.infra_root, '..', 'glacier.loop.json'), '--no-spawn']);
  const stepping = wie(['loop', 'step', id]);
  // while the Run runs, `wie loop watch` and the loop page read the product's live status, the subgraph children under their generator
  for (let i = 0; i < 400 && (await wie(['loop', 'status', id])).state.status !== 'RUNNING'; i++) await new Promise(r => setTimeout(r, 50));
  const watched = await new Promise((ok, fail) => execFile(join(dir, 'bin', 'wie'), ['loop', 'watch', id, '--once', '--json'], { cwd: dir, env, maxBuffer: 64 << 20 },
    (e, stdout, stderr) => (e ? fail(new Error(`wie loop watch: ${stderr}`)) : ok(stdout))));
  assert.ok(watched.split('\n').some(l => l.includes('"type":"live"')), `watch shows the live status:\n${watched.slice(0, 2000)}`);
  const running = await loopView(c, id);
  assert.equal(running.runs[0].live, true);
  assert.deepEqual(running.runs[0].nodes.slice(0, 4).map(n => n.node), ['design', 'write-tiling-ut', 'generate-kernel-subgraph', 'kernel-impl'], 'the declared graph in dependency order');
  assert.equal(running.runs[0].nodes.find(n => n.node === 'doc-gen').status, 'pending');
  const stepped = await stepping;
  let st = await wie(['loop', 'status', id]);
  const dump = () => st.events.map(e => `${e.type} ${JSON.stringify(e.payload).slice(0, 400)}`).join('\n');
  assert.equal(stepped.status, 'AWAITING_MERGE', dump());

  // the stage budget: the executor reported the kernel-impl stage total once its children passed; RSI's own facts agree
  const first = [...ops.runs.values()][0];
  assert.ok(first.events.some(e => e.event_type === 'budget_exceeded'), 'the executor reported the stage');
  assert.ok(first.events.some(e => e.event_type === 'graph_paused'), 'RSI paused the OpsBot Run');
  const stop = st.events.find(e => e.type === 'run.stopped').payload.stop;
  assert.deepEqual([stop.family, stop.signature, stop.generation], ['F3', 'budget:kernel-impl:passed', 0], dump());
  assert.deepEqual([stop.budget.stage, stop.budget.when, stop.budget.limit_ms, stop.budget.source, stop.budget.check.agrees], ['kernel-impl', 'passed', 2_700_000, 'executor', true]);
  assert.deepEqual(stop.budget.members, ['kernel-impl', 'kernel-impl:b1-gen', 'kernel-impl:b1-run']);
  assert.equal(stop.budget.active_ms, 5_400_000, 'the children carry the time; the generator only mounts the file');

  // the overrun request goes through the request path: the eval agent's slice, reproduced on the base and frozen before the fix
  assert.deepEqual(st.events.filter(e => e.type === 'diagnosis.completed').map(e => e.payload.decision), ['fix']);
  const opened = st.events.find(e => e.type === 'request.opened');
  assert.ok(opened, `the overrun request is a request: ${dump()}`);
  const frozen = st.events.find(e => e.type === 'overrun_slice.frozen')?.payload;
  assert.ok(frozen, dump());
  assert.deepEqual(frozen.nodes, ['write-tiling-ut', 'generate-kernel-subgraph', 'kernel-impl']);
  assert.deepEqual([frozen.stage, frozen.base.map(b => b.active_ms), frozen.median_ms], ['kernel-impl', [5_400_000], 5_400_000]);
  assert.ok(st.events.findIndex(e => e.type === 'overrun_slice.frozen') < st.events.findIndex(e => e.type === 'candidate.created'), 'frozen before the fix');
  const cand = st.events.find(e => e.type === 'candidate.created').payload;
  assert.ok(cand.scope.ok, JSON.stringify(cand.scope));
  const v = st.events.find(e => e.type === 'validation.completed').payload;
  assert.equal(v.passed, true, JSON.stringify(v));
  assert.deepEqual([v.overrun.stage, v.overrun.base_ms, v.overrun.candidate_ms], ['kernel-impl', 5_400_000, 1_800_000], JSON.stringify(v.overrun));
  // every slice Run was deleted after its facts were read
  const sliceRuns = ops.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/runs' && c.body.restore);
  assert.equal(sliceRuns.length, 2, 'base and candidate, k = 1');
  assert.equal(ops.calls.filter(c => c.method === 'DELETE').length, 2);
  assert.equal(gc.pr.created.length, 1);
  assert.match(gc.pr.pulls[11].body, /write-tiling-ut、generate-kernel-subgraph/u, 'the PR names the changed nodes the rollback starts from');
  // the main Run stays paused while the slices run: it resumes only after the rollback, once the PR is merged
  const resumeAt = () => ops.calls.findIndex(c => c.method === 'POST' && c.path.endsWith('/resume'));
  assert.equal(resumeAt(), -1, 'not resumed before the merge');

  // a person merges; RSI decides what to roll back, the executor resets exactly that, and RSI checks the receipt against its request
  assert.equal((await fetch(`${gc.url}/_demo/merge/11`, { method: 'POST' })).status, 200);
  await wie(['loop', 'tick', '--inline']);
  st = await wie(['loop', 'status', id]);
  assert.equal(st.state.status, 'SUCCEEDED', dump());
  assert.deepEqual(st.state.stops.map(x => x.family), ['F3', 'S0']);
  const second = st.events.filter(e => e.type === 'run.started')[1].payload.resume;
  assert.equal(second.action, 'rewind', JSON.stringify(second));
  assert.equal(second.nodes[0], 'write-tiling-ut', 'the range starts at the earliest changed node');
  for (const n of ['write-tiling-ut', 'generate-kernel-subgraph', 'kernel-impl', 'doc-gen']) assert.ok(second.nodes.includes(n), `${n} is in the range: ${JSON.stringify(second.nodes)}`);
  assert.equal(second.receipt.schema, 'wrsi.rewind-receipt/v1');
  assert.deepEqual(second.receipt.reset, second.nodes, 'the executor reset exactly the range RSI asked for');
  assert.deepEqual(second.receipt.discarded, ['kernel-impl:b1-gen', 'kernel-impl:b1-run']);
  const op = ops.calls.find(c => c.path.endsWith('/driver/op'));
  assert.deepEqual([op.body.args.nodes, op.body.args.checkpoint?.ref], [second.nodes, second.receipt.restored], 'the request carries the range and the checkpoint');
  assert.equal(ops.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/runs' && !c.body.restore).length, 1, 'the same OpsBot Run, no new one');
  assert.ok(resumeAt() > ops.calls.findIndex(c => c.path.endsWith('/driver/op')), 'resumed after the rollback');
  assert.equal(first.status, 'completed');

  // the loop page: the stage and its children, over in the first Run, inside the budget in the second
  const srv = await serve({ ...c, server: { ...c.server, port: 0 } });
  t.after(() => srv.close());
  const view = await (await fetch(`http://127.0.0.1:${srv.port}/api/loops/${id}`, { headers: { 'x-wrsi-key': srv.key } })).json();
  assert.deepEqual(view.runs.map(r => r.stages.map(x => [x.stage, x.active_ms, x.over])), [[['kernel-impl', 5_400_000, true]], [['kernel-impl', 1_800_000, false]]]);
  assert.equal(view.runs[0].nodes.find(n => n.node === 'kernel-impl:b1-run').parent, 'kernel-impl');
  assert.deepEqual(view.runs[1].resume.receipt.discarded, ['kernel-impl:b1-gen', 'kernel-impl:b1-run']);
  assert.deepEqual(view.runs.map(r => r.stop.family), ['F3', 'S0']);
  assert.deepEqual([view.diagnosis.overrun, view.validation.overrun.stage, view.validation.overrun.base_ms, view.validation.overrun.candidate_ms], [true, 'kernel-impl', 5_400_000, 1_800_000]);
  assert.deepEqual([view.pr.number, view.pr.merged], [11, true]);
});

test('OpsBot as it is today (no checkpoints, restore, budgets or rollback): RSI judges the budget, the slice runs from the Run’s start, the merge runs from scratch', { timeout: 600_000, skip }, async t => {
  const { ops, gc, wie, c } = await demo(t, {}, { checkpoints: false, restore: 'ignore', budgets: false, rollback: false });
  const { loop_id: id } = await wie(['loop', 'start', 'abs', 'baseline', '--loop-config', join(c.infra_root, '..', 'glacier.loop.json'), '--no-spawn']);
  const stepped = await wie(['loop', 'step', id]);
  let st = await wie(['loop', 'status', id]);
  const dump = () => st.events.map(e => `${e.type} ${JSON.stringify(e.payload).slice(0, 400)}`).join('\n');
  assert.equal(stepped.status, 'AWAITING_MERGE', dump());
  const first = [...ops.runs.values()][0];
  assert.ok(!first.events.some(e => e.event_type === 'budget_exceeded'), 'the executor reports no stage');
  const stop = st.events.find(e => e.type === 'run.stopped').payload.stop;
  assert.deepEqual([stop.family, stop.budget.stage, stop.budget.source, stop.budget.active_ms], ['F3', 'kernel-impl', 'rsi', 5_400_000], dump());
  // the slice starts where the Run started: what the chosen nodes depend on runs again in a clone of the prepared source, untimed
  const frozen = st.events.find(e => e.type === 'overrun_slice.frozen')?.payload;
  assert.ok(frozen, dump());
  const sliceRuns = ops.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/runs' && /slices/u.test(String(c.body.work_dir)));
  assert.equal(sliceRuns.length, 2, 'base and candidate, k = 1');
  assert.ok(sliceRuns.every(c => !('restore' in c.body)), 'nothing to restore');
  const ran = [...ops.deleted.values()].map(r => r.nodes.filter(n => !n.id.includes(':')).map(n => n.id));
  assert.deepEqual(ran, [['design', ...frozen.nodes], ['design', ...frozen.nodes]], 'the node the slice depends on ran first; nothing after kernel-impl');
  const v = st.events.find(e => e.type === 'validation.completed').payload;
  assert.equal(v.passed, true, JSON.stringify(v));
  assert.deepEqual([v.overrun.base_ms, v.overrun.candidate_ms], [5_400_000, 1_800_000], 'only the stage is timed; the prefix is not');
  assert.equal(gc.pr.created.length, 1);
  // after the merge the executor cannot roll back: a new Run from scratch on the merged graph
  assert.equal((await fetch(`${gc.url}/_demo/merge/11`, { method: 'POST' })).status, 200);
  await wie(['loop', 'tick', '--inline']);
  st = await wie(['loop', 'status', id]);
  assert.equal(st.state.status, 'SUCCEEDED', dump());
  const second = st.events.filter(e => e.type === 'run.started')[1].payload.resume;
  assert.notEqual(second.action, 'rewind', JSON.stringify(second));
  // the base Run, paused at the stop, is not left behind: the product stops it (control@1 stop)
  const base = [...ops.runs.values()][0];
  assert.ok(ops.calls.some(c => c.method === 'POST' && c.path === `/api/v1/runs/${base.id}/stop`), 'the base Run was stopped');
  assert.equal(base.status, 'stopped');
});

test('an overrun candidate that changes a node outside the frozen slice is out of scope and counts an attempt', { timeout: 600_000, skip }, async t => {
  const { wie, c } = await demo(t, { fixAgent: FIX_AGENT_OUTSIDE_SLICE });
  const { loop_id: id } = await wie(['loop', 'start', 'abs', 'baseline', '--loop-config', join(c.infra_root, '..', 'glacier.loop.json'), '--no-spawn']);
  await wie(['loop', 'step', id]);
  const st = await wie(['loop', 'status', id]);
  const cand = st.events.find(e => e.type === 'candidate.created')?.payload;
  assert.ok(cand, st.events.map(e => e.type).join(' '));
  assert.equal(cand.scope.ok, false);
  assert.ok(cand.scope.problems.includes('doc-gen is outside the frozen slice'), JSON.stringify(cand.scope));
  assert.ok(!st.events.some(e => e.type === 'validation.completed' && e.payload.passed), 'not validated as a pass');
  assert.ok(!st.events.some(e => e.type === 'pr.opened'), 'no PR');
  assert.notEqual(st.state.status, 'AWAITING_MERGE');
});

test('an overrun candidate that changes only the graph’s own settings (max_parallel) is out of scope: they act on every node', { timeout: 600_000, skip }, async t => {
  const { wie, c } = await demo(t, { fixAgent: FIX_AGENT_SETTINGS });
  const { loop_id: id } = await wie(['loop', 'start', 'abs', 'baseline', '--loop-config', join(c.infra_root, '..', 'glacier.loop.json'), '--no-spawn']);
  await wie(['loop', 'step', id]);
  const st = await wie(['loop', 'status', id]);
  const cand = st.events.find(e => e.type === 'candidate.created')?.payload;
  assert.ok(cand, st.events.map(e => e.type).join(' '));
  assert.equal(cand.scope.ok, false);
  assert.ok(cand.scope.problems.includes("the graph's own settings changed: they act on every node, outside the frozen slice"), JSON.stringify(cand.scope));
  assert.ok(!st.events.some(e => e.type === 'pr.opened'), 'no PR');
});

test('a slice the base does not reproduce the overrun on is not frozen: back to the eval agent, and no fix without a frozen slice', { timeout: 600_000, skip }, async t => {
  const { wie, c } = await demo(t, { evalAgent: EVAL_AGENT_WRONG_SLICE });
  const { loop_id: id } = await wie(['loop', 'start', 'abs', 'baseline', '--loop-config', join(c.infra_root, '..', 'glacier.loop.json'), '--no-spawn']);
  await wie(['loop', 'step', id]);
  const st = await wie(['loop', 'status', id]);
  const failed = st.events.filter(e => e.type === 'overrun_slice.failed').map(e => e.payload);
  assert.equal(failed.length, 2, `one per eval attempt (validate.overrun.attempts = 2): ${st.events.map(e => e.type).join(' ')}`);
  assert.match(failed[0].reasons.join('; '), /the base did not reproduce the kernel-impl overrun/u);
  assert.equal(st.events.find(e => e.type === 'request.closed')?.payload.outcome, 'eval-failed', 'without a frozen slice there is no acceptance to fix against');
  assert.ok(!st.events.some(e => e.type === 'overrun_slice.frozen'));
  assert.ok(!st.events.some(e => e.type === 'candidate.created'), 'the fix waits for a frozen slice');
});
