#!/usr/bin/env node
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

/**
 * A mock OpsBot (spec FR-K08) for local runs and tests: the `/api/v1/runs` routes wrsi-opsbot uses, with the shapes of
 * github.com/guixu-labs/opsbot with axcor's graph driver (80c5736 / 2753c0fd) — run records with created_at / finished_at / running_count, cursor-paged events, `node_history`
 * with gen / started_at / finished_at, `graph_paused` / `graph_resumed` / `graph_completed`, an export task polled to done and downloaded
 * once as a zip — plus what OpsBot does not have yet and wrsi-opsbot calls: node start checkpoints on `node_history`, restoring a slice
 * on run creation (`restore`), stage budgets (`budgets`, reported as `budget_exceeded`) and the `rollback` driver op.
 *
 * The graph is a YAML (or JSON) file: `nodes: [{ id, depends_on, task_type, file, mock: { active_ms, fail, writes } }]`. A node runs once
 * all it depends on passed, up to `max_parallel` at a time; it takes `active_ms` of simulated time (paused time does not count), then
 * passes (or fails) and writes its `writes` files (a map path → content, or a list of paths; default `out/<id>.txt`) into the work
 * directory. A `task_type: subgraph` node is OpsBot's mounted generator: when it starts it reads `file` from the work directory, merges
 * the children with the `<id>:` prefix and its generation, and passes at once (no time of its own); what depended on it waits for the
 * children. Before a node starts, the work directory is copied as that node's checkpoint (`checkpoint: { kind: 'mock', ref }` on its
 * `node_history`). `rollback { nodes, checkpoint?, program_path? }` resets exactly the nodes given, after restoring the checkpoint when one
 * is given; the children of a reset generator are discarded. A run created with `restore: { run_id, checkpoint }`
 * starts from that checkpoint of that run. Simulated time runs `speed` times faster than real time. OpsBot as it is today (guixu-labs/opsbot 80c5736) is
 * `{ checkpoints: false, restore: 'ignore', budgets: false, rollback: false }`: no checkpoint on `node_history`, `restore` and `budgets`
 * dropped like any field it does not read, no `rollback` op.
 *
 *   node test/mock-opsbot.mjs [--port 18600] [--speed 60] [--root <dir>] [--no-rollback] [--no-subset]
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

/** The graph of a program file, or `fallback`: nodes in file order, each with its dependencies and mock behaviour. */
function graphOf(program_path, fallback) {
  if (!program_path || !existsSync(program_path)) return fallback;
  return nodesOf(parse(readFileSync(program_path, 'utf8')));
}
// a node that names no depends_on follows the one before it
const nodesOf = doc => (doc?.nodes ?? []).map((n, i, all) => ({ id: String(n.id), depends_on: (n.depends_on ?? (i ? [all[i - 1].id] : [])).map(String),
  ms: n.task_type === 'subgraph' ? 0 : Number(n.mock?.active_ms ?? n.ms ?? 1000), fail: Boolean(n.mock?.fail ?? n.fail), writes: n.mock?.writes ?? null,
  subgraph: n.task_type === 'subgraph' ? String(n.file ?? '') : null }));

/**
 * Starts the mock. `nodes` is the graph used when a run names no program file (`[{ id, ms, depends_on?, fail? }]`, in order; without
 * `depends_on` each depends on the one before). Each tick advances `tick_ms` of simulated time and happens every `real_ms` of real time.
 */
export async function startMockOpsbot({ nodes = [], root, port = 0, tick_ms = 1000, real_ms = 20, max_parallel = 2, rollback = true, subset = true, restore = true, checkpoints = true, budgets = true, log = () => {} } = {}) {
  mkdirSync(root, { recursive: true });
  const fallback = nodes.map((n, i) => ({ depends_on: i ? [nodes[i - 1].id] : [], ...n }));
  const runs = new Map(), deleted = new Map(), calls = [];
  let clock = Date.now(), seq = 0, ids = 0, cpSeq = 0;
  const iso = () => new Date(clock).toISOString();
  const event = (run, event_type, data = {}) => { run.events.push({ id: ++seq, run_id: run.id, context: 'graph', timestamp: iso(), event_type, data, source: 'run_events' }); log(`${run.id} ${event_type} ${data.node_id ?? ''} ${data.status ?? ''}`.trim()); };
  const history = (run, n) => event(run, 'node_history', { node_id: n.id, attempt: n.attempt, status: n.status, started_at: n.started_at, finished_at: n.finished_at,
    gen: n.gen, failure_reason: n.status === 'failed' ? 'acceptance failed (mock)' : null, ...(checkpoints && n.checkpoint ? { checkpoint: { kind: 'mock', ref: n.checkpoint.id } } : {}) });
  const writeOut = (run, n) => {
    const w = n.writes ?? [`out/${n.id}.txt`], files = Array.isArray(w) ? w.map(f => [f, `${n.id} gen ${n.gen}\n`]) : Object.entries(w);
    for (const [f, text] of files) { const p = join(run.work_dir, f); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, String(text)); }
  };
  // a generator mounts its subgraph file: children with the parent's prefix and generation; what depended on it waits for them
  const mount = (run, g) => {
    const file = join(run.work_dir, g.subgraph);
    const kids = existsSync(file) ? nodesOf(parse(readFileSync(file, 'utf8'))) : [];
    const ids = kids.map(k => `${g.id}:${k.id}`);
    const children = kids.map(k => ({ ...k, id: `${g.id}:${k.id}`, depends_on: k.depends_on.length ? k.depends_on.map(d => `${g.id}:${d}`) : [g.id], parent: g.id,
      status: 'pending', used: 0, gen: g.gen, attempt: 0, started_at: null, finished_at: null, pass_seq: null, checkpoint: null }));
    run.nodes.splice(run.nodes.indexOf(g) + 1, 0, ...children);
    for (const n of run.nodes) if (n.depends_on.includes(g.id) && !n.parent) n.depends_on = [...new Set([...n.depends_on, ...ids])];
    g.subgraph_node_ids = ids;
  };
  // stage budgets: once per stage and generation, when the stage total is over the limit (running: while a member runs; passed: once all passed)
  const judge = run => {
    for (const b of run.budgets ?? []) {
      const g = run.nodes.find(n => n.id === b.stage);
      const members = b.members?.length ? run.nodes.filter(n => b.members.includes(n.id)) : g ? [g, ...run.nodes.filter(n => n.parent === g.id && n.gen === g.gen)] : [];
      if (!members.length) continue;
      const key = `${b.stage}#${members[0].gen}`;
      if (run.reported.has(key)) continue;
      const total = members.reduce((a, n) => a + (n.status === 'pending' ? 0 : Math.min(n.used, n.ms)), 0);
      const fires = b.when === 'passed' ? members.every(n => n.status === 'passed') : members.some(n => n.status === 'running');
      if (fires && total > b.active_ms) {
        run.reported.add(key);
        event(run, 'budget_exceeded', { stage: b.stage, members: members.map(n => n.id), active_ms: total, limit_ms: b.active_ms, when: b.when, gen: members[0].gen });
      }
    }
  };
  const newRun = (graph, body, work_dir) => {
    const run = { id: `run_${++ids}`, status: 'running', body, work_dir, root: join(root, `run_${ids + 0}`), events: [], created_at: iso(), updated_at: iso(), finished_at: null,
      budgets: budgets && Array.isArray(body?.budgets) ? body.budgets : [], reported: new Set(),
      nodes: graph.map(n => ({ ...n, status: 'pending', used: 0, gen: 0, attempt: 0, started_at: null, finished_at: null, pass_seq: null, checkpoint: null })) };
    mkdirSync(run.root, { recursive: true }); if (work_dir) mkdirSync(work_dir, { recursive: true });
    runs.set(run.id, run); event(run, 'graph_started'); return run;
  };
  const end = (run, status) => { run.status = status; run.finished_at = run.updated_at = iso(); event(run, `graph_${status}`, status === 'failed' ? { failed: run.nodes.filter(n => n.status === 'failed').map(n => n.id) } : {}); };
  const step = () => {
    clock += tick_ms;
    for (const run of runs.values()) {
      if (run.status !== 'running') continue;
      run.updated_at = iso();
      for (const n of run.nodes.filter(x => x.status === 'running')) {
        n.used += tick_ms;
        if (n.used < n.ms) continue;
        n.status = n.fail ? 'failed' : 'passed'; n.finished_at = new Date(Date.parse(n.started_at) + n.ms).toISOString();
        if (n.status === 'passed') { n.pass_seq = ++cpSeq; writeOut(run, n); }
        history(run, n); event(run, 'node_state', { node_id: n.id, status: n.status });
      }
      judge(run);
      if (run.nodes.some(n => n.status === 'failed')) { end(run, 'failed'); continue; }
      if (run.nodes.every(n => n.status === 'passed')) { end(run, 'completed'); continue; }
      const passed = new Set(run.nodes.filter(n => n.status === 'passed').map(n => n.id));
      for (const n of run.nodes) {
        if (run.nodes.filter(x => x.status === 'running').length >= max_parallel) break;
        if (n.status !== 'pending' || !n.depends_on.every(d => passed.has(d))) continue;
        // the checkpoint before the node's session starts: the whole work directory
        const dir = join(run.root, 'checkpoints', `${n.id}#${n.gen}`);
        rmSync(dir, { recursive: true, force: true }); if (run.work_dir && existsSync(run.work_dir)) cpSync(run.work_dir, dir, { recursive: true }); else mkdirSync(dir, { recursive: true });
        n.checkpoint = { id: `${n.id}#${n.gen}`, dir, seq: ++cpSeq };
        n.status = 'running'; n.attempt++; n.used = 0; n.started_at = iso(); n.finished_at = null;
        history(run, n); event(run, 'node_state', { node_id: n.id, status: 'running' });
        if (n.subgraph !== null && n.subgraph !== undefined) {
          // mounted, not generated: it passes at once, with no time of its own
          mount(run, n);
          n.status = 'passed'; n.finished_at = n.started_at; n.pass_seq = ++cpSeq;
          history(run, n); event(run, 'node_state', { node_id: n.id, status: 'passed' });
          passed.add(n.id);
        }
      }
    }
  };
  const timer = setInterval(step, real_ms);
  const cpsOf = r => r.cps ?? [];
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; });
    req.on('end', () => {
      const send = (code, v) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(422, { detail: '请求体需为 JSON 对象' }); }
      const url = new URL(req.url, 'http://x'), parts = url.pathname.replace(/^\/api\/v1\/runs\/?/u, '').split('/').filter(Boolean);
      calls.push({ method: req.method, path: url.pathname, body });
      if (!url.pathname.startsWith('/api/v1/runs')) return send(404, { detail: 'no route' });
      if (req.method === 'POST' && !parts.length) {
        if (!body.program_path || !body.work_dir) return send(422, { detail: '启动 workflow run 需要 program_path 与 work_dir' });
        if (resolve(body.work_dir).startsWith(resolve(root) + '/')) return send(422, { detail: 'work_dir 不能位于 run 数据根之内' });
        let restored = null;
        // restore: 'ignore' is an OpsBot that does not know the field: it drops it, like any field it does not read
        if (body.restore && restore !== 'ignore') {
          if (!restore) return send(501, { detail: 'restore is not implemented' });
          const from = runs.get(String(body.restore.run_id ?? '')), ref = body.restore.checkpoint?.ref;
          const cp = from?.nodes.map(n => n.checkpoint).find(c => c && c.id === ref) ?? (from ? cpsOf(from).find(c => c.id === ref) : null);
          if (!cp) return send(409, { detail: `no checkpoint ${ref} on ${body.restore.run_id}` });
          rmSync(body.work_dir, { recursive: true, force: true }); cpSync(cp.dir, body.work_dir, { recursive: true });
          restored = { checkpoint: cp.id, excluded: ['build'] };
        }
        const run = newRun(graphOf(body.program_path, fallback), body, body.work_dir);
        return send(201, { run_id: run.id, status: run.status, format: body.format ?? 'graph-yaml@1', kind: 'workflow', ...(restored ? { restored } : {}) });
      }
      if (req.method === 'GET' && !parts.length) return send(200, { runs: [...runs.values()].map(r => ({ run_id: r.id, status: r.status })) });
      const run = runs.get(decodeURIComponent(parts[0] ?? ''));
      if (!run) return send(404, { detail: `run 不在账面：${parts[0]}` });
      const [, what, sub, leaf] = parts, running = run.nodes.filter(n => n.status === 'running').length;
      if (req.method === 'DELETE' && !what) { runs.delete(run.id); deleted.set(run.id, run); return send(200, { run_id: run.id, deleted: true }); }
      if (req.method === 'GET' && !what) return send(200, { run: { run_id: run.id, kind: 'workflow', format: 'graph-yaml@1', status: run.status, work_dir: run.work_dir,
        created_at: run.created_at, finished_at: run.finished_at, running_count: run.status === 'running' ? running : 0, updated_at: run.updated_at }, sessions: [] });
      if (req.method === 'GET' && what === 'state') return send(200, { run_id: run.id, status: run.status, kind: 'workflow', sessions: [],
        // the graph driver's projection: a row per main-graph node (children only in their generator's subgraph_node_ids), deps on a
        // child read as its generator
        driver: { nodes: run.nodes.filter(n => !n.parent).map(n => ({ id: n.id, depends_on: [...new Set(n.depends_on.map(d => run.nodes.find(x => x.id === d)?.parent ?? d))],
          status: n.status, attempts: n.attempt, gen: n.gen, subgraph_node_ids: n.subgraph_node_ids ?? null })) } });
      if (req.method === 'GET' && what === 'events') {
        const from = Number(url.searchParams.get('cursor') ?? 0), limit = Math.min(Number(url.searchParams.get('limit') ?? 200), 1000), page = run.events.slice(from, from + limit);
        return send(200, { events: page, next_cursor: String(from + page.length), limit });
      }
      if (req.method === 'POST' && what === 'pause') { if (run.status === 'running') { run.status = 'paused'; event(run, 'graph_paused'); } return send(202, { run_id: run.id, status: run.status, accepted: true }); }
      if (req.method === 'POST' && what === 'resume') { if (run.status === 'paused') { run.status = 'running'; event(run, 'graph_resumed'); } return send(202, { run_id: run.id, status: run.status, accepted: true }); }
      if (req.method === 'POST' && what === 'stop') { if (!['completed', 'failed', 'stopped'].includes(run.status)) end(run, 'stopped'); return send(202, { run_id: run.id, status: run.status, accepted: true }); }
      if (req.method === 'POST' && what === 'driver' && sub === 'op') {
        const wanted = (body.args?.nodes ?? []).map(String);
        if (body.op === 'rollback') {
          if (!rollback) return send(503, { detail: 'driver op rollback is not implemented' });
          // the caller decides the range: exactly the nodes given are reset (main-graph nodes; a reset generator drops its children and makes
          // them again), after the work directory goes back to the checkpoint given, if any
          const top = run.nodes.filter(n => !n.parent), unknown = wanted.filter(id => !top.some(n => n.id === id));
          if (unknown.length) return send(422, { detail: `not nodes of the run: ${unknown.join(', ')}` });
          const ref = body.args?.checkpoint?.ref ?? null, cp = ref ? run.nodes.map(n => n.checkpoint).find(c => c?.id === ref) : null;
          if (ref && !cp) return send(409, { detail: `no checkpoint ${ref}` });
          if (cp) { rmSync(run.work_dir, { recursive: true, force: true }); cpSync(cp.dir, run.work_dir, { recursive: true }); }
          const reach = new Set(wanted);
          const gen = Math.max(...run.nodes.map(n => n.gen)) + 1, discarded = run.nodes.filter(n => n.parent && reach.has(n.parent)).map(n => n.id);
          run.nodes = run.nodes.filter(n => !discarded.includes(n.id));
          for (const n of run.nodes) n.depends_on = n.depends_on.filter(d => !discarded.includes(d));
          const merged = body.args?.program_path ? new Map(graphOf(body.args.program_path, []).map(g => [g.id, g])) : new Map();
          for (const n of run.nodes) {
            if (!reach.has(n.id)) continue;
            const m = merged.get(n.id);
            Object.assign(n, m ? { ms: m.ms, fail: m.fail, depends_on: m.depends_on, writes: m.writes, subgraph: m.subgraph } : {},
              { status: 'pending', used: 0, gen, attempt: 0, started_at: null, finished_at: null, pass_seq: null, subgraph_node_ids: undefined });
          }
          if (run.status !== 'paused') { run.status = 'paused'; run.finished_at = null; event(run, 'graph_paused'); }
          const reset = run.nodes.filter(n => reach.has(n.id)).map(n => n.id);
          event(run, 'node_rollback', { nodes: wanted, reset, discarded, checkpoint: cp?.id ?? null, gen });
          return send(200, { reset, discarded, generation: gen, restored: cp?.id ?? null });
        }
        if (body.op === 'run_subset') {
          if (!subset) return send(503, { detail: 'driver op run_subset is not implemented' });
          const graph = graphOf(body.args?.program_path, run.nodes.map(({ id, depends_on, ms, fail, writes }) => ({ id, depends_on, ms, fail, writes })));
          const picked = graph.filter(n => wanted.includes(n.id)).map(n => ({ ...n, depends_on: n.depends_on.filter(d => wanted.includes(d)) }));
          const cp = run.nodes.filter(n => wanted.includes(n.id) && n.checkpoint).map(n => n.checkpoint).sort((a, b) => a.seq - b.seq)[0];
          const work = join(root, `subset_${ids + 1}`, 'work');
          mkdirSync(dirname(work), { recursive: true });
          if (cp) cpSync(cp.dir, work, { recursive: true }); else if (existsSync(run.work_dir)) cpSync(run.work_dir, work, { recursive: true });
          const s = newRun(picked, { subset_of: run.id, nodes: wanted }, work);
          return send(200, { run_id: s.id });
        }
        return send(503, { detail: `driver op ${body.op} is not implemented` });
      }
      if (req.method === 'POST' && what === 'export') {
        if (run.status === 'pending') return send(409, { detail: 'run is pending' });
        const name = `${run.id}-bundle`, dir = join(root, 'exports', name); mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'workflow.json'), JSON.stringify({ schema: 'workflow-bundle', version: 1, run_id: run.id,
          members: run.nodes.map(n => ({ nodeId: n.id, generation: n.gen, attempt: n.attempt, executionState: n.status })) }, null, 2));
        rmSync(join(root, 'exports', `${name}.zip`), { force: true });
        execFileSync('zip', ['-qr', `${name}.zip`, name], { cwd: join(root, 'exports') });
        return send(200, { task_id: `t-${run.id}` });
      }
      if (req.method === 'GET' && what === 'export' && sub && leaf === 'download') {
        res.statusCode = 200; res.setHeader('content-type', 'application/zip'); res.end(readFileSync(join(root, 'exports', `${run.id}-bundle.zip`))); return;
      }
      if (req.method === 'GET' && what === 'export' && sub) return send(200, { status: 'done', done: 1, total: 1, error: null });
      return send(404, { detail: 'no route' });
    });
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, runs, deleted, calls,
    close: () => new Promise(r => { clearInterval(timer); server.closeAllConnections?.(); server.close(() => r(undefined)); }) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const speed = Number(arg('--speed', '60')), root = resolve(arg('--root', join(process.cwd(), '.mock-opsbot')));
  const m = await startMockOpsbot({ root, port: Number(arg('--port', '18600')), tick_ms: 100 * speed, real_ms: 100,
    rollback: !process.argv.includes('--no-rollback'), subset: !process.argv.includes('--no-subset'), log: line => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`) });
  process.stdout.write(`mock OpsBot at ${m.url} (simulated time ×${speed}, data under ${root})\n`);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await m.close(); process.exit(0); });
}
