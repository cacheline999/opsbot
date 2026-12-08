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
 * A fake GitCode for local runs and tests: the pull-request routes the loop uses (open, read with state / mergeable / head / body / merge
 * commit, update the body, list comments) over a local product repository, plus `POST /_demo/merge/<n>`, which fast-forwards the
 * repository's main to the PR branch and marks the PR merged, as a person merging it would.
 */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';

const GIT_ENV = { GIT_AUTHOR_NAME: 'demo', GIT_AUTHOR_EMAIL: 'demo@localhost', GIT_COMMITTER_NAME: 'demo', GIT_COMMITTER_EMAIL: 'demo@localhost', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim();

export async function startFakeGitCode({ product, port = 0, log = () => {} }) {
  const pr = { created: [], pulls: {} };
  const head = n => { try { return git(product, 'rev-parse', `refs/heads/${pr.pulls[n].head}`); } catch { return null; } };
  const show = n => ({ number: n, html_url: `http://127.0.0.1/o/r/pull/${n}`, state: pr.pulls[n].state, mergeable: true, body: pr.pulls[n].body, title: pr.pulls[n].title,
    merged_at: pr.pulls[n].state === 'merged' ? pr.pulls[n].merged_at : null, merge_commit_sha: pr.pulls[n].state === 'merged' ? pr.pulls[n].merge_commit : null,
    head: { ref: pr.pulls[n].head, sha: head(n) }, base: { ref: 'main' } });
  const server = createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const send = (code, v) => { res.statusCode = code; res.end(JSON.stringify(v)); };
      const path = new URL(req.url ?? '/', 'http://x').pathname, merge = /^\/_demo\/merge\/(\d+)/u.exec(path);
      if (merge && req.method === 'POST') {
        const n = Number(merge[1]);
        if (!pr.pulls[n] || pr.pulls[n].state !== 'open') return send(409, { detail: `PR ${n} is not open` });
        git(product, 'merge', '-q', '--ff-only', pr.pulls[n].head);
        Object.assign(pr.pulls[n], { state: 'merged', merged_at: new Date().toISOString(), merge_commit: git(product, 'rev-parse', 'main') });
        log(`PR #${n} merged into main (${pr.pulls[n].merge_commit.slice(0, 12)})`);
        return send(200, show(n));
      }
      if (req.method === 'POST' && /\/pulls\/?$/u.test(path)) {
        const n = 11 + pr.created.length, b = JSON.parse(body);
        pr.created.push(b); pr.pulls[n] = { state: 'open', head: b.head, body: b.body, title: b.title };
        log(`PR #${n} opened: ${b.title} (${b.head})`);
        return send(201, show(n));
      }
      const m = /\/pulls\/(\d+)(\/comments)?/u.exec(path), n = Number(m?.[1]);
      if (!pr.pulls[n]) return send(404, {});
      if (req.method === 'PATCH') { const b = JSON.parse(body || '{}'); if (typeof b.body === 'string') pr.pulls[n].body = b.body; return send(200, show(n)); }
      return send(200, m[2] ? [] : show(n));
    });
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { pr, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r(undefined)); }) };
}
