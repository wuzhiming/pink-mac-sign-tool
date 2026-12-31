const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const { BuildService } = require('../build-service');
const { createBuildRouter } = require('../build-api');
const { createGitHub, downloads, summarizeJobs } = require('../build-github');

const sha = 'a'.repeat(40);
const committedAt = '2026-01-02T03:04:05Z';
function run(id, status = 'completed') {
    const time = new Date(Date.now() - id * 1000).toISOString();
    return { id, status, head_branch: 'main', head_sha: sha, run_number: id, run_attempt: 1,
        created_at: time, updated_at: time, conclusion: status === 'completed' ? 'success' : null };
}

function mock() {
    return {
        sent: [], runsData: [], logs: [], reads: 0,
        async branches() { this.reads++; return [{ name: 'main', sha }]; },
        async revision() { return { version: null, committedAt: null }; },
        async head() { return sha; },
        async dispatch(task) {
            this.sent.push(task);
            const id = this.sent.length;
            this.runsData.push(run(id, 'in_progress'));
            return id;
        },
        async runs() { return [...this.runsData]; },
        async jobs(id) {
            return { windows: { jobId: id * 2, status: 'success', downloads: {} },
                macos: { jobId: id * 2 + 1, status: 'success', downloads: {} } };
        },
        async links(id) { this.logs.push(id); return { zip: 'https://download.cocos.org/pink/PinK-' + id + '.zip' }; }
    };
}

async function setup(t, github = mock()) {
    const service = new BuildService(':memory:', github);
    const app = express();
    app.use('/api/builds', createBuildRouter(service));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + '/api/builds';
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await service.close();
    });
    const post = (args, key, headers) => fetch(base, { method: 'POST', body: JSON.stringify(args),
        headers: { 'Content-Type': 'application/json', ...(key && { 'Idempotency-Key': key }), ...headers } });
    const get = async query => (await fetch(base + query)).json();
    return { service, github, post, get, base };
}

test('gh 分页读取分支，按文件筛选，触发时显式关闭公证且不传 Team', async () => {
    const calls = [];
    const api = createGitHub(async args => {
        calls.push(args);
        if (args[0].includes('/branches')) return JSON.stringify([[{ name: 'old', commit: { sha } }],
            [{ name: 'feat/test', commit: { sha } }, { name: 'main', commit: { sha } }]]);
        if (args[0] === 'graphql') return JSON.stringify({ data: { repository: {
            b0: null, p0: { text: '{"pinkVersion":"0.0.1.0"}' },
            b1: { oid: sha }, p1: { text: 'invalid' },
            b2: { oid: sha }, p2: { text: '{"pinkVersion":"0.0.2.6","version":"1.145.3"}' }, c2: { committedDate: committedAt }
        } } });
        return '{"workflow_run_id":12345678901}';
    });
    assert.deepEqual(await api.branches(), [
        { name: 'main', sha, version: '0.0.2.6', committedAt },
        { name: 'feat/test', sha, version: null, committedAt: null }
    ]);
    assert.ok(calls[1].at(-1).includes(sha + ':product.json'));
    assert.ok(calls[1].at(-1).includes('c2:object(expression:"' + sha + '"){... on Commit{committedDate}}'));
    assert.match(calls[1].at(-1), /\.github\/workflows\/pink-release-ext\.yml/);
    assert.equal(await api.dispatch({ branch: 'feat/test', platform: 'both', notarize: false, team: 'QA' }), 12345678901);
    assert.ok(calls[2].includes('ref=feat/test'));
    assert.ok(calls[2].includes('inputs[notarize]=false'));
    assert.ok(calls[2].includes('inputs[platform]=both'));
    assert.doesNotMatch(calls[2].join(' '), /team|QA/i);
});

test('旧任务重跑出现在第二页时，首次同步仍能发现运行中的任务和最近完成的安装包', async t => {
    const old = new Date(Date.now() - 10 * 86400000).toISOString();
    const first = Array.from({ length: 100 }, (_, i) => ({ ...run(200 - i), created_at: old, updated_at: old }));
    const second = [
        { ...run(2, 'in_progress'), created_at: old, run_attempt: 2 },
        { ...run(1), created_at: old, run_attempt: 3 }
    ];
    const api = createGitHub(async ([path]) => {
        const page = new URL(path, 'https://api.github.com').searchParams.get('page');
        return JSON.stringify({ workflow_runs: page === '1' ? first : second });
    });
    const github = mock();
    github.runs = api.runs;
    const { service } = await setup(t, github);
    await service.submit({});
    await service.syncing;
    const { running, queue, history } = service.list(1);
    assert.equal(github.sent.length, 0);
    assert.equal(queue.length, 1);
    assert.deepEqual(running.map(task => task.runId), [2]);
    assert.deepEqual(history.map(task => task.runId), [1]);
});

test('构建跳过时优先展示后续准备步骤的失败，并保留另一平台的下载', async t => {
    const { github, service } = await setup(t);
    github.runsData = [{ ...run(1), conclusion: 'failure' }];
    github.jobs = async () => summarizeJobs([
        { id: 10, name: 'release / build-windows / prepare / first', conclusion: 'success' },
        { id: 11, name: 'release / build-windows / prepare / second', conclusion: 'failure' },
        { id: 12, name: 'release / build-windows / build-windows', conclusion: 'skipped' },
        { id: 13, name: 'release / build-macos / build-macos', conclusion: 'success' }
    ]);
    await service.requestSync(true);
    await Promise.all(service.fetching.values());
    const [task] = service.list(1).history;
    assert.equal(task.jobs.windows.status, 'failure');
    assert.equal(task.jobs.windows.jobId, 11);
    assert.ok(task.jobs.macos.downloads.zip);
    assert.deepEqual(github.logs, [13]);
});

test('重查已结束却仍显示准备中的旧缓存，修正后继续复用缓存', async t => {
    const { github, service } = await setup(t);
    const jobs = [
        { id: 1, name: 'release / build-macos / prepare', conclusion: 'success' },
        { id: 2, name: 'release / build-macos / build-macos', conclusion: 'skipped' }
    ];
    const stale = summarizeJobs(jobs);
    assert.equal(stale.macos.status, 'preparing');
    const completed = run(101);
    github.runsData = [completed];
    service.save({ id: 'cached', runId: 101, sha, attempt: 1, status: 'success',
        completedAt: completed.updated_at, jobs: stale });
    let reads = 0;
    github.jobs = async (id, ended) => {
        reads++;
        return summarizeJobs(jobs, ended);
    };
    await service.requestSync(true);
    await service.requestSync(true);
    assert.equal(service.get('cached').jobs.macos.status, 'skipped');
    assert.equal(reads, 1);
});

test('只提取对应平台的 CDN 安装包，忽略元数据和其他地址', () => {
    const base = 'https://download.cocos.org/pink/PinK-darwin-arm64-1-2-3';
    const log = [base + '.dmg', base + '.zip', base + '.zip.json', base + '.dmg.zip',
        base.replace('cocos.org', 'example.com') + '.zip', base.replace('darwin', 'win32') + '.zip'].join('\r\n');
    assert.deepEqual(downloads(log, 'macos'), { dmg: base + '.dmg', zip: base + '.zip' });
    const jobs = summarizeJobs([
        { name: 'release / build-macos / pin-cli / resolve', conclusion: 'success' },
        { name: 'release / build-macos / build-macos', status: 'in_progress', started_at: 'start', id: 3 },
        { name: 'release / build-windows / pin-cli / resolve', conclusion: 'failure' },
        { name: 'release / build-windows / build-windows', conclusion: 'skipped' }
    ]);
    assert.equal(jobs.macos.startedAt, 'start');
    assert.equal(jobs.macos.jobId, 3);
    assert.equal(jobs.windows.status, 'failure');
});

test('HTTP 默认值、分支校验、跨站限制、幂等重试和 Team', async t => {
    const { service, github, post, get } = await setup(t);
    assert.deepEqual((await get('/branches')).branches, [{ name: 'main', sha }]);
    for (const args of [{ branch: 'old' }, { platform: 'linux' }, { platform: 'windows', notarize: true },
        { team: 't'.repeat(33) }, { notarize: 'false' }, { ref: 'main' }]) {
        assert.equal((await post(args)).status, 400);
    }
    assert.equal((await post({}, null, { origin: 'https://example.org' })).status, 403);
    assert.equal((await post({}, null, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal(github.sent.length, 0);
    const responses = await Promise.all([post({}, 'key'), post({}, 'key')]);
    const [a, b] = await Promise.all(responses.map(r => { assert.equal(r.status, 202); return r.json(); }));
    assert.equal(a.id, b.id);
    await service.syncing;
    assert.equal(github.sent.length, 1);
    assert.equal(github.sent[0].platform, 'both');
    assert.equal(github.sent[0].notarize, false);
    assert.equal((await get('/' + a.id)).runId, 1);
    assert.equal((await post({ team: 'QA' }, 'key')).status, 409);
    const next = await (await post({ team: ' QA ', platform: 'macos', notarize: true })).json();
    assert.equal(next.position, 1);
    assert.equal(next.team, 'QA');
    assert.equal(github.reads, 1);
});

test('入队时保存版本和提交时间，实际构建的 SHA 变化时更新两者', async t => {
    const { github, service, get, post } = await setup(t);
    const ref = { name: 'main', sha, version: '0.0.2.6', committedAt };
    github.branches = async () => [ref];
    const first = await (await post({})).json();
    await service.syncing;
    const second = await (await post({})).json();
    await service.syncing;
    ref.version = '0.0.2.7';
    ref.committedAt = '2026-01-04T05:06:07Z';
    const { running, queue } = await get('');
    assert.equal(running[0].version, '0.0.2.6');
    assert.equal(queue[0].version, '0.0.2.6');
    assert.equal(running[0].committedAt, committedAt);
    assert.equal(queue[0].committedAt, committedAt);
    assert.equal((await get('/' + first.id)).version, '0.0.2.6');
    assert.equal((await get('/' + second.id)).version, '0.0.2.6');
    const nextSha = 'b'.repeat(40);
    github.runsData = [{ ...run(1, 'in_progress'), head_sha: nextSha, head_commit: { id: nextSha, timestamp: ref.committedAt } }];
    github.revision = async commit => ({ version: commit === nextSha ? '0.0.2.8' : null, committedAt: null });
    await service.requestSync(true);
    assert.equal((await get('/' + first.id)).version, '0.0.2.8');
    assert.equal((await get('/' + first.id)).committedAt, ref.committedAt);
    assert.equal((await get('/' + second.id)).committedAt, committedAt);
});

test('从 GitHub 同步的运行任务和旧队列按同一提交补查一次版本', async t => {
    const { github, service, get } = await setup(t);
    const reads = [];
    github.revision = async commit => { reads.push(commit); return { version: '0.0.2.5', committedAt }; };
    github.runsData = [run(100, 'in_progress')];
    service.save({ id: 'legacy', sha, status: 'queued', jobs: {} });
    await service.requestSync(true);
    await service.requestSync(true);
    const { running, queue } = await get('');
    assert.equal(running[0].version, '0.0.2.5');
    assert.equal(queue[0].version, '0.0.2.5');
    assert.equal(running[0].committedAt, committedAt);
    assert.equal(queue[0].committedAt, committedAt);
    assert.deepEqual(reads, [sha]);
});

test('已完成的旧记录从运行列表补齐提交时间，不重读 Job、日志或用打包日期代替', async t => {
    const { service, github, get } = await setup(t);
    const old = run(1);
    service.save({ id: 'cached', runId: 1, sha, attempt: 1, status: 'success', completedAt: old.updated_at,
        jobs: { macos: { status: 'success', downloads: { dmg: 'https://download.cocos.org/pink/PinK-darwin-arm64-1.2.3.dmg' } } } });
    github.jobs = async () => { throw Error('unexpected jobs query'); };
    github.runsData = [{ ...old, head_commit: null }];
    await service.requestSync(true);
    assert.equal((await get('/cached')).committedAt, undefined);
    github.runsData = [{ ...old, head_commit: { id: sha, timestamp: committedAt } }];
    await service.requestSync(true);
    const { history, error } = await get('');
    assert.equal(error, '');
    assert.equal(history[0].committedAt, committedAt);
    assert.equal(history[0].completedAt, old.updated_at);
    assert.equal((await get('/cached')).committedAt, committedAt);
    assert.deepEqual(github.logs, []);
});

test('已有外部构建时等待，10 个排队后拒收第 11 个，按入队顺序派发', async t => {
    const { service, github, post, get } = await setup(t);
    github.runsData = [run(100, 'in_progress')];
    const responses = await Promise.all(Array.from({ length: 11 }, (_, i) => post({ team: String(i) })));
    assert.equal(responses.filter(r => r.status === 202).length, 10);
    const rejected = responses.find(r => r.status === 429);
    assert.equal((await rejected.json()).error.code, 'QUEUE_FULL');
    const { queue } = await get('');
    assert.equal(queue.length, 10);
    assert.equal(github.sent.length, 0);
    github.runsData = [run(100)];
    await service.requestSync(true);
    assert.equal(github.sent[0].id, queue[0].id);
    github.runsData = [run(1)];
    await service.requestSync(true);
    assert.equal(github.sent[1].id, queue[1].id);
    assert.equal((await get('/' + queue[0].id)).status, 'success');
});

test('最近七天每页 10 组，按完成时间排序，单平台失败保留另一平台，日志按 Job 缓存', async t => {
    const { service, github, get } = await setup(t);
    github.runsData = Array.from({ length: 11 }, (_, i) => run(i + 1)).reverse();
    github.runsData.push({ ...run(12), updated_at: '2020-01-01T00:00:00Z' });
    const jobs = github.jobs;
    github.jobs = async id => {
        const pair = await jobs(id);
        if (id === 1) pair.windows.status = 'failure';
        return pair;
    };
    await service.requestSync(true);
    while (service.fetching.size) await Promise.all(service.fetching.values());
    const first = await get('?days=7&page=1');
    assert.equal(first.history.length, 10);
    assert.equal(first.total, 11);
    assert.equal(first.history[0].runId, 1);
    assert.equal(first.history[0].jobs.windows.status, 'failure');
    assert.ok(first.history[0].jobs.macos.downloads.zip);
    assert.equal(first.pages, 2);
    assert.deepEqual((await get('?page=2')).history.map(h => h.runId), [11]);
    assert.equal((await get('?page=0')).error.code, 'INVALID_PAGE');
    await service.requestSync(true);
    assert.equal(github.logs.length, 21);
    github.runsData = [{ ...run(1), run_attempt: 2 }];
    github.jobs = () => jobs(50);
    await service.requestSync(true);
    assert.equal(github.logs.length, 23);
});

test('历史和详情从已有安装包链接读取版本，不重新下载日志', async t => {
    const { service, github, get } = await setup(t);
    const task = { id: 'cached', status: 'success', completedAt: new Date().toISOString(),
        jobs: { macos: { status: 'success', downloads: {} } } };
    service.save(task);
    assert.equal((await get('/cached')).version, null);
    task.jobs.macos.downloads.dmg = 'https://download.cocos.org/pink/PinK-darwin-arm64-261230205517-123-0.0.2.6.dmg';
    service.save(task);
    assert.equal((await get('')).history[0].version, '0.0.2.6');
    delete task.jobs.macos;
    task.jobs.windows = { status: 'success', downloads: {} };
    task.jobs.windows.downloads.exe = 'https://download.cocos.org/pink/PinK-win32-x64-261230204008-123-1.2.3-beta.1.exe';
    service.save(task);
    assert.equal((await get('/cached')).version, '1.2.3-beta.1');
    assert.deepEqual(github.logs, []);
});

test('macOS 未公证标记独立于版本号，保留预发布版本和原始下载地址', async t => {
    const { service, github, get } = await setup(t);
    const dmg = 'https://download.cocos.org/pink/PinK-darwin-arm64-261231142851-123-0.0.2.6-unnotarized.dmg';
    const macos = { jobId: 1, status: 'success', downloads: { dmg } };
    github.runsData = [run(123, 'in_progress')];
    github.jobs = async () => ({ macos });
    await service.requestSync(true);
    // 仅 macOS 已产出时的运行中任务。
    const [running] = (await get('')).running;
    assert.equal(running.version, '0.0.2.6');
    assert.equal(running.jobs.macos.unnotarized, true);
    assert.equal(running.jobs.macos.downloads.dmg, dmg);
    const zip = dmg.replace('0.0.2.6-unnotarized.dmg', '0.0.2.6-beta.1-unnotarized.zip');
    const windows = { jobId: 2, status: 'success', downloads: { exe: 'https://download.cocos.org/pink/PinK-win32-x64-123-0.0.2.6.exe' } };
    github.runsData = [run(123)];
    github.jobs = async () => ({ windows, macos });
    await service.requestSync(true);
    const [history] = (await get('')).history;
    assert.equal(history.version, '0.0.2.6');
    assert.equal(history.jobs.macos.unnotarized, true);
    assert.equal(history.jobs.windows.unnotarized, undefined);
    const task = { id: 'cached', status: 'success' };
    service.save({ ...task, jobs: { macos: { ...macos, downloads: { zip } } } });
    assert.equal((await get('/cached')).version, '0.0.2.6-beta.1');
    service.save({ ...task, jobs: { macos: { ...macos, downloads: { dmg: dmg.replace('-unnotarized', '') } } } });
    assert.ok(!(await get('/cached')).jobs.macos.unnotarized);
});

test('SQLite 重启恢复进行中和排队任务，未知派发结果不自动重发', async t => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'pink-queue-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const file = path.join(folder, 'builds.sqlite');
    const github = mock();
    const first = new BuildService(file, github);
    const task = await first.submit({}, 'key');
    await first.syncing;
    const queued = await first.submit({ team: 'test' });
    await first.close();
    const next = new BuildService(file, github);
    await next.requestSync(true);
    assert.equal(next.get(task.id).runId, 1);
    assert.equal(next.get(queued.id).position, 1);
    assert.equal(github.sent.length, 1);
    github.runsData = [run(1)];
    github.dispatch = async () => { throw new Error('timeout'); };
    await next.requestSync(true);
    assert.equal(next.get(queued.id).status, 'unknown');
    await next.requestSync(true);
    assert.equal(next.waiting().length, 0);
    await next.close();
});

test('分支更新或同步失败时不提交错误的版本', async t => {
    const { service, github } = await setup(t);
    github.head = async () => 'new-head';
    const task = await service.submit({});
    await service.syncing;
    assert.equal(service.get(task.id).status, 'failed');
    github.runs = async () => { throw new Error('offline'); };
    await service.submit({});
    await service.syncing;
    assert.ok(service.error);
    assert.equal(service.waiting().length, 1);
    assert.equal(github.sent.length, 0);
});

function cancelClock(t) {
    const start = Date.now();
    let elapsed = 0;
    t.mock.method(Date, 'now', () => start + elapsed);
    return ms => { elapsed += ms; };
}

test('取消确认绑定任务，满 5 秒才接受，过期和重复确认均无效', async t => {
    const advance = cancelClock(t);
    const { github, service, get, base } = await setup(t);
    github.runsData = [run(100, 'in_progress')];
    const a = await service.submit({ team: 'A' });
    const b = await service.submit({ team: 'B' });
    await service.syncing;
    const cancel = (id, token, origin) => fetch(base + '/' + id + '/cancel' + (token ? '' : '/prepare'), {
        method: 'POST', body: JSON.stringify({ token }),
        headers: { 'Content-Type': 'application/json', ...(origin && { origin }) }
    });
    assert.equal((await cancel(a.id, null, 'https://example.org')).status, 403);
    assert.equal((await cancel('gh-100')).status, 409);
    const { waitMs, token } = await (await cancel(a.id)).json();
    assert.equal(waitMs, 5000);
    advance(4999);
    assert.equal((await (await cancel(a.id, token)).json()).error.code, 'TOO_EARLY');
    assert.equal(service.waiting().length, 2);
    advance(1);
    assert.equal((await cancel(b.id, token)).status, 409);
    assert.equal((await (await cancel(a.id, token)).json()).status, 'cancelled');
    assert.equal((await get('/' + b.id)).position, 1);
    assert.equal((await cancel(a.id, token)).status, 409);
    const expired = await (await cancel(b.id)).json();
    advance(120001);
    assert.equal((await cancel(b.id, expired.token)).status, 409);
    assert.equal(github.sent.length, 0);
});

test('取消分支检查中的排队任务，检查返回后不再派发', async t => {
    const advance = cancelClock(t);
    const { service, github } = await setup(t);
    const head = Promise.withResolvers();
    const checking = Promise.withResolvers();
    github.head = () => { checking.resolve(); return head.promise; };
    const task = await service.submit({});
    await checking.promise;
    const { token } = service.prepareCancel(task.id);
    advance(5000);
    await service.cancel(task.id, token);
    head.resolve(sha);
    await service.syncing;
    assert.equal(service.get(task.id).status, 'cancelled');
    assert.equal(github.sent.length, 0);
});

test('取消进行中的任务只请求一次，远端确认结束后再派发下一单', async t => {
    const advance = cancelClock(t);
    const { service, github, base } = await setup(t);
    const calls = [];
    github.run = async id => run(id, 'in_progress');
    github.cancel = async id => calls.push(id);
    const first = await service.submit({});
    await service.syncing;
    const second = await service.submit({});
    await service.syncing;
    const { token } = service.prepareCancel(first.id);
    const concurrent = service.prepareCancel(first.id);
    const stale = service.prepareCancel(second.id);
    advance(5000);
    const res = await fetch(base + '/' + first.id + '/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token })
    });
    assert.equal(res.status, 202);
    await service.syncing;
    assert.equal(service.get(first.id).status, 'cancelling');
    assert.equal(service.get(second.id).position, 1);
    await assert.rejects(service.cancel(first.id, concurrent.token), { code: 'STATE_CHANGED' });
    github.runsData = [{ ...run(1), conclusion: 'cancelled' }];
    await service.requestSync(true);
    assert.equal(service.get(first.id).status, 'cancelled');
    assert.equal(service.get(second.id).status, 'running');
    await assert.rejects(service.cancel(second.id, stale.token), { code: 'STATE_CHANGED' });
    assert.deepEqual(calls, [1]);
});

test('远端取消失败后可以重试，禁止取消已重跑的任务', async t => {
    const advance = cancelClock(t);
    const { service, github } = await setup(t);
    const task = await service.submit({});
    await service.syncing;
    github.run = async id => run(id, 'in_progress');
    github.cancel = async () => { throw new Error('offline'); };
    const { token } = service.prepareCancel(task.id);
    advance(5000);
    await assert.rejects(service.cancel(task.id, token), { code: 'CANCEL_FAILED' });
    await service.syncing;
    assert.equal(service.get(task.id).canCancel, true);
    const retry = service.prepareCancel(task.id);
    github.run = async id => ({ ...run(id, 'in_progress'), run_attempt: 2 });
    advance(5000);
    await assert.rejects(service.cancel(task.id, retry.token), { code: 'STATE_CHANGED' });
});

test('gh 取消使用标准工作流取消接口，接受空响应', async () => {
    const api = createGitHub(async args => {
        assert.deepEqual(args, ['repos/SUD-GLOBAL/PinK/actions/runs/123/cancel', '--method', 'POST']);
        return '';
    });
    await api.cancel(123);
});
