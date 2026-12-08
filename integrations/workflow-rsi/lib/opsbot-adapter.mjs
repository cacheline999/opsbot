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
 * spec FR-K08: the OpsBot implementation of the product actions (wrsi.product/v1). OpsBot runs the graph (CANNBot Glacier's op-develop)
 * behind its HTTP API `/api/v1/runs`; `wrsi-opsbot` maps each action onto it, so the loop drives OpsBot through the same interface as any
 * other executor (FR-K01):
 *   prepare  <workspace> <library> <version>                    the case repository (case.json, one commit)
 *   start    [--program <graph>] [--work-dir <dir>] [--label <l>] [--input-dir <dir>] <workspace> <state_dir>
 *                                                               POST /api/v1/runs (format graph-yaml@1, with the stage budgets of
 *                                                               <dir>/budgets.json); prints { run_id }
 *   drive    <state_dir>                                        resumes a paused Run, then waits for its end (exit 0 completed, 1 otherwise)
 *   status   [--cursor <n>] <state_dir>                         the events after the caller's cursor (read from GET …/events and kept in
 *                                                               the state directory, budget_exceeded as budget.exceeded), the Run's status
 *                                                               and the nodes: status, active time, generation, start checkpoint, a
 *                                                               subgraph child's parent (from GET …/state)
 *   pause    <state_dir>                                        POST …/pause, then waits until the Run is paused and none of its sessions
 *                                                               runs (`running_count` 0)
 *   resume   <state_dir>                                        POST …/resume
 *   stop     <state_dir>                                        POST …/stop: the Run ends for good (a Run the loop leaves behind)
 *   rewind   <state_dir> <input_dir>                            reads RSI's <input_dir>/rewind.json; POST …/driver/op { op: rollback, args:
 *                                                               { nodes, checkpoint, program_path } }: OpsBot resets exactly the nodes RSI
 *                                                               decided, after restoring the checkpoint when one is given; prints the receipt
 *                                                               (the old form [--nodes a,b] [--program <graph>] <state_dir> <stage> prints v1)
 *   replay   [--program <graph>] <input_dir> <state_dir> <attempt> [<artifacts_dir>]
 *                                                               the slice RSI prepared (<input_dir>/graph.yaml, slice.json): POST /api/v1/runs
 *                                                               with restore { run_id, checkpoint } (none for a slice without a start: RSI
 *                                                               laid out <input_dir>/work, the prefix runs first) and the Run's params, work_dir
 *                                                               <input_dir>/work; waits, writes the stop facts and slice-restore.json, then
 *                                                               deletes the slice Run and its work directory (a failed one stays)
 *                                                               With --program the product graph's settings (agents_dir resolved against it,
 *                                                               variables, …) go with the slice's nodes (written to <state_dir>/slice-graph.yaml)
 *   structure [--program <graph>] <workspace> <artifacts_dir>  Γ (spec FR-S01) of the graph: one task per node in dependency order, the
 *                                                               graph file as `wrsi.declared_in`, each node's definition in its metadata
 *                                                               and the agent files it names (executor, verifier) as its `wrsi.content`
 *   export   <state_dir> <artifacts_dir>                        POST …/export, polls it to done, downloads the bundle zip (one-time) and
 *                                                               unpacks it; writes its trace and the stop facts
 * An op OpsBot does not support (it answers 404, 501 or 503) exits 3 and prints { unsupported } (FR-K01: RSI falls back). The address is
 * `OPSBOT_URL` (default http://127.0.0.1:18600, `workflow-controller web`). Checked against github.com/guixu-labs/opsbot 80c5736 with axcor 2753c0fd (2026-11-25), its CLI shims standing in for the models. The Run's id, the event cursor and the events read so far live in the Run's state
 * directory; facts@1 reads the same files and the same API. Nothing here judges: the policy gives the stop family; OpsBot reports the
 * stage budgets RSI handed it and RSI checks them against the node facts.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

const RUN_FILE = 'opsbot-run.json', CURSOR_FILE = 'opsbot-cursor.json', EVENTS_FILE = 'opsbot-events.jsonl';
const TERMINAL = { completed: 'completed', failed: 'failed', stopped: 'cancelled' };
const UNSUPPORTED = [404, 405, 501, 503];
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const opsbotUrl = (env = process.env) => String(env.OPSBOT_URL ?? 'http://127.0.0.1:18600').replace(/\/+$/u, '');

/** One request to OpsBot; the body as JSON when it parses. */
async function request(env, method, path, body = undefined) {
  const r = await fetch(`${opsbotUrl(env)}/api/v1/runs${path}`, { method, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, ok: r.ok, json, text };
}
const readJson = file => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
const writeJson = (file, v) => { mkdirSync(dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`); renameSync(tmp, file); };
const runOf = state_dir => readJson(join(state_dir, RUN_FILE))?.run_id ?? null;
/** The graph's nodes in dependency order (stable: file order among the ready ones); a node that names none follows the one before it. */
export function graphNodes(doc) {
  const list = Array.isArray(doc?.nodes) ? doc.nodes : [];
  const nodes = list.map((x, i) => ({ id: String(x.id), deps: (x.depends_on ?? (i ? [list[i - 1].id] : [])).map(String), def: x }));
  const order = [], done = new Set();
  while (order.length < nodes.length) {
    const next = nodes.find(x => !done.has(x.id) && x.deps.every(d => done.has(d) || !nodes.some(y => y.id === d)));
    if (!next) return null;
    order.push(next); done.add(next.id);
  }
  return order;
}
/**
 * Node facts for every node of the Run's graph, in dependency order, with `depends_on`; a node that has not started is pending. With the
 * driver's node rows (`/state` → `driver.nodes`, the main graph's nodes; a generator row lists its current children in
 * `subgraph_node_ids`), the current children follow their generator with `parent`, and event facts of nodes neither in the graph nor in
 * the rows (old children a rollback discarded) are left out.
 */
export function graphNodeFacts(times, order, rows = null) {
  const PENDING = { status: 'pending', active_ms: 0, attempts: 0, generation: null };
  if (!rows) {
    if (!order) return times;
    const out = {};
    for (const x of order) out[x.id] = { ...(times[x.id] ?? PENDING), depends_on: x.deps };
    for (const [id, t] of Object.entries(times)) if (!(id in out)) out[id] = t;
    return out;
  }
  const table = Object.fromEntries(rows.map(r => [String(r.id), r])), parentOf = {};
  for (const r of rows) for (const c of r.subgraph_node_ids ?? []) parentOf[c] = String(r.id);
  // the rows are the live state: a node (or a child of a generator) reset into a newer generation is pending until it starts again
  const fact = id => {
    const r = table[id] ?? table[parentOf[id]], gen = typeof r?.gen === 'number' ? r.gen : null, t = times[id];
    return t && !(gen !== null && gen > (t.generation ?? -1)) ? t : { status: table[id]?.status ?? 'pending', active_ms: 0, attempts: table[id]?.attempts ?? 0, generation: gen };
  };
  const out = {};
  for (const x of order ?? rows.map(r => ({ id: String(r.id), deps: (r.depends_on ?? []).map(String) }))) {
    out[x.id] = { ...fact(x.id), depends_on: x.deps };
    for (const c of table[x.id]?.subgraph_node_ids ?? []) out[c] = { ...fact(c), parent: x.id };
  }
  for (const id of Object.keys(table)) if (!(id in out)) out[id] = fact(id);
  return out;
}
/** The Run's node facts: the times from its events, laid out on its graph with the driver's subgraph children. */
async function nodeFacts(env, state_dir, run_id, events, now) {
  const st = await request(env, 'GET', `/${encodeURIComponent(run_id)}/state`).catch(() => null);
  const rows = st?.ok && Array.isArray(st.json?.driver?.nodes) ? st.json.driver.nodes : null;
  return graphNodeFacts(opsbotNodeTimes(events, now), runGraph(state_dir), rows);
}
const runGraph = state_dir => {
  const program = readJson(join(state_dir, RUN_FILE))?.program_path;
  try { return program ? graphNodes(parseYaml(readFileSync(program, 'utf8'))) : null; } catch { return null; }
};
const readEvents = state_dir => {
  const f = join(state_dir, EVENTS_FILE);
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
};

/** The events OpsBot recorded since the last call, kept in the state directory; returns the new ones. */
async function syncEvents(env, state_dir) {
  const run_id = runOf(state_dir);
  if (!run_id) return [];
  const fresh = [];
  let cursor = readJson(join(state_dir, CURSOR_FILE))?.cursor ?? null;
  for (;;) {
    const r = await request(env, 'GET', `/${encodeURIComponent(run_id)}/events?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (!r.ok) throw new Error(`GET events: ${r.status} ${r.text.slice(0, 200)}`);
    const page = r.json?.events ?? [];
    fresh.push(...page);
    if (r.json?.next_cursor) cursor = r.json.next_cursor;
    if (page.length < (r.json?.limit ?? 1000) || !r.json?.next_cursor) break;
  }
  if (fresh.length) appendFileSync(join(state_dir, EVENTS_FILE), fresh.map(e => `${JSON.stringify(e)}\n`).join(''));
  writeJson(join(state_dir, CURSOR_FILE), { cursor });
  return fresh;
}

/** The time two intervals share. */
const overlap = (a, b, pauses) => pauses.reduce((s, [p, q]) => s + Math.max(0, Math.min(b, q) - Math.max(a, p)), 0);
/**
 * spec FR-K03: each node's status and active time from OpsBot's `node_history` events — the latest generation (`gen`) only, each attempt
 * from `started_at` to `finished_at` (still running: to `now`), less the time the Run was paused (`graph_paused` … `graph_resumed`).
 * OpsBot resets `started_at` when a node runs again but keeps the last `finished_at`, so a finish time counts only on a terminal record
 * and only when it is not before the start.
 */
export function opsbotNodeTimes(events, now = Date.now()) {
  const pauses = [];
  let open = null;
  for (const e of events) {
    if (e.event_type === 'graph_paused' && open === null) open = Date.parse(e.timestamp);
    else if (e.event_type === 'graph_resumed' && open !== null) { pauses.push([open, Date.parse(e.timestamp)]); open = null; }
  }
  if (open !== null) pauses.push([open, now]);
  const runs = new Map();
  for (const e of events) {
    if (e.event_type !== 'node_history') continue;
    const d = e.data ?? {}, id = d.node_id, gen = Number(d.gen ?? 0);
    if (typeof id !== 'string') continue;
    let r = runs.get(id);
    if (!r || gen > r.gen) runs.set(id, r = { gen, attempts: new Map(), status: d.status, checkpoint: null });
    if (gen < r.gen) continue;
    // the slice start: the checkpoint before the first attempt of the current generation
    if (d.checkpoint && (!r.checkpoint || Number(d.attempt) === 1)) r.checkpoint = d.checkpoint;
    const a = r.attempts.get(d.attempt) ?? {}, start = d.started_at ? Date.parse(d.started_at) : a.start;
    const end = d.status !== 'running' && d.finished_at && Date.parse(d.finished_at) >= start ? Date.parse(d.finished_at) : d.status === 'running' ? null : a.end ?? null;
    r.attempts.set(d.attempt, { start, end });
    r.status = d.status;
  }
  const out = {};
  for (const [id, r] of runs) {
    let ms = 0;
    for (const a of r.attempts.values()) {
      if (!Number.isFinite(a.start)) continue;
      const end = a.end ?? (r.status === 'running' ? now : a.start);
      ms += Math.max(0, end - a.start - overlap(a.start, end, pauses));
    }
    out[id] = { status: r.status, active_ms: ms, attempts: r.attempts.size, generation: r.gen, ...(r.checkpoint ? { checkpoint: r.checkpoint } : {}) };
  }
  return out;
}

/** OpsBot's events as the loop's live events: the end and the pause the supervisor reads, the rest under their own kind. */
const liveEvent = e => {
  const at = e.timestamp ?? new Date().toISOString(), t = String(e.event_type ?? '');
  if (t === 'graph_completed' || t === 'graph_failed') return { kind: 'run.ended', at, status: t === 'graph_completed' ? 'completed' : 'failed' };
  if (t === 'graph_paused') return { kind: 'run.paused', at };
  if (t === 'node_state') return { kind: 'node.state', at, node: e.data?.node_id ?? null, status: e.data?.status ?? null };
  // OpsBot's own alerts are evidence only; RSI judges the budgets (INV-K2)
  if (t.startsWith('fault.')) return { kind: 'fault', at, rule: t.slice('fault.'.length), node: e.data?.node_id ?? null };
  // the executor's own judgment of a stage budget RSI handed it; RSI checks the figure against the node facts
  if (t === 'budget_exceeded') { const { graph_id, ...d } = e.data ?? {}; return { kind: 'budget.exceeded', at, ...d }; }
  return { kind: `opsbot.${t}`, at };
};
const liveStatus = s => (s === 'paused' ? 'paused' : TERMINAL[s] ?? 'running');

/** spec FR-S17, FR-K03: the Run's facts — status, the node it stopped at, each node's status and active time. No conclusion. */
export async function opsbotRunFacts(state_dir, env = process.env) {
  const run_id = runOf(state_dir);
  if (!run_id) return { schema: 'wrsi.run-facts/v1', run_id: null, status: 'unknown', versions: {}, evidence: [], stop_facts: null };
  await syncEvents(env, state_dir).catch(() => []);
  const got = await request(env, 'GET', `/${encodeURIComponent(run_id)}`);
  const run = got.json?.run ?? got.json ?? {}, status = String(run.status ?? 'unknown'), events = readEvents(state_dir);
  const nodes = await nodeFacts(env, state_dir, run_id, events, Math.max(Date.now(), Date.parse(run.updated_at ?? '') || 0));
  const all = Object.entries(nodes), stop = all.find(([, n]) => n.status === 'failed') ?? all.find(([, n]) => n.status === 'running') ?? null;
  const [node, n] = stop ?? [null, null];
  const failure = node ? [...events].reverse().find(e => e.event_type === 'node_history' && e.data?.node_id === node)?.data?.failure_reason ?? null : null;
  const terminal = TERMINAL[status] ?? null, cause = failure ? String(failure).split('\n')[0].slice(0, 120) : null;
  const started = Date.parse(run.created_at ?? run.started_at ?? ''), ended = Date.parse(run.updated_at ?? run.finished_at ?? '');
  return { schema: 'wrsi.run-facts/v1', run_id, status: terminal ?? (status === 'unknown' ? 'unknown' : 'running'), versions: {},
    evidence: [{ name: 'events', path: EVENTS_FILE }], stop_facts: {
      run_id, terminal, engine_classification: status, stop_reason: status,
      // a subgraph child stops inside its generator's stage
      stop_point: { stage: node ? n.parent ?? node : null, node, attempt: node ? `${node}#${n.attempts}` : null },
      error: node && n.status === 'failed' ? { code: n.status, cause, classification: null, retryable: null, message_digest: null, artifact_ref: null } : null,
      furthest_stage_passed: null, budgets: {}, signature: `${status}:${node ?? '-'}:${cause ?? '-'}`,
      duration_ms: Number.isFinite(ended - started) ? ended - started : null, tokens: { input: null, output: null, cached: null }, nodes } };
}

/** facts@1: the one capability with product code; the commands come from the product declaration. */
export function createAdapter() {
  return { contract: 'wrsi.adapter/2', id: 'opsbot', version: '1.0.0', capabilities: { 'facts@1': { read: async ({ state_dir }) => opsbotRunFacts(state_dir) } } };
}

/**
 * Waits until the Run reaches one of `want` (or a terminal status); returns the status.
 * @param {any} env @param {string} run_id @param {string[]} want
 * @param {{ timeout_ms?: number, poll_ms?: number, also?: (state: any) => boolean }} [o]
 */
async function waitFor(env, run_id, want, { timeout_ms = Infinity, poll_ms = 1000, also = () => true } = {}) {
  const until = Date.now() + timeout_ms;
  for (;;) {
    const r = await request(env, 'GET', `/${encodeURIComponent(run_id)}/state`);
    const s = String(r.json?.status ?? 'unknown');
    if ((want.includes(s) && also(r.json)) || s in TERMINAL) return s;
    if (Date.now() > until) return `timeout:${s}`;
    await sleep(poll_ms);
  }
}

/** @param {string[]} argv @param {{ cwd?: string, env?: NodeJS.ProcessEnv, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io] */
export async function main(argv, io = {}) {
  const ctx = { cwd: io.cwd ?? process.cwd(), env: io.env ?? process.env, stdout: io.stdout ?? process.stdout, stderr: io.stderr ?? process.stderr };
  const opts = {}, pos = [];
  const [cmd, ...rest] = argv;
  const say = v => ctx.stdout.write(`${JSON.stringify(v)}\n`);
  const fail = (m, code = 2) => { ctx.stderr.write(`wrsi-opsbot: ${m}\n`); return code; };
  const unsupported = (op, r) => { say({ unsupported: op, status: r.status, detail: r.text.slice(0, 300) }); return 3; };
  for (let i = 0; i < rest.length; i++) {
    if (['--program', '--work-dir', '--label', '--nodes', '--poll-ms', '--timeout-ms', '--cursor', '--input-dir'].includes(rest[i])) {
      if (!rest[i + 1] || rest[i + 1].startsWith('--')) return fail(`${rest[i]} needs a value`);
      opts[rest[i].slice(2)] = rest[++i];
    } else pos.push(rest[i]);
  }
  const need = n => pos.length >= n && pos.slice(0, n).every(x => typeof x === 'string' && x.length > 0);
  const poll_ms = Number(opts['poll-ms'] ?? ctx.env.OPSBOT_POLL_MS ?? 1000);
  const nodes = opts.nodes ? opts.nodes.split(',').filter(Boolean) : null;
  const theRun = dir => { const id = runOf(resolve(ctx.cwd, dir)); if (!id) throw new Error(`${dir} names no OpsBot Run (${RUN_FILE})`); return id; };
  try {
    switch (cmd) {
      case 'prepare': {
        if (!need(3)) break;
        const ws = resolve(ctx.cwd, pos[0]);
        mkdirSync(ws, { recursive: true });
        writeFileSync(join(ws, 'case.json'), `${JSON.stringify({ case: pos[1], version: pos[2] }, null, 2)}\n`);
        const git = (...a) => execFileSync('git', a, { cwd: ws, env: { ...ctx.env, GIT_TERMINAL_PROMPT: '0' }, stdio: 'ignore' });
        git('init', '-q'); git('add', '-A');
        git('-c', 'user.name=wrsi-opsbot', '-c', 'user.email=wrsi-opsbot@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', `case ${pos[1]}@${pos[2]}`);
        return 0;
      }
      case 'start': {
        if (!need(2)) break;
        const input = resolve(ctx.cwd, pos[0]), state_dir = resolve(ctx.cwd, pos[1]);
        // a Run that already has an OpsBot Run (rewound after a merge, resumed) keeps it
        const had = runOf(state_dir);
        if (had) { say({ run_id: had }); return 0; }
        // the stage budgets RSI hands the executor, when it wrote them into the Run's input directory
        const budgetsFile = opts['input-dir'] ? join(resolve(ctx.cwd, opts['input-dir']), 'budgets.json') : null;
        const budgets = budgetsFile && existsSync(budgetsFile) ? JSON.parse(readFileSync(budgetsFile, 'utf8')) : null;
        const body = { format: 'graph-yaml@1', program_path: resolve(ctx.cwd, opts.program ?? 'graph.yaml'), work_dir: resolve(input, opts['work-dir'] ?? '.'),
          ...(opts.label ? { label: opts.label } : {}), ...(Array.isArray(budgets) && budgets.length ? { budgets } : {}) };
        const r = await request(ctx.env, 'POST', '', body);
        if (!r.ok || typeof r.json?.run_id !== 'string') return fail(`POST /api/v1/runs: ${r.status} ${r.text.slice(0, 300)}`, 1);
        writeJson(join(state_dir, RUN_FILE), { run_id: r.json.run_id, program_path: body.program_path, work_dir: body.work_dir });
        say({ run_id: r.json.run_id });
        return 0;
      }
      case 'drive': {
        if (!need(1)) break;
        const run_id = theRun(pos[0]), first = await request(ctx.env, 'GET', `/${encodeURIComponent(run_id)}/state`);
        // driving a Run that RSI paused (a node budget, a rewind) means letting it go on
        if (first.json?.status === 'paused') { const r = await request(ctx.env, 'POST', `/${encodeURIComponent(run_id)}/resume`, {}); if (!r.ok) return fail(`resume: ${r.status} ${r.text.slice(0, 300)}`, 1); }
        const s = await waitFor(ctx.env, run_id, [], { poll_ms });
        return s === 'completed' ? 0 : 1;
      }
      case 'status': {
        if (!need(1)) break;
        const state_dir = resolve(ctx.cwd, pos[0]), run_id = runOf(state_dir);
        if (!run_id) { say({ run_id: null, status: 'running', events: [], cursor: '0', last_event_at: null, revision: 0 }); return 0; }
        await syncEvents(ctx.env, state_dir);
        // every reader keeps its own position: the events after the caller's cursor (an index into the events read so far)
        const got = await request(ctx.env, 'GET', `/${encodeURIComponent(run_id)}`), all = readEvents(state_dir), fresh = all.slice(Math.max(0, Number(opts.cursor ?? 0) || 0));
        const status = liveStatus(String(got.json?.run?.status ?? got.json?.status ?? 'running'));
        // a running node counts up to now: this machine's clock, or the server's when it is ahead (its last update)
        const now = Math.max(Date.now(), Date.parse(got.json?.run?.updated_at ?? '') || 0);
        say({ run_id, status, events: fresh.map(liveEvent), cursor: String(all.length), last_event_at: all.at(-1)?.timestamp ?? null, revision: all.length, nodes: await nodeFacts(ctx.env, state_dir, run_id, all, now) });
        return 0;
      }
      case 'pause': {
        if (!need(1)) break;
        const run_id = theRun(pos[0]), r = await request(ctx.env, 'POST', `/${encodeURIComponent(run_id)}/pause`, {});
        if (!r.ok) return fail(`pause: ${r.status} ${r.text.slice(0, 300)}`, 1);
        // FR-K02: paused means the Run is paused and none of its sessions runs any more
        for (const until = Date.now() + Number(opts['timeout-ms'] ?? 300_000); ; await sleep(poll_ms)) {
          const run = (await request(ctx.env, 'GET', `/${encodeURIComponent(run_id)}`)).json?.run ?? {};
          if (run.status === 'paused' && !(run.running_count > 0)) return 0;
          if (String(run.status) in TERMINAL) return fail(`the Run ended (${run.status}) instead of pausing`, 1);
          if (Date.now() > until) return fail(`the Run did not pause (${run.status}, ${run.running_count ?? '?'} running)`, 1);
        }
      }
      case 'resume': {
        if (!need(1)) break;
        const r = await request(ctx.env, 'POST', `/${encodeURIComponent(theRun(pos[0]))}/resume`, {});
        return r.ok ? 0 : fail(`resume: ${r.status} ${r.text.slice(0, 300)}`, 1);
      }
      case 'stop': {
        if (!need(1)) break;
        const r = await request(ctx.env, 'POST', `/${encodeURIComponent(theRun(pos[0]))}/stop`, {});
        return r.ok ? 0 : fail(`stop: ${r.status} ${r.text.slice(0, 300)}`, 1);
      }
      case 'rewind': {
        if (!need(2)) break;
        // the request form: RSI's rewind.json (the nodes to reset, the checkpoint to restore, the merged graph); OpsBot resets exactly those
        const reqFile = join(resolve(ctx.cwd, pos[1]), 'rewind.json');
        if (existsSync(reqFile)) {
          const q = JSON.parse(readFileSync(reqFile, 'utf8')), program = q.program ? resolve(ctx.cwd, q.program) : null;
          const r = await request(ctx.env, 'POST', `/${encodeURIComponent(theRun(pos[0]))}/driver/op`, { op: 'rollback', args: { nodes: q.nodes ?? [],
            ...(q.checkpoint ? { checkpoint: q.checkpoint } : {}), ...(program ? { program_path: program } : {}) } });
          if (UNSUPPORTED.includes(r.status)) return unsupported('rollback', r);
          if (!r.ok) return fail(`rollback: ${r.status} ${r.text.slice(0, 300)}`, 1);
          const res = r.json?.result ?? r.json ?? {};
          if (program) writeJson(join(resolve(ctx.cwd, pos[0]), RUN_FILE), { ...readJson(join(resolve(ctx.cwd, pos[0]), RUN_FILE)), program_path: program });
          say({ schema: 'wrsi.rewind-receipt/v1', reset: Array.isArray(res.reset) ? res.reset : [], restored: res.restored ?? null, discarded: Array.isArray(res.discarded) ? res.discarded : [],
            generation: res.generation ?? null });
          return 0;
        }
        const requested = nodes ?? [pos[1]];
        const r = await request(ctx.env, 'POST', `/${encodeURIComponent(theRun(pos[0]))}/driver/op`, { op: 'rollback', args: { nodes: requested,
          ...(opts.program ? { program_path: resolve(ctx.cwd, opts.program) } : {}) } });
        if (UNSUPPORTED.includes(r.status)) return unsupported('rollback', r);
        if (!r.ok) return fail(`rollback: ${r.status} ${r.text.slice(0, 300)}`, 1);
        const res = r.json?.result ?? r.json ?? {};
        // the Run now follows the merged graph: its status reads that graph's nodes
        if (opts.program) writeJson(join(resolve(ctx.cwd, pos[0]), RUN_FILE), { ...readJson(join(resolve(ctx.cwd, pos[0]), RUN_FILE)), program_path: resolve(ctx.cwd, opts.program) });
        say({ schema: 'wrsi.rewind-receipt/v1', requested, reset: Array.isArray(res.reset) ? res.reset : [], restored: res.restored ?? null, generation: res.generation ?? null });
        return 0;
      }
      case 'replay': {
        if (!need(3)) break;
        // only a slice RSI prepared: graph.yaml and slice.json in the input directory; the executor restores its start and runs it
        const input = resolve(ctx.cwd, pos[0]), state_dir = resolve(ctx.cwd, pos[1]), art = pos[3] ? resolve(ctx.cwd, pos[3]) : null;
        if (!existsSync(join(input, 'slice.json'))) { say({ unsupported: `replay needs a slice (slice.json) in ${pos[0]}` }); return 3; }
        const m = JSON.parse(readFileSync(join(input, 'slice.json'), 'utf8')), work = join(input, 'work');
        // a slice without a start runs from the Run's start in the work directory RSI laid out; one with a start is restored by OpsBot
        const restore = m.start ? { run_id: m.run_id, checkpoint: m.start.checkpoint } : null;
        if (!restore && !existsSync(work)) return fail(`a slice without a start needs its work directory ${work}`, 1);
        // RSI's graph has the nodes only; the product graph's own settings (agents_dir, variables, …) come with it, agents_dir resolved
        // against the product graph as OpsBot resolves it (default ../agents), so the slice finds the arm's agents
        let program_path = join(input, 'graph.yaml');
        if (opts.program) {
          const product = resolve(ctx.cwd, opts.program), own = parseYaml(readFileSync(product, 'utf8')) ?? {}, { nodes: _n, work_dir: _w, ...settings } = own;
          const agents = resolve(dirname(product), typeof own.agents_dir === 'string' && own.agents_dir ? own.agents_dir : '../agents');
          mkdirSync(state_dir, { recursive: true });
          program_path = join(state_dir, 'slice-graph.yaml');
          writeFileSync(program_path, JSON.stringify({ ...settings, ...(existsSync(agents) ? { agents_dir: agents } : {}), nodes: parseYaml(readFileSync(join(input, 'graph.yaml'), 'utf8')).nodes }));
        }
        const r = await request(ctx.env, 'POST', '', { format: 'graph-yaml@1', program_path, work_dir: work, params: m.params ?? {}, ...(restore ? { restore } : {}) });
        if (restore && UNSUPPORTED.includes(r.status)) return unsupported('restore', r);
        const run_id = r.json?.run_id;
        if (!r.ok || typeof run_id !== 'string') return fail(`POST /api/v1/runs (slice): ${r.status} ${r.text.slice(0, 300)}`, 1);
        // an executor that ignores `restore` would run the slice on an empty work directory: without `restored` the slice Run goes
        if (restore && !r.json?.restored) { await request(ctx.env, 'DELETE', `/${encodeURIComponent(run_id)}`).catch(() => null); return unsupported('restore', r); }
        mkdirSync(state_dir, { recursive: true });
        writeJson(join(state_dir, RUN_FILE), { run_id, slice_of: m.run_id, program_path, work_dir: work });
        if (art) { mkdirSync(art, { recursive: true }); writeJson(join(art, 'slice-restore.json'), { checkpoint: r.json?.restored?.checkpoint ?? null, excluded: r.json?.restored?.excluded ?? [], prefix: m.prefix ?? [] }); }
        const s = await waitFor(ctx.env, run_id, [], { poll_ms });
        if (art) { const facts = await opsbotRunFacts(state_dir, ctx.env); writeJson(join(art, 'stop-facts.json'), facts.stop_facts); }
        // facts read: the slice Run and its work directory go; a failed one stays for the evidence
        if (s === 'completed') { await request(ctx.env, 'DELETE', `/${encodeURIComponent(run_id)}`).catch(() => null); rmSync(work, { recursive: true, force: true }); }
        return s === 'completed' ? 0 : 1;
      }
      case 'structure': {
        if (!need(2)) break;
        const ws = resolve(ctx.cwd, pos[0]), program = resolve(ws, opts.program ?? 'graph.yaml'), out = resolve(ctx.cwd, pos[1]);
        const doc = parseYaml(readFileSync(program, 'utf8')), order = graphNodes(doc);
        if (!order) return fail(`${relative(ws, program)}: the graph has a cycle`, 1);
        // the agents a node names (executor, acceptance.verifier) are files of the graph's agents_dir (OpsBot's default ../agents): the node's content
        const agents = resolve(dirname(program), typeof doc?.agents_dir === 'string' && doc.agents_dir ? doc.agents_dir : '../agents');
        const content = def => [...new Set([def.executor, def.verifier, def.acceptance?.verifier].filter(a => typeof a === 'string' && a))]
          .map(a => join(agents, `${a}.md`)).filter(f => existsSync(f)).map(f => relative(ws, f));
        // the graph's own settings (all but its nodes and the work directory a Run is given) act on every node: Γ carries them
        const { nodes: _nodes, work_dir: _work, ...settings } = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
        const gamma = { document: { dsl: '1.0.0', namespace: 'opsbot', name: basename(program).replace(/\.[^.]+$/u, ''), version: '1', metadata: { 'wrsi.declared_in': [relative(ws, program)], 'wrsi.graph': settings } },
          do: order.map(x => { const files = content(x.def);
            return { [x.id]: { call: 'agent', metadata: { 'wrsi.node': x.id, 'wrsi.depends_on': x.deps, 'wrsi.definition': x.def, 'opsbot.depends_on': x.deps, 'opsbot.node': JSON.stringify(x.def),
              ...(files.length ? { 'wrsi.content': { context: files } } : {}) } } }; }) };
        writeJson(join(out, 'gamma.json'), gamma);
        return 0;
      }
      case 'export': {
        if (!need(2)) break;
        const state_dir = resolve(ctx.cwd, pos[0]), out = resolve(ctx.cwd, pos[1]), run_id = theRun(pos[0]);
        mkdirSync(out, { recursive: true });
        const facts = await opsbotRunFacts(state_dir, ctx.env);
        writeJson(join(out, 'stop-facts.json'), facts.stop_facts);
        const t = await request(ctx.env, 'POST', `/${encodeURIComponent(run_id)}/export`, {});
        if (UNSUPPORTED.includes(t.status)) return unsupported('export', t);
        if (!t.ok || typeof t.json?.task_id !== 'string') return fail(`export: ${t.status} ${t.text.slice(0, 300)}`, 1);
        const task = `/${encodeURIComponent(run_id)}/export/${encodeURIComponent(t.json.task_id)}`;
        let done = false;
        for (const until = Date.now() + Number(opts['timeout-ms'] ?? 600_000); Date.now() < until; await sleep(poll_ms)) {
          const g = await request(ctx.env, 'GET', task);
          if (g.json?.status === 'error') return fail(`export failed: ${String(g.json.error ?? '').slice(0, 300)}`, 1);
          if (g.json?.status === 'done') { done = true; break; }
        }
        if (!done) return fail('export did not finish in time', 1);
        // the bundle comes once, as a zip; it is evidence, and its trace is the run's projection by RSI's bundle source (FR-S17)
        const zip = await fetch(`${opsbotUrl(ctx.env)}/api/v1/runs${task}/download`);
        if (!zip.ok) return fail(`export download: ${zip.status}`, 1);
        const file = join(out, 'bundle.zip');
        writeFileSync(file, Buffer.from(await zip.arrayBuffer()));
        mkdirSync(join(out, 'bundle'), { recursive: true });
        execFileSync('unzip', ['-q', '-o', file, '-d', join(out, 'bundle')]);
        try {
          const { workflowBundleSource } = await import('@evolution/evaluation');
          const src = workflowBundleSource({ roots: [join(out, 'bundle')], product: 'cannbot-glacier' }), page = await src.list({ cursor: null, limit: 1 });
          if (page.items[0]) writeJson(join(out, 'trace.otlp.json'), await src.read(page.items[0]));
        } catch (e) { ctx.stderr.write(`wrsi-opsbot: the bundle did not project to a trace: ${e.message}\n`); }
        return 0;
      }
      default: break;
    }
  } catch (e) { return fail(e.message, 1); }
  return fail('usage: wrsi-opsbot prepare|start|drive|status|pause|resume|stop|rewind|replay|export … (see lib/opsbot-adapter.mjs)');
}
