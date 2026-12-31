const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { BuildService } = require('../build-service');
const { createBuildRouter } = require('../build-api');
const { eligibleDmg, download } = require('../dmg-notary');

const dmg = 'https://download.cocos.org/pink/PinK-darwin-arm64-261231142851-123-0.0.2.6-unnotarized.dmg';
const submissionId = '1d69bd4b-87d0-4189-b6b0-90fb3d751c07';
function task(url = dmg) {
    return { id: 'demo', runId: 123, attempt: 1, status: 'success', completedAt: new Date().toISOString(),
        jobs: { macos: { status: 'success', jobId: 2, downloads: { dmg: url, zip: url.replace('.dmg', '.zip') } } } };
}

function setup(t, filename = ':memory:') {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const calls = [];
    const driver = {
        credentials: () => ({}),
        async download(url) { calls.push(url); return 'digest'; },
        async verify() { calls.push('verify'); },
        async apple(op, target) {
            calls.push([op, target]);
            return { id: submissionId, status: op === 'submit' ? 'In Progress' : 'Accepted' };
        }
    };
    const service = new BuildService(filename, { runs: async () => [] }, driver);
    service.save(task());
    t.after(() => service.close());
    function start() {
        const { token } = service.prepareNotarize('demo');
        now += 5000;
        return service.notarize('demo', token);
    }
    return { service, driver, calls, start, advance(ms) { now += ms; } };
}

test('补公证 API 要求二次确认，防止重复上传，成功后保留原始下载地址', async t => {
    const { service, advance, calls } = setup(t);
    const app = express();
    app.use('/api/builds', createBuildRouter(service));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = 'http://127.0.0.1:' + server.address().port + '/api/builds';
    const post = (url, body = {}) => fetch(base + '/demo/' + url, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const get = async url => (await fetch(base + url)).json();
    const prepare = async () => (await post('notarize/prepare')).json();
    const first = await prepare();
    const second = await prepare();
    assert.equal(first.task.jobs.macos.canNotarize, true);
    assert.equal(first.dmg, dmg);
    assert.match(first.estimate, /40–50 分钟/);
    assert.equal(first.waitMs, 5000);
    const body = { token: first.token };
    advance(4999);
    assert.equal((await (await post('notarize', body)).json()).error.code, 'TOO_EARLY');
    advance(1);
    assert.equal((await (await post('cancel', body)).json()).error.code, 'INVALID_CONFIRMATION');
    assert.deepEqual(calls, []);
    const response = await post('notarize', body);
    assert.equal(response.status, 202);
    const created = await response.json();
    assert.equal(created.status, 'downloading');
    assert.equal((await (await post('notarize', body)).json()).error.code, 'INVALID_CONFIRMATION');
    assert.equal((await (await post('notarize', { token: second.token })).json()).error.code, 'NOTARY_EXISTS');
    await service.notary.uploading;
    const item = (await get('/demo')).jobs.macos.notarization;
    assert.equal(item.status, 'processing');
    assert.equal(item.completedAt, null);
    assert.ok(item.startedAt);
    assert.equal(item.sha256, 'digest');
    assert.equal(item.id, created.id);
    assert.deepEqual(calls.slice(0, 2), [dmg, 'verify']);
    assert.equal(calls[2][0], 'submit');
    assert.equal(path.basename(calls[2][1]), path.basename(dmg));
    assert.equal(existsSync(path.dirname(calls[2][1])), false);
    await Promise.all([service.notary.poll(), service.notary.poll()]);
    assert.deepEqual(calls.slice(3), [['info', submissionId]]);
    const result = await get('/notarizations/' + created.id);
    assert.equal(result.status, 'accepted');
    assert.ok(result.completedAt);
    const job = (await get('?page=1')).history[0].jobs.macos;
    assert.deepEqual(job.notarization, result);
    assert.equal(job.unnotarized, false);
    assert.equal(job.canNotarize, false);
    assert.deepEqual(job.downloads, task().jobs.macos.downloads);
    assert.equal((await post('notarize/prepare')).status, 409);
    assert.equal((await fetch(base + '/notarizations/missing')).status, 404);
});

test('仅接受当前运行对应的 CDN 未公证 DMG，包变化或令牌过期需重新确认', t => {
    const { service, advance, calls } = setup(t);
    for (const url of [dmg.replace('123-', '456-'), dmg.replace('-unnotarized', ''), dmg.replace('cocos.org', 'example.org'),
        dmg + '?cache=1', dmg.replace('.dmg', '.zip'), dmg.replace('https:', 'http:')]) {
        assert.equal(eligibleDmg(task(url)), null);
    }
    const changed = task();
    changed.jobs.macos.status = 'failed';
    assert.equal(eligibleDmg(changed), null);
    const { token } = service.prepareNotarize('demo');
    advance(5000);
    service.save(task(dmg.replace('142851', '150000')));
    assert.throws(() => service.notarize('demo', token), { code: 'STATE_CHANGED' });
    const expired = service.prepareNotarize('demo');
    advance(120000);
    assert.throws(() => service.notarize('demo', expired.token), { code: 'INVALID_CONFIRMATION' });
    assert.deepEqual(calls, []);
});

test('验签失败不上传，Apple 拒绝可重试，提交结果不明时禁止重复提交，错误不泄露凭据', async t => {
    const { service, driver, calls, start } = setup(t);
    driver.verify = async () => { throw Error('private'); };
    const first = start();
    await service.notary.uploading;
    assert.equal(service.notary.get(first.id).status, 'failed');
    assert.deepEqual(calls, [dmg]);
    driver.verify = async () => {};
    driver.apple = async () => ({ id: submissionId, status: 'Invalid' });
    const rejected = start();
    await service.notary.uploading;
    assert.equal(service.notary.get(rejected.id).status, 'failed');
    assert.equal(service.get('demo').jobs.macos.canNotarize, true);
    driver.apple = async () => { throw Error('private'); };
    const last = start();
    await service.notary.uploading;
    assert.equal(service.notary.get(last.id).status, 'unknown');
    assert.doesNotMatch(JSON.stringify(service.get('demo')), /private/);
    assert.throws(start, { code: 'NOTARY_EXISTS' });
});

test('重启后按原提交 ID 继续查询，暂时失败不重复上传，不把结果写到重跑的新包', async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pink-db-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const filename = path.join(dir, 'builds.sqlite');
    const { service, driver, start, calls } = setup(t, filename);
    const item = start();
    await service.notary.uploading;
    const resumed = new BuildService(filename, {}, driver);
    t.after(() => resumed.close());
    const apple = driver.apple;
    driver.apple = async () => { throw Error('network'); };
    await resumed.notary.poll();
    assert.equal(resumed.notary.get(item.id).status, 'processing');
    driver.apple = apple;
    resumed.save(task(dmg.replace('142851', '150000')));
    await resumed.notary.poll();
    assert.equal(resumed.notary.get(item.id).status, 'accepted');
    assert.deepEqual(calls.slice(3), [['info', submissionId]]);
    assert.equal(resumed.get('demo').jobs.macos.canNotarize, true);
    assert.equal(resumed.get('demo').jobs.macos.notarization, null);
});

test('下载禁止重定向，拒绝过大或不完整文件', async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pink-cdn-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const size of [3 * 1024 ** 3, 20]) {
        await assert.rejects(download(dmg, path.join(dir, String(size)), async (url, options) => {
            assert.equal(options.redirect, 'error');
            return new Response('short', { headers: { 'content-length': String(size) } });
        }), /too large|unavailable|Incomplete/);
    }
});

test('缺少 SUD 配置不下载文件，传输期间限制并发，审核期间可提交下一份', async t => {
    const { service, start, driver, calls, advance } = setup(t);
    const original = driver.credentials;
    driver.credentials = () => { throw Object.assign(Error('missing'), { code: 'NOTARY_UNAVAILABLE' }); };
    assert.throws(start, { code: 'NOTARY_UNAVAILABLE' });
    assert.deepEqual(calls, []);
    assert.equal(service.notary.lookup(dmg), null);
    driver.credentials = original;
    start();
    service.save({ ...task(dmg.replace('-123-', '-456-')), id: 'other', runId: 456 });
    function next() {
        const { token } = service.prepareNotarize('other');
        advance(5000);
        return service.notarize('other', token);
    }
    assert.throws(next, { code: 'NOTARY_BUSY' });
    await service.notary.uploading;
    assert.equal(service.notary.lookup(dmg).status, 'processing');
    assert.equal(next().status, 'downloading');
    await service.notary.uploading;
});

test('服务在上传中断后保留待核实状态，重启不重新提交', async t => {
    const { service, calls, start } = setup(t);
    const item = start();
    await service.notary.uploading;
    service.db.prepare("UPDATE dmg_notary SET record=json_set(record, '$.status', 'submitting', '$.submissionId', null)").run();
    const { DmgNotary } = require('../dmg-notary');
    const notary = new DmgNotary(service.db, service.notary.driver);
    await notary.poll();
    assert.equal(notary.get(item.id).status, 'unknown');
    assert.throws(start, { code: 'NOTARY_EXISTS' });
    assert.equal(calls.length, 3);
});
