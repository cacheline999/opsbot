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

// spec FR-K08, AC-K09: wrsi-opsbot maps each product action onto OpsBot's /api/v1/runs — against a fake OpsBot with simulated time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGammaDocument, checkRunFacts, declaredIn, graphSettings, resumeNodes } from '@evolution/evaluation';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createAdapter, graphNodeFacts, graphNodes, main, opsbotNodeTimes } from '../lib/opsbot-adapter.mjs';
import { startMockOpsbot } from './mock-opsbot.mjs';

const GRAPH = [{ id: 'design', ms: 30_000 }, { id: 'kernel-impl', ms: 120_000 }, { id: 'fix-findings', ms: 20_000 }];
async function setup(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wrsi-opsbot-'));
  const fake = await startMockOpsbot({ nodes: GRAPH, root: join(root, 'opsbot'), ...opts });
  t.after(async () => { await fake.close(); rmSync(root, { recursive: true, force: true }); });
  const env = { ...process.env, OPSBOT_URL: fake.url, OPSBOT_POLL_MS: '20' };
  const cli = async (...argv) => { let out = '', err = ''; const code = await main(argv, { cwd: root, env, stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } }); return { code, out, err, last: out.trim() ? JSON.parse(out.trim().split('\n').at(-1)) : null }; };
  return { root, fake, env, cli, state: join(root, 'state') };
}
const until = async (f, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) { const v = await f(); if (v) return v; } throw new Error('timed out'); };

test('AC-K09 start creates a graph Run; status pages the events, maps the end and gives each node its active time; drive waits for the end', async t => {
  const s = await setup(t);
  const started = await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state);
  assert.equal(started.code, 0, started.err);
  assert.match(started.last.run_id, /^run_/u);
  const create = s.fake.calls.find(c => c.method === 'POST' && c.path === '/api/v1/runs');
  assert.deepEqual([create.body.format, create.body.program_path, create.body.work_dir], ['graph-yaml@1', join(s.root, 'op-develop.yaml'), join(s.root, 'case')]);
  const driven = await s.cli('drive', s.state);
  assert.equal(driven.code, 0, driven.err);
  const st = await s.cli('status', '--cursor', '0', s.state);
  assert.equal(st.last.status, 'completed');
  assert.ok(st.last.events.some(e => e.kind === 'run.ended' && e.status === 'completed'));
  assert.deepEqual(Object.fromEntries(Object.entries(st.last.nodes).map(([k, v]) => [k, [v.status, v.active_ms]])),
    { design: ['passed', 30_000], 'kernel-impl': ['passed', 120_000], 'fix-findings': ['passed', 20_000] });
  const again = await s.cli('status', '--cursor', st.last.cursor, s.state);
  assert.deepEqual(again.last.events, [], 'after its own cursor a reader gets no event twice');
  const other = await s.cli('status', '--cursor', '0', s.state);
  assert.equal(other.last.events.length, st.last.events.length, 'another reader from 0 gets them all again');
});

test('FR-K03 active time leaves out the time the Run was paused', () => {
  const ev = (event_type, timestamp, data = {}) => ({ event_type, timestamp, data });
  const nodes = opsbotNodeTimes([
    ev('node_history', '2026-11-24T10:00:00Z', { node_id: 'k', attempt: 1, status: 'running', started_at: '2026-11-24T10:00:00Z', gen: 0 }),
    ev('graph_paused', '2026-11-24T10:01:00Z'), ev('graph_resumed', '2026-11-24T10:11:00Z'),
    ev('node_history', '2026-11-24T10:12:00Z', { node_id: 'k', attempt: 1, status: 'passed', started_at: '2026-11-24T10:00:00Z', finished_at: '2026-11-24T10:12:00Z', gen: 0 }),
    ev('node_history', '2026-11-24T10:13:00Z', { node_id: 'r', attempt: 1, status: 'running', started_at: '2026-11-24T10:13:00Z', gen: 0 }),
    // a retry: OpsBot resets started_at and keeps the last finished_at on the running record
    ev('node_history', '2026-11-24T10:13:00Z', { node_id: 's', attempt: 1, status: 'failed', started_at: '2026-11-24T10:10:00Z', finished_at: '2026-11-24T10:12:00Z', gen: 0 }),
    ev('node_history', '2026-11-24T10:13:00Z', { node_id: 's', attempt: 2, status: 'running', started_at: '2026-11-24T10:13:00Z', finished_at: '2026-11-24T10:12:00Z', gen: 0 }),
    ev('node_history', '2026-11-24T10:14:00Z', { node_id: 'r', attempt: 1, status: 'running', started_at: '2026-11-24T10:14:00Z', gen: 1 }),
  ], Date.parse('2026-11-24T10:15:00Z'));
  assert.deepEqual(nodes.k, { status: 'passed', active_ms: 120_000, attempts: 1, generation: 0 });
  assert.deepEqual(nodes.r, { status: 'running', active_ms: 60_000, attempts: 1, generation: 1 }, 'only the latest generation counts');
  // attempt 1: 10:10～10:12 less the pause until 10:11 = 60 s; attempt 2 runs 10:13 to now (10:15) = 120 s, not to the stale finish time
  assert.equal(nodes.s.active_ms, 60_000 + 120_000);
});

test('FR-K07 the slice start is the checkpoint before the first attempt of the current generation; a retry or an older generation does not move it', () => {
  const ev = (timestamp, data) => ({ event_type: 'node_history', timestamp, data });
  const cp = ref => ({ kind: 'git', ref });
  const nodes = opsbotNodeTimes([
    ev('2026-11-24T10:00:00Z', { node_id: 't', attempt: 1, status: 'running', started_at: '2026-11-24T10:00:00Z', gen: 0, checkpoint: cp('t-0-1') }),
    ev('2026-11-24T10:01:00Z', { node_id: 't', attempt: 1, status: 'failed', started_at: '2026-11-24T10:00:00Z', finished_at: '2026-11-24T10:01:00Z', gen: 0, checkpoint: cp('t-0-1') }),
    ev('2026-11-24T10:02:00Z', { node_id: 't', attempt: 2, status: 'running', started_at: '2026-11-24T10:02:00Z', gen: 0, checkpoint: cp('t-0-2') }),
    ev('2026-11-24T10:03:00Z', { node_id: 't', attempt: 2, status: 'passed', started_at: '2026-11-24T10:02:00Z', finished_at: '2026-11-24T10:03:00Z', gen: 0, checkpoint: cp('t-0-2') }),
    ev('2026-11-24T10:00:00Z', { node_id: 'g', attempt: 1, status: 'passed', started_at: '2026-11-24T10:00:00Z', finished_at: '2026-11-24T10:01:00Z', gen: 0, checkpoint: cp('g-0-1') }),
    ev('2026-11-24T10:05:00Z', { node_id: 'g', attempt: 1, status: 'running', started_at: '2026-11-24T10:05:00Z', gen: 1, checkpoint: cp('g-1-1') }),
    ev('2026-11-24T10:06:00Z', { node_id: 'g', attempt: 1, status: 'passed', started_at: '2026-11-24T10:00:00Z', finished_at: '2026-11-24T10:01:00Z', gen: 0, checkpoint: cp('g-0-1') }),
  ], Date.parse('2026-11-24T10:10:00Z'));
  assert.deepEqual([nodes.t.attempts, nodes.t.checkpoint], [2, cp('t-0-1')], 'two attempts; the start is the first one’s');
  assert.deepEqual([nodes.g.generation, nodes.g.checkpoint], [1, cp('g-1-1')], 'the current generation’s own start; a late record of the older one is ignored');
});

test('FR-K03 status lists every node of the graph in dependency order, with depends_on; a node that has not started is pending', () => {
  const order = graphNodes({ nodes: [{ id: 'a' }, { id: 'c', depends_on: ['b'] }, { id: 'b', depends_on: ['a'] }, { id: 'd', depends_on: ['a'] }] });
  assert.deepEqual(order.map(x => [x.id, x.deps]), [['a', []], ['b', ['a']], ['c', ['b']], ['d', ['a']]]);
  const facts = graphNodeFacts({ a: { status: 'passed', active_ms: 10, attempts: 1, generation: 0 }, b: { status: 'running', active_ms: 5, attempts: 1, generation: 0 } }, order);
  assert.deepEqual(Object.keys(facts), ['a', 'b', 'c', 'd']);
  assert.deepEqual(facts.b, { status: 'running', active_ms: 5, attempts: 1, generation: 0, depends_on: ['a'] });
  assert.deepEqual(facts.c, { status: 'pending', active_ms: 0, attempts: 0, generation: null, depends_on: ['b'] });
  assert.equal(graphNodes({ nodes: [{ id: 'a', depends_on: ['b'] }, { id: 'b', depends_on: ['a'] }] }), null, 'a cycle has no order');
  assert.equal(graphNodeFacts({ a: { status: 'passed' } }, null).a.status, 'passed', 'without the graph the facts stay as they are');
});

test('the driver rows of /state as OpsBot gives them: a list of main-graph nodes; a generator’s row lists its current children, which follow it with their parent; a node reset into a newer generation is pending; old children are left out', () => {
  const order = graphNodes({ nodes: [{ id: 'a' }, { id: 'k', task_type: 'subgraph', depends_on: ['a'] }, { id: 'd', depends_on: ['k'] }] });
  const times = {
    a: { status: 'passed', active_ms: 10, attempts: 1, generation: 0 },
    k: { status: 'passed', active_ms: 0, attempts: 1, generation: 0 },
    'k:x': { status: 'passed', active_ms: 30, attempts: 1, generation: 0 },
    'k:old': { status: 'passed', active_ms: 99, attempts: 1, generation: 0 },
    d: { status: 'passed', active_ms: 5, attempts: 1, generation: 0 },
  };
  const rows = [
    { id: 'a', depends_on: [], status: 'passed', attempts: 1, gen: 0, subgraph_node_ids: null },
    { id: 'k', depends_on: ['a'], status: 'passed', attempts: 1, gen: 1, subgraph_node_ids: ['k:x'] },
  ];
  const f = graphNodeFacts(times, order, rows);
  assert.deepEqual(Object.keys(f), ['a', 'k', 'k:x', 'd']);
  assert.deepEqual([f.a.status, f.a.active_ms], ['passed', 10]);
  assert.deepEqual([f.k.status, f.k.generation], ['passed', 1], 'k was reset into generation 1: its row is the live state');
  assert.deepEqual([f['k:x'].parent, f['k:x'].status, f['k:x'].active_ms, f['k:x'].generation], ['k', 'pending', 0, 1], 'a child of the older generation has not run in the new one');
  assert.deepEqual([f.d.status, f.d.active_ms], ['passed', 5], 'a graph node the rows do not list keeps its event facts');
  assert.equal(f['k:old'], undefined);
  assert.deepEqual(Object.keys(graphNodeFacts(times, null, rows)), ['a', 'k', 'k:x'], 'without the graph file the rows give the layout');
});

test('FR-K02 pause waits until the Run is paused; resume lets it go on', async t => {
  const s = await setup(t);
  await s.cli('start', 'case', s.state);
  assert.equal((await s.cli('pause', s.state)).code, 0);
  assert.equal(s.fake.runs.get(JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id).status, 'paused');
  assert.equal((await s.cli('resume', s.state)).code, 0);
  assert.equal((await s.cli('drive', s.state)).code, 0);
});

test('FR-K02 stop ends a paused Run for good', async t => {
  const s = await setup(t);
  await s.cli('start', 'case', s.state);
  await s.cli('pause', s.state);
  assert.equal((await s.cli('stop', s.state)).code, 0);
  assert.equal(s.fake.runs.get(JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id).status, 'stopped');
});

test('FR-K06 rewind asks OpsBot to roll back the node set and prints its receipt; an OpsBot without rollback exits 3', async t => {
  const s = await setup(t);
  await s.cli('start', 'case', s.state); await s.cli('drive', s.state);
  const r = await s.cli('rewind', '--nodes', 'kernel-impl,fix-findings', s.state, 'kernel-impl');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.last, { schema: 'wrsi.rewind-receipt/v1', requested: ['kernel-impl', 'fix-findings'], reset: ['kernel-impl', 'fix-findings'], restored: null, generation: 1 });
  const none = await setup(t, { rollback: false });
  await none.cli('start', 'case', none.state);
  const u = await none.cli('rewind', '--nodes', 'kernel-impl', none.state, 'kernel-impl');
  assert.deepEqual([u.code, u.last.unsupported], [3, 'rollback']);
});

test('FR-K07 replay runs only a slice RSI prepared: without slice.json in its input directory it cannot replay (exit 3) and says so', async t => {
  const s = await setup(t);
  await s.cli('start', 'case', s.state); await s.cli('drive', s.state);
  const r = await s.cli('replay', s.state, join(s.root, 'replay-state'), 'fix-findings#1', join(s.root, 'art'));
  assert.equal(r.code, 3);
  assert.match(r.last.unsupported, /slice\.json/u);
  assert.ok(!s.fake.calls.some(c => c.path.endsWith('/driver/op')), 'no run_subset: the executor only runs what RSI prepared');
});

test('FR-S17 export writes the bundle and the stop facts; facts@1 gives facts only', async t => {
  const s = await setup(t);
  await s.cli('start', 'case', s.state); await s.cli('drive', s.state);
  const art = join(s.root, 'export'), e = await s.cli('export', s.state, art);
  assert.equal(e.code, 0, e.err);
  assert.ok(existsSync(join(art, 'bundle', `${JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id}-bundle`, 'workflow.json')) && existsSync(join(art, 'stop-facts.json')));
  process.env.OPSBOT_URL = s.fake.url;
  t.after(() => { delete process.env.OPSBOT_URL; });
  const facts = await createAdapter().capabilities['facts@1'].read({ state_dir: s.state });
  assert.deepEqual(checkRunFacts(facts), []);
  assert.deepEqual([facts.status, facts.stop_facts.terminal, facts.stop_facts.nodes['kernel-impl'].active_ms], ['completed', 'completed', 120_000]);
});

test('FR-S01, FR-K06 structure exports the graph as Γ: one task per node in dependency order, the graph file declared; start reuses a Run', async t => {
  const s = await setup(t);
  mkdirSync(join(s.root, 'ws', 'workflows'), { recursive: true });
  writeFileSync(join(s.root, 'ws', 'workflows', 'g.yaml'), 'nodes:\n  - id: report\n    depends_on: [b, c]\n  - id: a\n    depends_on: []\n  - id: b\n    depends_on: [a]\n  - id: c\n    depends_on: [a]\n');
  const r = await s.cli('structure', '--program', 'workflows/g.yaml', 'ws', 'out');
  assert.equal(r.code, 0, r.err);
  const gamma = JSON.parse(readFileSync(join(s.root, 'out', 'gamma.json'), 'utf8'));
  assert.deepEqual(checkGammaDocument(gamma), []);
  assert.deepEqual(gamma.do.map(x => Object.keys(x)[0]), ['a', 'b', 'c', 'report']);
  assert.deepEqual(declaredIn(gamma), ['workflows/g.yaml']);
  assert.deepEqual(resumeNodes(gamma).map(n => n.node), ['a', 'b', 'c', 'report']);
  await s.cli('start', 'case', s.state);
  const again = await s.cli('start', 'case', s.state);
  assert.equal(s.fake.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/runs').length, 1, 'a Run that has an OpsBot Run keeps it');
  assert.equal(again.last.run_id, JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id);
});

test('FR-S01 structure: the agents a node names (executor, acceptance.verifier) are files of the graph’s agents_dir, the node’s content', async t => {
  const s = await setup(t);
  const ws = join(s.root, 'ws');
  for (const d of ['workflows', 'agents', 'roles']) mkdirSync(join(ws, d), { recursive: true });
  for (const a of ['tiler', 'reviewer']) writeFileSync(join(ws, 'agents', `${a}.md`), `# ${a}\n`);
  writeFileSync(join(ws, 'roles', 'kernel.md'), '# kernel\n');
  writeFileSync(join(ws, 'workflows', 'g.yaml'), [
    'nodes:',
    '  - id: tiling', '    executor: tiler', '    acceptance: { verifier: reviewer }',
    '  - id: review', '    depends_on: [tiling]', '    executor: reviewer',
    '  - id: docs', '    depends_on: [review]', '    executor: writer',
  ].join('\n') + '\n');
  const gammaOf = async () => { assert.equal((await s.cli('structure', '--program', 'workflows/g.yaml', 'ws', 'out')).code, 0); return JSON.parse(readFileSync(join(s.root, 'out', 'gamma.json'), 'utf8')); };
  const g = await gammaOf();
  assert.deepEqual(checkGammaDocument(g), []);
  assert.deepEqual(resumeNodes(g).map(n => [n.node, n.files]), [['tiling', ['agents/tiler.md', 'agents/reviewer.md']], ['review', ['agents/reviewer.md']], ['docs', []]],
    'OpsBot’s default agents_dir is ../agents next to workflows/; a named agent without a file adds nothing');
  // a graph that sets agents_dir
  writeFileSync(join(ws, 'workflows', 'g.yaml'), 'agents_dir: ../roles\nmax_parallel: 3\nwork_dir: .\nnodes:\n  - id: k\n    executor: kernel\n');
  const set = await gammaOf();
  assert.deepEqual(resumeNodes(set).map(n => [n.node, n.files]), [['k', ['roles/kernel.md']]]);
  // the graph's own settings are Γ's (all but the nodes and the work directory a Run is given)
  assert.deepEqual(graphSettings(set), { agents_dir: '../roles', max_parallel: 3 });
  assert.deepEqual(graphSettings(g), {});
});
