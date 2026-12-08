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

// wrsi-opsbot against a mock OpsBot that follows OpsBot's real subgraph semantics: a `task_type: subgraph` node mounts the file an
// upstream node wrote, passes as soon as its children are merged, and its children carry the `<parent>:` prefix and its generation.
// status gives each node its parent, generation and start checkpoint; the executor judges stage budgets and reports budget.exceeded;
// replay runs a slice RSI prepared (graph.yaml + slice.json) on a work directory the executor restores; rewind resets the range RSI decided.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, opsbotRunFacts } from '../lib/opsbot-adapter.mjs';
import { checkRewindReceipt, prepareSlice, rewindRange } from '@evolution/evaluation';
import { parse as parseYaml } from 'yaml';
import { startMockOpsbot } from './mock-opsbot.mjs';

/** What RSI writes into a replay's input directory: the slice graph and its manifest, as prepareSlice gives them. */
function writeSlice(dir, slice) {
  assert.equal(slice.inconclusive, undefined, slice.inconclusive);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'graph.yaml'), JSON.stringify(slice.graph));
  writeFileSync(join(dir, 'slice.json'), JSON.stringify(slice.manifest));
}

// what the loop does before a rewind: RSI decides the range from the node facts (wrsi-opsbot status) and writes the request
async function rangeOf(s, seeds) {
  const facts = (await s.cli('status', '--cursor', '0', s.state)).last.nodes;
  const graph = Object.entries(facts).filter(([, f]) => !f.parent).map(([id, f]) => ({ id, depends_on: f.depends_on ?? [] }));
  return rewindRange({ graph, facts, seeds });
}

const SUB = `nodes:
  - id: b1-gen
    mock: { active_ms: 600000 }
  - id: b1-run
    depends_on: [b1-gen]
    mock: { active_ms: 2400000 }
`;
const PROGRAM = `nodes:
  - id: write-tiling-ut
    mock: { active_ms: 300000 }
  - id: generate-kernel-subgraph
    depends_on: [write-tiling-ut]
    mock:
      active_ms: 120000
      writes:
        .workflow/kernel-sub-graph.yaml: ${JSON.stringify(SUB)}
  - id: kernel-impl
    task_type: subgraph
    file: .workflow/kernel-sub-graph.yaml
    depends_on: [generate-kernel-subgraph]
  - id: doc-gen
    depends_on: [kernel-impl]
    mock: { active_ms: 60000 }
`;

async function setup(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wrsi-opsbot-stage-'));
  const fake = await startMockOpsbot({ root: join(root, 'opsbot'), tick_ms: 60_000, real_ms: 5, ...opts });
  t.after(async () => { await fake.close(); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'op-develop.yaml'), PROGRAM);
  mkdirSync(join(root, 'case'), { recursive: true });
  const env = { ...process.env, OPSBOT_URL: fake.url, OPSBOT_POLL_MS: '10' };
  const cli = async (...argv) => { let out = '', err = ''; const code = await main(argv, { cwd: root, env, stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } }); return { code, out, err, last: out.trim() ? JSON.parse(out.trim().split('\n').at(-1)) : null }; };
  return { root, fake, cli, state: join(root, 'state'), input: join(root, 'input') };
}

test('status: subgraph children carry their parent and generation and follow their generator; every node that started has its start checkpoint', async t => {
  const s = await setup(t);
  assert.equal((await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state)).code, 0);
  assert.equal((await s.cli('drive', s.state)).code, 0);
  const st = (await s.cli('status', '--cursor', '0', s.state)).last;
  assert.deepEqual(Object.keys(st.nodes), ['write-tiling-ut', 'generate-kernel-subgraph', 'kernel-impl', 'kernel-impl:b1-gen', 'kernel-impl:b1-run', 'doc-gen']);
  assert.deepEqual([st.nodes['kernel-impl:b1-run'].parent, st.nodes['kernel-impl:b1-run'].generation, st.nodes['kernel-impl:b1-run'].active_ms], ['kernel-impl', 0, 2_400_000]);
  assert.equal(st.nodes['kernel-impl'].active_ms, 0, 'the generator only mounts the file');
  assert.equal(st.nodes['kernel-impl'].parent, undefined);
  for (const [id, n] of Object.entries(st.nodes)) assert.equal(typeof n.checkpoint?.ref, 'string', `${id} has its start checkpoint`);
});

test('budgets: start hands the executor budgets.json; the executor reports budget.exceeded for the stage total once, when every member passed', async t => {
  const s = await setup(t);
  mkdirSync(s.input, { recursive: true });
  writeFileSync(join(s.input, 'budgets.json'), JSON.stringify([{ stage: 'kernel-impl', active_ms: 2_700_000, when: 'passed' }]));
  assert.equal((await s.cli('start', '--program', 'op-develop.yaml', '--input-dir', s.input, 'case', s.state)).code, 0);
  const create = s.fake.calls.find(c => c.method === 'POST' && c.path === '/api/v1/runs');
  assert.deepEqual(create.body.budgets, [{ stage: 'kernel-impl', active_ms: 2_700_000, when: 'passed' }]);
  assert.equal((await s.cli('drive', s.state)).code, 0);
  const events = (await s.cli('status', '--cursor', '0', s.state)).last.events.filter(e => e.kind === 'budget.exceeded');
  assert.equal(events.length, 1, 'one report per stage and generation');
  const [e] = events;
  assert.deepEqual([e.stage, e.members, e.when, e.gen, e.limit_ms], ['kernel-impl', ['kernel-impl', 'kernel-impl:b1-gen', 'kernel-impl:b1-run'], 'passed', 0, 2_700_000]);
  assert.equal(e.active_ms, 3_000_000, 'the stage total is its children’s time');
});

test('replay: the executor restores the slice start into its own work directory, runs graph.yaml with the Run’s params, writes the facts and deletes the slice Run', async t => {
  const s = await setup(t);
  await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state);
  await s.cli('drive', s.state);
  const facts = (await s.cli('status', '--cursor', '0', s.state)).last.nodes, run_id = JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id;
  writeSlice(s.input, prepareSlice({ run_id, graph: parseYaml(PROGRAM), facts, nodes: ['kernel-impl'], arm: 'base', engine: 'b'.repeat(40), params: { model: 'glm-5.3' },
    stage: { id: 'kernel-impl', members: ['kernel-impl', 'kernel-impl:b1-gen', 'kernel-impl:b1-run'] } }));
  const art = join(s.root, 'art'), rs = join(s.root, 'replay-state'), manifest = readFileSync(join(s.input, 'slice.json'), 'utf8');
  const r = await s.cli('replay', s.input, rs, 'kernel-impl#overrun', art);
  assert.equal(r.code, 0, r.err);
  const create = s.fake.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/runs').at(-1);
  assert.deepEqual([create.body.program_path, create.body.params, create.body.restore], [join(s.input, 'graph.yaml'), { model: 'glm-5.3' }, { run_id, checkpoint: facts['kernel-impl'].checkpoint }]);
  assert.equal(create.body.work_dir, join(s.input, 'work'), 'the slice’s own work directory, outside OpsBot’s run root');
  const stop = JSON.parse(readFileSync(join(art, 'stop-facts.json'), 'utf8'));
  assert.equal(stop.terminal, 'completed');
  assert.deepEqual(Object.keys(stop.nodes), ['kernel-impl', 'kernel-impl:b1-gen', 'kernel-impl:b1-run'], 'only the slice ran');
  assert.equal(stop.nodes['kernel-impl:b1-run'].active_ms, 2_400_000, 'the children ran again from the restored subgraph file');
  assert.ok(s.fake.calls.some(c => c.method === 'DELETE' && c.path.startsWith('/api/v1/runs/') && !c.path.endsWith(encodeURIComponent(run_id))), 'the slice Run is deleted; the original stays');
  assert.equal(existsSync(join(s.input, 'work')), false, 'its work directory is cleaned up');
  assert.deepEqual(JSON.parse(readFileSync(join(art, 'slice-restore.json'), 'utf8')).excluded, ['build'], 'what the executor’s snapshots leave out is in its artifacts');
  assert.equal(readFileSync(join(s.input, 'slice.json'), 'utf8'), manifest, 'the frozen manifest is not rewritten');
});

test('replay --program: the product graph’s own settings go with the slice’s nodes, agents_dir resolved as OpsBot resolves it; RSI’s graph.yaml stays as it is', async t => {
  const s = await setup(t);
  await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state);
  await s.cli('drive', s.state);
  const facts = (await s.cli('status', '--cursor', '0', s.state)).last.nodes, run_id = JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id;
  writeSlice(s.input, prepareSlice({ run_id, graph: parseYaml(PROGRAM), facts, nodes: ['doc-gen'], arm: 'base', engine: 'b'.repeat(40) }));
  const graph = readFileSync(join(s.input, 'graph.yaml'), 'utf8');
  mkdirSync(join(s.root, 'workflows'), { recursive: true }); mkdirSync(join(s.root, 'roles'), { recursive: true });
  writeFileSync(join(s.root, 'workflows', 'product.yaml'), 'workflow: op\nagents_dir: ../roles\nmax_parallel: 3\nvariables: { soc: x }\nwork_dir: .\nnodes: []\n');
  const rs = join(s.root, 'rs');
  assert.equal((await s.cli('replay', '--program', 'workflows/product.yaml', s.input, rs, 'doc-gen#1', join(s.root, 'art'))).code, 0);
  const create = s.fake.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/runs').at(-1);
  assert.equal(create.body.program_path, join(rs, 'slice-graph.yaml'));
  const sent = parseYaml(readFileSync(create.body.program_path, 'utf8'));
  assert.deepEqual([sent.workflow, sent.agents_dir, sent.max_parallel, sent.variables, 'work_dir' in sent], ['op', join(s.root, 'roles'), 3, { soc: 'x' }, false], 'the slice’s work directory is its own');
  assert.deepEqual(sent.nodes.map(n => n.id), ['doc-gen']);
  assert.equal(readFileSync(join(s.input, 'graph.yaml'), 'utf8'), graph, 'what RSI prepared (and digests) is not rewritten');
});

test('replay: a slice Run that fails is kept, with its work directory, for the evidence', async t => {
  const s = await setup(t);
  writeFileSync(join(s.root, 'op-develop.yaml'), PROGRAM.replace('mock: { active_ms: 60000 }', 'mock: { active_ms: 60000, fail: true }'));
  await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state);
  await s.cli('drive', s.state);
  const facts = (await s.cli('status', '--cursor', '0', s.state)).last.nodes, run_id = JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id;
  writeSlice(s.input, prepareSlice({ run_id, graph: parseYaml(PROGRAM.replace('mock: { active_ms: 60000 }', 'mock: { active_ms: 60000, fail: true }')), facts, nodes: ['doc-gen'], arm: 'base', engine: 'b'.repeat(40) }));
  const r = await s.cli('replay', s.input, join(s.root, 'rs'), 'doc-gen#1', join(s.root, 'art'));
  assert.equal(r.code, 1);
  assert.ok(!s.fake.calls.some(c => c.method === 'DELETE'), 'the failed slice Run stays');
  assert.equal(existsSync(join(s.input, 'work')), true, 'and so does its work directory');
});

test('replay without a checkpoint (OpsBot today): the slice runs from the Run’s start in the work directory RSI laid out, without restore; only the chosen stage is the slice’s', async t => {
  const s = await setup(t, { checkpoints: false });
  await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state);
  await s.cli('drive', s.state);
  const facts = (await s.cli('status', '--cursor', '0', s.state)).last.nodes, run_id = JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).run_id;
  assert.equal(Object.values(facts).some(f => f.checkpoint), false, 'no node carries a checkpoint');
  const slice = prepareSlice({ run_id, graph: parseYaml(PROGRAM), facts, nodes: ['kernel-impl'], arm: 'base', engine: 'b'.repeat(40), stage: { id: 'kernel-impl', members: ['kernel-impl'] } });
  assert.deepEqual([slice.manifest.start, slice.manifest.prefix], [null, ['write-tiling-ut', 'generate-kernel-subgraph']]);
  writeSlice(s.input, slice);
  // without the work directory RSI lays out there is nothing to start from
  assert.equal((await s.cli('replay', s.input, join(s.root, 'rs0'), 'kernel-impl#overrun', join(s.root, 'art0'))).code, 1);
  mkdirSync(join(s.input, 'work'), { recursive: true });
  const art = join(s.root, 'art'), r = await s.cli('replay', s.input, join(s.root, 'rs'), 'kernel-impl#overrun', art);
  assert.equal(r.code, 0, r.err);
  const create = s.fake.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/runs').at(-1);
  assert.equal('restore' in create.body, false, 'nothing to restore');
  const stop = JSON.parse(readFileSync(join(art, 'stop-facts.json'), 'utf8'));
  assert.deepEqual(Object.keys(stop.nodes), ['write-tiling-ut', 'generate-kernel-subgraph', 'kernel-impl', 'kernel-impl:b1-gen', 'kernel-impl:b1-run'], 'the prefix ran first; doc-gen is not in the slice');
  assert.equal(stop.nodes['kernel-impl:b1-run'].active_ms, 2_400_000, 'the subgraph file the prefix wrote made the children');
  assert.deepEqual(JSON.parse(readFileSync(join(art, 'slice-restore.json'), 'utf8')), { checkpoint: null, excluded: [], prefix: ['write-tiling-ut', 'generate-kernel-subgraph'] });
});

test('replay: an executor that cannot restore a slice exits 3, and so does a replay without a slice', async t => {
  const s = await setup(t, { restore: false });
  mkdirSync(s.input, { recursive: true });
  writeFileSync(join(s.input, 'graph.yaml'), JSON.stringify({ nodes: [{ id: 'doc-gen', depends_on: [] }] }));
  writeFileSync(join(s.input, 'slice.json'), JSON.stringify({ schema: 'wrsi.slice/v1', run_id: 'run_x', params: {}, start: { node: 'doc-gen', attempt: 1, gen: 0, checkpoint: { kind: 'git', ref: 'x' } }, nodes: [], excluded: [] }));
  const r = await s.cli('replay', s.input, join(s.root, 'rs'), 'doc-gen#overrun', join(s.root, 'art'));
  assert.equal(r.code, 3);
  assert.equal(r.last.unsupported, 'restore');
  const none = await s.cli('replay', s.state, join(s.root, 'rs2'), 'doc-gen#1', join(s.root, 'art2'));
  assert.equal(none.code, 3);
  assert.match(none.last.unsupported, /slice\.json/u);
});

test('replay: an executor that drops the restore field (no `restored` in its answer) cannot replay the slice: the slice Run goes, exit 3', async t => {
  const s = await setup(t, { restore: 'ignore' });
  mkdirSync(s.input, { recursive: true });
  writeFileSync(join(s.input, 'graph.yaml'), JSON.stringify({ nodes: [{ id: 'doc-gen', depends_on: [] }] }));
  writeFileSync(join(s.input, 'slice.json'), JSON.stringify({ schema: 'wrsi.slice/v1', run_id: 'run_x', params: {}, start: { node: 'doc-gen', attempt: 1, gen: 0, checkpoint: { kind: 'git', ref: 'x' } }, nodes: [] }));
  const r = await s.cli('replay', s.input, join(s.root, 'rs'), 'doc-gen#overrun', join(s.root, 'art'));
  assert.equal(r.code, 3);
  assert.equal(r.last.unsupported, 'restore');
  assert.ok(s.fake.calls.some(c => c.method === 'DELETE'), 'the slice Run it created anyway is deleted');
});

test('a failure inside a subgraph: the stop point is the child, its stage the generator; RSI’s range resets the generator, OpsBot drops its children, and the receipt passes RSI’s check', async t => {
  const s = await setup(t);
  writeFileSync(join(s.root, 'op-develop.yaml'), PROGRAM.replace(JSON.stringify(SUB), JSON.stringify(SUB.replace('active_ms: 2400000', 'active_ms: 2400000, fail: true'))));
  await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state);
  await s.cli('drive', s.state);
  const facts = await opsbotRunFacts(s.state, { ...process.env, OPSBOT_URL: s.fake.url, OPSBOT_POLL_MS: '10' });
  assert.deepEqual([facts.stop_facts.stop_point.node, facts.stop_facts.stop_point.stage], ['kernel-impl:b1-run', 'kernel-impl']);
  mkdirSync(s.input, { recursive: true });
  const range = await rangeOf(s, ['kernel-impl:b1-run']);
  assert.deepEqual([range.nodes, range.discard], [['kernel-impl', 'doc-gen'], ['kernel-impl:b1-gen', 'kernel-impl:b1-run']]);
  writeFileSync(join(s.input, 'rewind.json'), JSON.stringify({ nodes: range.nodes, checkpoint: range.checkpoint, program: join(s.root, 'op-develop.yaml'),
    stop_node: 'kernel-impl:b1-run', stop_commit: 'a'.repeat(40), commit: 'b'.repeat(40) }));
  const r = await s.cli('rewind', s.state, s.input);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.last.reset, r.last.discarded, r.last.restored], [['kernel-impl', 'doc-gen'], ['kernel-impl:b1-gen', 'kernel-impl:b1-run'], range.checkpoint.ref]);
  assert.deepEqual(checkRewindReceipt(r.last, { nodes: range.nodes, discard: range.discard, checkpoint: range.checkpoint.ref, stop_generation: 0 }), []);
});

test('rewind: the request is rewind.json with RSI’s range; OpsBot resets exactly those nodes, from a Run paused mid-stage, and returns the receipt', async t => {
  const s = await setup(t);
  await s.cli('start', '--program', 'op-develop.yaml', 'case', s.state);
  // paused the way a budget pauses it: a child still running, nothing failed
  for (let i = 0; i < 2000; i++) {
    const n = (await s.cli('status', '--cursor', '0', s.state)).last.nodes?.['kernel-impl:b1-run'];
    if (n?.status === 'running') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal((await s.cli('pause', s.state)).code, 0);
  mkdirSync(s.input, { recursive: true });
  writeFileSync(join(s.root, 'merged.yaml'), PROGRAM.replace('active_ms: 2400000', 'active_ms: 800000'));
  // the changed node and the stop's stage
  const range = await rangeOf(s, ['generate-kernel-subgraph', 'kernel-impl']);
  assert.deepEqual(range.nodes, ['generate-kernel-subgraph', 'kernel-impl', 'doc-gen'], 'the changed node, the stop and what follows them');
  writeFileSync(join(s.input, 'rewind.json'), JSON.stringify({ nodes: range.nodes, checkpoint: range.checkpoint, program: join(s.root, 'merged.yaml'),
    stop_node: 'kernel-impl', stop_commit: 'a'.repeat(40), commit: 'b'.repeat(40) }));
  const r = await s.cli('rewind', s.state, s.input);
  assert.equal(r.code, 0, r.err);
  const op = s.fake.calls.find(c => c.path.endsWith('/driver/op'));
  assert.deepEqual([op.body.op, op.body.args.nodes, op.body.args.checkpoint, op.body.args.program_path], ['rollback', range.nodes, range.checkpoint, join(s.root, 'merged.yaml')]);
  assert.equal(r.last.schema, 'wrsi.rewind-receipt/v1');
  assert.deepEqual(r.last.reset, range.nodes, 'exactly the nodes RSI asked for');
  assert.ok(!r.last.reset.includes('write-tiling-ut'), 'nothing before the earliest node of the range');
  assert.deepEqual(checkRewindReceipt(r.last, { nodes: range.nodes, discard: range.discard, checkpoint: range.checkpoint.ref, stop_generation: 0 }), []);
  assert.deepEqual(r.last.discarded, ['kernel-impl:b1-gen', 'kernel-impl:b1-run'], 'the old children are dropped; the generator makes new ones');
  assert.equal(r.last.generation, 1);
  assert.equal(JSON.parse(readFileSync(join(s.state, 'opsbot-run.json'), 'utf8')).program_path, join(s.root, 'merged.yaml'), 'the Run now follows the merged graph');
});
