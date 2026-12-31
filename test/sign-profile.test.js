const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const { processBinaries } = require('../sign-logic');

const macOnly = { skip: process.platform !== 'darwin' };

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-sign-profile-'));
    const env = {
        SUD_APPLE_DEVELOPER_ID: 'SUD Identity', SUD_APPLE_ID: 'sud@example.com',
        SUD_APPLE_PASSWORD: 'sud-test-password', SUD_APPLE_TEAM_ID: 'sud-team',
        APPLE_DEVELOPER_ID: 'Original Identity', APPLE_ID: 'legacy@example.com',
        APPLE_PASSWORD: 'legacy-test-password', APPLE_TEAM_ID: 'legacy-team',
        CODESIGN_IDENTITY: 'Fallback Identity'
    };
    const saved = { ...process.env };
    t.after(async () => {
        for (const key of Object.keys(env)) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        await fs.remove(root);
    });
    Object.assign(process.env, env);
    // 使用独立 PATH 和假的命令，禁止访问宿主机钥匙串和 Apple 服务。
    for (const command of ['codesign', 'xcrun']) {
        await fs.writeFile(path.join(root, command), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$TRACE"\n', { mode: 0o755 });
    }
    async function execute(name, options) {
        const directory = path.join(root, name);
        const trace = path.join(root, name + '.txt');
        await fs.ensureDir(directory);
        await fs.writeFile(path.join(directory, 'fixture.dylib'), 'fixture');
        const logs = [];
        await processBinaries(directory, options, line => logs.push(line), { env: { PATH: root, TRACE: trace } });
        const args = (await fs.readFile(trace, 'utf8')).trim().split('\n');
        const arg = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
        assert.doesNotMatch(logs.join('\n'), /test-password|@example.com/);
        return [arg('--sign'), arg('--apple-id'), arg('--password'), arg('--team-id')];
    }
    return { root, execute };
}

test('concurrent signing requests keep their own codesign and notarytool credentials', macOnly, async t => {
    const { execute } = await fixture(t);
    const [sud, legacy] = await Promise.all([execute('default', {}), execute('original', { profile: 'legacy' })]);
    assert.deepEqual(sud, ['SUD Identity', 'sud@example.com', 'sud-test-password', 'sud-team']);
    assert.deepEqual(legacy, ['Original Identity', 'legacy@example.com', 'legacy-test-password', 'legacy-team']);
});

test('missing SUD values never fall back to the original profile', macOnly, async t => {
    const { root, execute } = await fixture(t);
    delete process.env.SUD_APPLE_PASSWORD;
    await assert.rejects(execute('incomplete', {}), { code: 'SIGN_PROFILE_NOT_CONFIGURED', message: /SUD_APPLE_PASSWORD/ });
    assert.equal(await fs.pathExists(path.join(root, 'incomplete.txt')), false);
    assert.deepEqual(await execute('sign-only', { profile: 'sud', notarize: false }),
        ['SUD Identity', undefined, undefined, undefined]);
    delete process.env.SUD_APPLE_DEVELOPER_ID;
    await assert.rejects(execute('missing', { notarize: false }), { code: 'SIGN_PROFILE_NOT_CONFIGURED', message: /SUD_APPLE_DEVELOPER_ID/ });
    delete process.env.APPLE_DEVELOPER_ID;
    assert.equal((await execute('legacy', { profile: 'legacy', notarize: false }))[0], 'Fallback Identity');
    await assert.rejects(execute('invalid', { profile: 'other' }), { code: 'INVALID_OPTIONS' });
});
