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
 * A local run of workflow-rsi's `wie loop` controlling OpsBot, with a mock OpsBot and a fake GitCode that stay up. It needs a workflow-rsi
 * checkout (built), named by the environment variable WRSI_REPO:
 *
 *   node test/loop/demo.mjs setup <dir>     the product repository (a Glacier-like graph whose kernel-impl takes 90 simulated
 *                                                      minutes), the scripted diagnosis and fix agents, config/wie.config.json, the admitted
 *                                                      policy (a stop on a stage budget is an overrun request on workflows/**), the loop config (kernel-impl
 *                                                      budget 45 m) and <dir>/env.sh
 *   node test/loop/demo.mjs serve <dir>     the mock OpsBot (simulated time ×300) and the fake GitCode, until Ctrl-C
 *   node test/loop/demo.mjs merge <dir> [n] a person merging PR n (default: the latest open one)
 *
 * In another terminal: `source <dir>/env.sh`, `wie loop start abs baseline --loop-config "$DEMO/glacier.loop.json"`, `wie loop watch <id>`;
 * once the loop waits for the merge, `demo.mjs merge <dir>` and `wie loop tick`. The agents are scripts (no model behind them).
 * `wie serve` (with env.sh sourced) starts the local server and prints the address of its loop page.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { startMockOpsbot } from '../mock-opsbot.mjs';
import { startFakeGitCode } from './fake-gitcode.mjs';

const PKG = resolve(import.meta.dirname, '..', '..'), REPO = process.env.WRSI_REPO ? resolve(process.env.WRSI_REPO) : null;
const GIT_ENV = { GIT_AUTHOR_NAME: 'demo', GIT_AUTHOR_EMAIL: 'demo@localhost', GIT_COMMITTER_NAME: 'demo', GIT_COMMITTER_EMAIL: 'demo@localhost', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim();
const say = s => process.stdout.write(`${s}\n`);

/**
 * A graph with Glacier's op-develop shape: design, the tiling node, the node that writes the kernel subgraph file, `kernel-impl` as a
 * `task_type: subgraph` node (OpsBot mounts that file; its children carry the time: 20 + 70 = 90 simulated minutes), the white-box gate
 * and fix-findings in parallel, then doc-gen.
 */
export const DEMO_GRAPH = `# mock: each node's simulated active time; the ids and the subgraph follow op-develop
nodes:
  - id: design
    depends_on: []
    mock: { active_ms: 600000 }
  - id: write-tiling-ut
    depends_on: [design]
    mock: { active_ms: 900000 }   # write-tiling-ut
  - id: generate-kernel-subgraph
    depends_on: [write-tiling-ut]
    mock:
      active_ms: 120000
      writes:
        .workflow/kernel-sub-graph.yaml: "nodes:\\n  - id: b1-gen\\n    mock: { active_ms: 1200000 }\\n  - id: b1-run\\n    depends_on: [b1-gen]\\n    mock: { active_ms: 4200000 }   # b1-run\\n"
  - id: kernel-impl
    task_type: subgraph
    file: .workflow/kernel-sub-graph.yaml
    depends_on: [generate-kernel-subgraph]
  - id: whitebox-gate
    depends_on: [kernel-impl]
    mock: { active_ms: 900000 }   # whitebox-gate
  - id: fix-findings
    depends_on: [kernel-impl]
    mock: { active_ms: 1200000 }
  - id: doc-gen
    depends_on: [whitebox-gate, fix-findings]
    mock: { active_ms: 300000 }   # doc-gen
`;

export const DIAG_AGENT = `console.log('\`\`\`json\\n' + JSON.stringify({ schema: 'wrsi.diagnosis/v1', stop_ref: 'kernel-impl', disposition: 'engine_fix', layer: 'contract',
  root_cause: 'kernel-impl 在旧产物上重复构建与回归：先跑测试、再发现产物过期、再重建重测',
  locations: [{ path: 'workflows/op-develop.yaml', line: 1 }], scope_paths: ['workflows/op-develop.yaml'],
  reproduction: { kind: 'unit_test', command: 'true' }, fix_outline: '把产物新鲜度检查前移，确认产物最新后再跑回归', confidence: 0.8, evidence_refs: [] }) + '\\n\`\`\`');`;

// the fix: the tiling node's own time, and the run node of the kernel subgraph the generator writes (90 → 30 minutes for the stage)
export const FIX_AGENT = `const fs = require('node:fs');
let text = fs.readFileSync('workflows/op-develop.yaml', 'utf8');
text = text.replace('active_ms: 900000 }   # write-tiling-ut', 'active_ms: 300000 }   # write-tiling-ut').replace('active_ms: 4200000 }   # b1-run', 'active_ms: 600000 }   # b1-run');
fs.writeFileSync('workflows/op-develop.yaml', text);
console.log('\`\`\`json\\n' + JSON.stringify({ spec: { schema: 'wrsi.change-spec/v1', problem: 'kernel-impl 在旧产物上重复构建与回归', applies_when: ['产物已是最新'],
  not_affected: ['确需重建的轮次'], behavior_change: '先确认产物新鲜度，再跑回归', acceptance: [{ id: 'A' + 'X', given: '同一输入', expect: '原验收通过且更快' }] },
  test_command: 'true', summary: 'kernel-impl 先确认产物新鲜度再回归' }) + '\\n\`\`\`');`;

/** The same fix plus a change to doc-gen, a node outside the slice the eval agent froze. */
export const FIX_AGENT_OUTSIDE_SLICE = FIX_AGENT.replace(".replace('active_ms: 4200000 }   # b1-run', 'active_ms: 600000 }   # b1-run')",
  ".replace('active_ms: 4200000 }   # b1-run', 'active_ms: 600000 }   # b1-run').replace('active_ms: 300000 }   # doc-gen', 'active_ms: 200000 }   # doc-gen')");

/** A fix that touches no node: only the graph's own max_parallel, which acts on every node. */
export const FIX_AGENT_SETTINGS = FIX_AGENT.replace(".replace('active_ms: 900000 }   # write-tiling-ut', 'active_ms: 300000 }   # write-tiling-ut').replace('active_ms: 4200000 }   # b1-run', 'active_ms: 600000 }   # b1-run')",
  ".replace('nodes:', 'max_parallel: 4\\nnodes:')");

/** The overrun request's eval agent: the slice covers the tiling node, the subgraph writer and the stage. */
export const EVAL_AGENT = `require('node:fs').writeFileSync('overrun-slice.json', JSON.stringify({ nodes: ['write-tiling-ut', 'generate-kernel-subgraph', 'kernel-impl'],
  reason: 'the stage, the node that writes its subgraph and the tiling node the diagnosis names' }));`;
/** An eval agent that leaves the stage out: the base cannot reproduce the overrun on its slice. */
export const EVAL_AGENT_WRONG_SLICE = `require('node:fs').writeFileSync('overrun-slice.json', JSON.stringify({ nodes: ['write-tiling-ut'], reason: 'only the tiling node' }));`;

/** The policy a person admits: completed is S0, any other end F5; a stop on a stage budget is an overrun request on the graph. */
export const DEMO_POLICY = { schema: 'wrsi.policy/v1', kind: 'policy', id: 'glacier-loop',
  stop_families: [{ family: 'S0', match: [{ type: 'json-pointer', artifact: 'stop-facts.json', pointer: '/terminal', op: 'eq', value: 'completed' }] },
    { family: 'F5', match: [{ type: 'json-pointer', artifact: 'stop-facts.json', pointer: '/terminal', op: 'exists' }] }],
  unmapped_family: 'F14',
  routes: { overrun: { allowed_axes: ['structure', 'node.context', 'tools', 'unmapped'], allowed_paths: ['workflows/**'],
    acceptance: { metric: 'active_ms', k: 1, min_gain: 0.2 } } } };

/** Lays out <dir>; returns what env.sh exports. */
export async function setup(dir, { opsbotPort = 18600, gitcodePort = 18601, serverPort = 18602, budget = '45m', fixAgent = FIX_AGENT, evalAgent = EVAL_AGENT } = {}) {
  if (!REPO) throw new Error('WRSI_REPO must name a workflow-rsi checkout');
  dir = resolve(dir);
  // the agents' sandbox denies the directory of wie.config.json (FR-255), so the config has a directory of its own
  const config = join(dir, 'config');
  if (existsSync(join(config, 'wie.config.json'))) throw new Error(`${dir} is set up already`);
  const bin = join(dir, 'bin'), product = join(dir, 'product'), agents = join(dir, 'agents'), infra = join(dir, 'infra');
  for (const d of [bin, join(product, 'workflows'), agents, config]) mkdirSync(d, { recursive: true });
  for (const [name, file] of [['wie', join(REPO, 'bin', 'wie.mjs')], ['wrsi-opsbot', join(PKG, 'bin', 'wrsi-opsbot.mjs')]]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`); chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(product, 'workflows', 'op-develop.yaml'), DEMO_GRAPH);
  writeFileSync(join(product, 'product.json'), readFileSync(join(PKG, 'product.json')));
  git(product, 'init', '-q', '-b', 'main'); git(product, 'add', '-A'); git(product, 'commit', '-q', '-m', 'glacier (demo)');
  git(product, 'config', 'receive.denyCurrentBranch', 'ignore');
  writeFileSync(join(agents, 'diag.cjs'), DIAG_AGENT); writeFileSync(join(agents, 'fix.cjs'), fixAgent); writeFileSync(join(agents, 'eval.cjs'), evalAgent);
  writeFileSync(join(config, 'token'), 'demo\n');
  const agent = file => ({ argv: [process.execPath, join(agents, file), '{request}'], parser: 'plain', timeout_s: 120 });
  const c = { infra_root: infra, registry_root: join(infra, 'registry'), business: 'gl', actor: 'demo',
    adapter: { module: join(PKG, 'lib', 'opsbot-adapter.mjs'), declaration: join(product, 'product.json') },
    gitcode: { base_url: `http://127.0.0.1:${gitcodePort}`, token_file: join(config, 'token'), push: { mode: 'same-repo', remote: product }, target: { owner: 'o', repo: 'r', ref: 'main' } },
    agents: { diag: agent('diag.cjs'), fixer: agent('fix.cjs'), eval: agent('eval.cjs') },
    server: { data_root: join(dir, 'server'), port: serverPort, key_file: join(config, 'server.key') } };
  writeFileSync(join(config, 'wie.config.json'), JSON.stringify(c, null, 2));
  const { openSpace } = await import(join(REPO, 'lib', 'rsi.mjs'));
  const reg = await openSpace(c), admin = { id: 'demo', business: 'gl', role: 'admin' };
  const r = await reg.register({ business: 'gl', kind: 'policy', asset_id: 'glacier-loop', media_type: 'application/json', dependencies: [], visibility: 'infra-only',
    author: { kind: 'human', id: 'demo' }, content: JSON.stringify(DEMO_POLICY) }, admin);
  await reg.submit(r.uri, admin); await reg.admit(r.uri, { mode: 'human', validation_refs: ['reviewed'] }, admin);
  writeFileSync(join(dir, 'glacier.loop.json'), JSON.stringify({ schema: 'wrsi.loop/v1',
    workflow: { id: 'glacier', repo: product, branch: 'main', engine_dir: '.', build: { command: 'true' } },
    run: { budgets: [{ stage: 'kernel-impl', active: budget, when: 'passed' }], timeouts: { run_wall_clock: '30m', stall: '10m' } }, monitor: { poll_ms: 500 }, policy: { ref: r.uri },
    diagnose: { agent: { profile: 'diag' } }, fix: { agent: { profile: 'fixer' }, require: [], max_attempts: 1 }, validate: { overrun: { agent: { profile: 'eval' }, attempts: 2 } },
    loop: { max_iterations: 3 } }, null, 2));
  const env = { DEMO: dir, PATH: `${bin}:$PATH`, WIE_CONFIG: join(config, 'wie.config.json'), OPSBOT_URL: `http://127.0.0.1:${opsbotPort}`, OPSBOT_POLL_MS: '200' };
  writeFileSync(join(dir, 'env.sh'), Object.entries(env).map(([k, v]) => `export ${k}="${v}"`).join('\n') + '\n');
  writeFileSync(join(dir, 'demo.json'), JSON.stringify({ opsbotPort, gitcodePort }, null, 2));
  return env;
}

async function main([cmd, dir, n]) {
  if (!dir) { say('usage: demo.mjs setup|serve|merge <dir> [pr]'); return 2; }
  dir = resolve(dir);
  if (cmd === 'setup') {
    await setup(dir);
    say(`ready under ${dir}\n\n1) terminal A:  node ${join(PKG, 'test', 'loop', 'demo.mjs')} serve ${dir}`);
    say(`2) terminal B:  source ${join(dir, 'env.sh')}\n                wie loop start abs baseline --loop-config "$DEMO/glacier.loop.json"\n                wie loop watch <loop_id>`);
    say(`3) when the loop waits for the merge:  node ${join(PKG, 'test', 'loop', 'demo.mjs')} merge ${dir}  then  wie loop tick`);
    say(`4) the loop page:  wie serve  (env.sh sourced), then open the printed loop page address`);
    return 0;
  }
  const cfg = JSON.parse(readFileSync(join(dir, 'demo.json'), 'utf8'));
  if (cmd === 'serve') {
    const stamp = s => say(`${new Date().toISOString().slice(11, 19)} ${s}`);
    const ops = await startMockOpsbot({ root: join(dir, 'opsbot'), port: cfg.opsbotPort, tick_ms: 30_000, real_ms: 100, log: l => stamp(`opsbot  ${l}`) });
    const gc = await startFakeGitCode({ product: join(dir, 'product'), port: cfg.gitcodePort, log: l => stamp(`gitcode ${l}`) });
    say(`mock OpsBot ${ops.url} (simulated time ×300), fake GitCode ${gc.url}; Ctrl-C to stop`);
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await ops.close(); await gc.close(); process.exit(0); });
    return new Promise(() => {});
  }
  if (cmd === 'merge') {
    const base = `http://127.0.0.1:${cfg.gitcodePort}`;
    const pick = n ?? await (async () => { for (let k = 30; k >= 11; k--) { const r = await fetch(`${base}/api/v5/repos/o/r/pulls/${k}`); if (r.ok && (await r.json()).state === 'open') return String(k); } return null; })();
    if (!pick) { say('no open PR'); return 1; }
    const r = await fetch(`${base}/_demo/merge/${pick}`, { method: 'POST' });
    say(r.ok ? `PR #${pick} merged; now: wie loop tick` : `merge failed: ${r.status} ${await r.text()}`);
    return r.ok ? 0 : 1;
  }
  say(`unknown command ${cmd}`); return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) process.exitCode = await main(process.argv.slice(2));
