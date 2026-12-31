const { execFile } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const MAX_BYTES = 2 * 1024 ** 3;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ESTIMATE = '预计需要 40–50 分钟';
const transferring = ['downloading', 'verifying', 'submitting'];

function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

// 只接受 Ext 工作流在该次运行中产出的未公证 DMG，不接受客户端指定下载地址。
function eligibleDmg(task) {
    const job = task.jobs.macos;
    const url = job?.downloads?.dmg;
    const match = url?.match(/^https:\/\/download\.cocos\.org\/pink\/PinK-darwin-(?:arm64|x64)-\d{12}-(\d+)-v?\d+(?:\.\d+){2,3}(?:-[\w.-]+)?-unnotarized\.dmg$/);
    return job?.status === 'success' && match && match[1] === String(task.runId) ? url : null;
}

function credentials() {
    const appleId = process.env.SUD_APPLE_ID?.trim();
    const password = process.env.SUD_APPLE_PASSWORD?.trim();
    const team = process.env.SUD_APPLE_TEAM_ID?.trim();
    if (process.platform !== 'darwin' || !appleId || !password || !/^[A-Z0-9]{10}$/.test(team || '')) {
        fail(503, 'NOTARY_UNAVAILABLE', '请联系管理员在 Mac 服务器上配置 SUD 的 Apple ID、App 专用密码和 Team ID。');
    }
    return { appleId, password, team };
}

async function download(url, file, request = fetch) {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(20 * 60000) });
    const expected = Number(response.headers.get('content-length'));
    if (response.status !== 200 || !response.body || expected > MAX_BYTES) {
        await response.body?.cancel();
        throw new Error('DMG download unavailable');
    }
    let size = 0;
    const hash = createHash('sha256');
    await pipeline(response.body, async function* (source) {
        for await (const chunk of source) {
            size += chunk.length;
            if (size > MAX_BYTES) throw new Error('DMG too large');
            hash.update(chunk);
            yield chunk;
        }
    }, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    if (!size || (expected && size !== expected)) throw new Error('Incomplete DMG');
    return hash.digest('hex');
}

async function verify(file, { team }) {
    const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
        ' and certificate leaf[subject.OU] = "' + team + '" and identifier "' + path.basename(file, '.dmg') + '"';
    await exec('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, file], { timeout: 120000 });
}

async function apple(operation, target, { appleId, password, team }) {
    const args = ['notarytool', operation, target, '--apple-id', appleId, '--password', password,
        '--team-id', team, '--output-format', 'json'];
    if (operation === 'submit') args.push('--no-wait');
    // execFile 的错误信息可能包含完整命令和凭据，不能写入任务记录或返回客户端。
    try {
        const { stdout } = await exec('/usr/bin/xcrun', args, { timeout: operation === 'submit' ? 90 * 60000 : 60000 });
        return JSON.parse(stdout);
    } catch (error) {
        // 认证失败或缺少工具时没有提交，可在修正配置后重试。
        if (/HTTP status code: (401|403)\b|unable to find utility "notarytool"/i.test(error.stderr)) {
            fail(503, 'NOTARY_UNAVAILABLE', '请联系管理员检查 notarytool 和 SUD 公证凭据。');
        }
        throw error;
    }
}

const tools = { credentials, download, verify, apple };
const interrupted = '无法确认 Apple 是否已收到文件，请联系管理员核对提交记录，避免重复提交。';

// 按原始 DMG 链接保存，独立于会被 GitHub 重跑和历史清理替换的构建记录。
class DmgNotary {
    constructor(db, driver = tools) {
        this.db = db;
        this.driver = driver;
        this.work = new Map();
        this.db.exec(`CREATE TABLE IF NOT EXISTS dmg_notary (id TEXT PRIMARY KEY, url TEXT, record TEXT NOT NULL);
            CREATE UNIQUE INDEX IF NOT EXISTS dmg_active ON dmg_notary(url) WHERE json_extract(record, '$.status') != 'failed'`);
        this.latest = db.prepare('SELECT record FROM dmg_notary WHERE url = ? ORDER BY rowid DESC LIMIT 1');
        for (const { record } of db.prepare("SELECT record FROM dmg_notary WHERE json_extract(record, '$.completedAt') IS NULL").all()) {
            const item = JSON.parse(record);
            if (transferring.includes(item.status)) {
                if (item.status === 'submitting') this.update(item, 'unknown', interrupted);
                else this.update(item, 'failed', '下载或验签中断，请重新确认补公证。');
                this.cleanup(item.id);
            }
        }
    }

    cleanup(id) {
        if (UUID.test(id)) fs.rm(path.join(os.tmpdir(), 'pink-dmg-' + id), { recursive: true, force: true }).catch(() => {});
    }

    lookup(url) {
        const row = this.latest.get(url);
        return row ? JSON.parse(row.record) : null;
    }

    get(id) {
        const row = this.db.prepare('SELECT record FROM dmg_notary WHERE id=?').get(id);
        if (!row) fail(404, 'NOTARY_NOT_FOUND', '找不到补公证任务。');
        return JSON.parse(row.record);
    }

    update(item, status, message = '') {
        const completedAt = ['accepted', 'failed', 'unknown'].includes(status) ? new Date().toISOString() : null;
        Object.assign(item, { status, completedAt, message });
        this.db.prepare('UPDATE dmg_notary SET record=? WHERE id=?').run(JSON.stringify(item), item.id);
    }

    target(task) {
        const url = eligibleDmg(task);
        if (!url) fail(409, 'NOT_ELIGIBLE', '仅支持已生成且标记为未公证的 PinK DMG。');
        const state = this.lookup(url);
        if (state && state.status !== 'failed') fail(409, 'NOTARY_EXISTS', '该 DMG 已有公证记录，请刷新查看状态。');
        return url;
    }

    start(task, entry) {
        const url = this.target(task);
        if (entry.url !== url || entry.jobId !== task.jobs.macos.jobId || entry.attempt !== task.attempt ||
            entry.previous !== this.lookup(url)?.id) {
            fail(409, 'STATE_CHANGED', '安装包已变化，请重新确认。');
        }
        if (this.uploading) fail(503, 'NOTARY_BUSY', '正在处理另一份 DMG，请稍后再试。');
        const auth = this.driver.credentials();
        const item = { id: randomUUID(), buildId: task.id, url, status: 'downloading',
            startedAt: new Date().toISOString(), completedAt: null };
        this.db.prepare('INSERT INTO dmg_notary VALUES (?, ?, ?)').run(item.id, url, JSON.stringify(item));
        this.uploading = this.submit(item, auth)
            .catch(() => console.error('[DMG] 无法保存公证状态', item.id))
            .finally(() => { this.uploading = null; });
        return { ...item };
    }

    async submit(item, auth) {
        const dir = path.join(os.tmpdir(), 'pink-dmg-' + item.id);
        const file = path.join(dir, path.basename(item.url));
        try {
            await fs.mkdir(dir, { mode: 0o700 });
            item.sha256 = await this.driver.download(item.url, file);
            this.update(item, 'verifying');
            await this.driver.verify(file, auth);
            this.update(item, 'submitting');
            const result = await this.driver.apple('submit', file, auth);
            if (typeof result.id !== 'string' || !UUID.test(result.id)) throw new Error('Missing submission ID');
            item.submissionId = result.id;
            this.applyResult(item, result);
        } catch (error) {
            if (error.code === 'NOTARY_UNAVAILABLE') this.update(item, 'failed', '请联系管理员检查 notarytool 和 SUD 公证凭据。');
            else if (item.status === 'submitting') this.update(item, 'unknown', interrupted);
            else this.update(item, 'failed', item.status === 'verifying'
                ? 'DMG 签名验证失败，请检查文件和 SUD 团队身份。' : '下载 DMG 失败，请稍后重试。');
        } finally {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    }

    applyResult(item, result) {
        if (result.status === 'Accepted') this.update(item, 'accepted');
        else if (['Invalid', 'Rejected'].includes(result.status)) {
            this.update(item, 'failed', 'Apple 未通过公证，请联系管理员查看公证日志。');
        } else this.update(item, 'processing');
    }

    // 使用提交 ID 查询。服务重启、网络中断或查询超时都不会重新上传。
    poll() {
        for (const { record } of this.db.prepare("SELECT record FROM dmg_notary WHERE json_extract(record, '$.status')='processing'").all()) {
            const item = JSON.parse(record);
            if (this.work.has(item.id)) continue;
            const check = this.check(item)
                .catch(() => console.error('[DMG] 无法保存公证状态', item.id))
                .finally(() => this.work.delete(item.id));
            this.work.set(item.id, check);
        }
        return Promise.all(this.work.values());
    }

    async check(item) {
        try {
            const result = await this.driver.apple('info', item.submissionId, this.driver.credentials());
            if (result.id?.toLowerCase() !== item.submissionId.toLowerCase()) throw new Error('Unexpected submission ID');
            this.applyResult(item, result);
        } catch {
            this.update(item, 'processing', '暂时无法获取 Apple 结果，将自动重试查询。');
        }
    }
}

module.exports = { DmgNotary, eligibleDmg, ESTIMATE, download, verify };
