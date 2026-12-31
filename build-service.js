const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { createGitHub } = require('./build-github');
const { DmgNotary, eligibleDmg, ESTIMATE } = require('./dmg-notary');

const WEEK = 7 * 86400000;
const PAGE_SIZE = 10;
const LIMIT = 10;
const ACTIVE = ['dispatching', 'running', 'cancelling'];
const CONFIRM_DELAY = 5000;
const uncertain = '无法确认是否已开始打包，请联系管理员核对，避免重复提交。';

function canCancel(task) {
    return !task.id.startsWith('gh-') && (task.status === 'queued' ||
        (task.status === 'running' && !!task.runId && (task.attempt ?? 1) === 1));
}

function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

function options(body) {
    const { branch = 'main', platform = 'both', notarize = false, team = '' } = body || {};
    if (!body || Array.isArray(body) || Object.keys(body).some(k => !['branch', 'platform', 'notarize', 'team'].includes(k))
        || typeof branch !== 'string' || !branch || !['both', 'windows', 'macos'].includes(platform)
        || typeof notarize !== 'boolean' || (platform === 'windows' && notarize)
        || typeof team !== 'string' || team.length > 32 || /[\x00-\x1f\x7f]/.test(team)) {
        fail(400, 'INVALID_OPTIONS', '请检查分支、平台和公证选项。Team 最多 32 个字符。');
    }
    return { branch, platform, notarize, team: team.trim() };
}

// 从已缓存的安装包名读取实际版本，旧记录也无需重新拉取日志。
function withVersion(task, notary) {
    let version;
    const jobs = { ...task.jobs };
    for (const [platform, job] of Object.entries(jobs)) {
        for (const url of Object.values(job.downloads)) {
            // 未公证是 macOS 产物的属性。只在解析时去掉后缀，下载地址保持原样。
            const filename = platform === 'macos' ? url.replace(/-unnotarized(?=\.(?:zip|dmg)$)/i, '') : url;
            if (filename !== url) jobs.macos = { ...job, unnotarized: true };
            version ??= filename.match(/-v?(\d+(?:\.\d+){2,3}(?:-[\w.-]+)?)\.(?:zip|exe|dmg)$/i)?.[1];
        }
    }
    const dmg = eligibleDmg(task);
    if (dmg) {
        const notarization = notary.lookup(dmg);
        jobs.macos = { ...jobs.macos, notarization, unnotarized: notarization?.status !== 'accepted',
            canNotarize: !notarization || notarization.status === 'failed' };
    }
    return { ...task, jobs, version: version ?? task.version ?? null };
}

// 单进程负责整个队列。每次状态变化立即落盘，浏览器断开不影响任务。
class BuildService {
    constructor(filename, github = createGitHub(), notaryDriver) {
        this.github = github;
        this.db = new DatabaseSync(filename);
        this.db.exec(`CREATE TABLE IF NOT EXISTS builds (
            id TEXT PRIMARY KEY, request_key TEXT UNIQUE, record TEXT NOT NULL
        )`);
        this.tasks = new Map();
        this.fetching = new Map();
        this.confirmations = new Map();
        this.notary = new DmgNotary(this.db, notaryDriver);
        for (const { record } of this.db.prepare('SELECT record FROM builds ORDER BY rowid').all()) {
            const task = JSON.parse(record);
            this.tasks.set(task.id, task);
            // 发送后收到 run ID 之前进程退出，不能自动再发一次。
            if (task.status === 'dispatching') this.finish(task, 'unknown', uncertain);
        }
        this.lastSync = 0;
        this.lastVisit = 0;
        this.lastBranches = 0;
        this.error = '';
    }

    save(task, key = null) {
        this.db.prepare(`INSERT INTO builds VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET record=excluded.record`).run(task.id, key, JSON.stringify(task));
        this.tasks.set(task.id, task);
    }

    finish(task, status, message) {
        this.save({ ...task, status, message, completedAt: new Date().toISOString() });
    }

    async branches(refresh = false) {
        if (Date.now() - this.lastBranches < (refresh ? 10000 : 300000)) return this.refs;
        if (!this.loading) {
            this.loading = this.github.branches().then(refs => {
                this.lastBranches = Date.now();
                this.refs = refs;
                return refs;
            }).finally(() => { this.loading = null; });
        }
        return this.loading;
    }

    all() { return [...this.tasks.values()]; }
    waiting() { return this.all().filter(t => t.status === 'queued'); }
    running() { return this.all().filter(t => ACTIVE.includes(t.status)); }

    async submit(body, key) {
        const args = options(body);
        if (key && !/^[\w.:-]{1,128}$/.test(key)) fail(400, 'INVALID_KEY', '请求标识无效。');
        const existing = () => {
            const row = key && this.db.prepare('SELECT id FROM builds WHERE request_key=?').get(key);
            if (!row) return null;
            const task = this.tasks.get(row.id);
            if (Object.keys(args).some(k => task[k] !== args[k])) fail(409, 'KEY_CONFLICT', '该请求标识已用于其他参数。');
            return task;
        };
        const previous = existing();
        if (previous) return previous;
        const ref = (await this.branches()).find(r => r.name === args.branch);
        if (!ref) fail(400, 'INVALID_BRANCH', '该分支不存在或不包含 PinK Release (Ext) 工作流。');
        // 同时到达的请求可能共用分支查询，查询后同步完成去重、限额检查与写入。
        const duplicate = existing();
        if (duplicate) return duplicate;
        if (this.waiting().length >= LIMIT) fail(429, 'QUEUE_FULL', '已有 10 个任务在排队，请等一个任务开始后再提交。');
        const task = { id: randomUUID(), ...args, sha: ref.sha, version: ref.version ?? null, committedAt: ref.committedAt ?? null,
            createdAt: new Date().toISOString(), status: 'queued', jobs: {} };
        this.save(task, key || null);
        this.requestSync(true);
        return task;
    }

    get(id) {
        const task = this.tasks.get(id);
        if (!task) fail(404, 'NOT_FOUND', '找不到打包任务。');
        this.lastVisit = Date.now();
        return { ...withVersion(task, this.notary), canCancel: canCancel(task), position: this.waiting().indexOf(task) + 1 };
    }

    prepareCancel(id) {
        const task = this.get(id);
        if (!task.canCancel) fail(409, 'NOT_CANCELLABLE', '任务状态已变化，当前无法取消。');
        return this.prepareConfirmation(task, 'cancel', { status: task.status });
    }

    prepareNotarize(id) {
        const task = this.get(id);
        const url = this.notary.target(task);
        const confirmation = this.prepareConfirmation(task, 'notarize', {
            url, jobId: task.jobs.macos.jobId, attempt: task.attempt, previous: this.notary.lookup(url)?.id
        });
        return { ...confirmation, estimate: ESTIMATE, dmg: url };
    }

    notarize(id, token) {
        const entry = this.consumeConfirmation(id, 'notarize', token);
        return this.notary.start(this.get(id), entry);
    }

    prepareConfirmation(task, action, details) {
        const token = randomUUID();
        const now = Date.now();
        for (const [key, entry] of this.confirmations) {
            if (entry.expires <= now) this.confirmations.delete(key);
        }
        this.confirmations.set(token, { id: task.id, action, ...details, ready: now + CONFIRM_DELAY, expires: now + 120000 });
        return { token, waitMs: CONFIRM_DELAY, task };
    }

    consumeConfirmation(id, action, token) {
        const entry = this.confirmations.get(token);
        if (!entry || entry.id !== id || entry.action !== action || Date.now() >= entry.expires) {
            fail(409, 'INVALID_CONFIRMATION', '确认已失效，请重新发起操作。');
        }
        if (Date.now() < entry.ready) fail(409, 'TOO_EARLY', '请等待 5 秒后再确认。');
        this.confirmations.delete(token);
        return entry;
    }

    async cancel(id, token) {
        const entry = this.consumeConfirmation(id, 'cancel', token);
        const task = this.tasks.get(id);
        if (!task || !canCancel(task) || task.status !== entry.status) {
            fail(409, 'STATE_CHANGED', '任务状态已变化，请重新核对后再取消。');
        }
        if (task.status === 'queued') {
            this.finish(task, 'cancelled', '已从队列移除。');
            return this.get(id);
        }

        // 先占住当前执行位，直到同步确认远端已结束才允许派发下一单。
        this.save({ ...task, status: 'cancelling', cancelAt: Date.now() });
        try {
            const run = await this.github.run(task.runId);
            if (run.status === 'completed' || run.run_attempt !== 1) {
                fail(409, 'STATE_CHANGED', '任务已结束或已重跑，无法取消原任务。');
            }
            await this.github.cancel(task.runId);
        } catch (error) {
            const current = this.tasks.get(id);
            if (current.status === 'cancelling') this.save({ ...current, status: 'running', cancelAt: null });
            if (error.code === 'STATE_CHANGED') throw error;
            fail(502, 'CANCEL_FAILED', '无法确认取消结果，请刷新查看任务状态。');
        } finally {
            this.requestSync(true);
        }
        return this.get(id);
    }

    list(page) {
        this.lastVisit = Date.now();
        this.requestSync();
        const recent = this.all().filter(t => Date.parse(t.completedAt) >= Date.now() - WEEK)
            .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
        const history = recent.filter(t => Object.values(t.jobs).some(job => job.status === 'success'));
        const pages = Math.max(1, Math.ceil(history.length / PAGE_SIZE));
        page = Math.min(page, pages);
        return {
            running: this.running().map(task => ({ ...withVersion(task, this.notary), canCancel: canCancel(task) })),
            queue: this.waiting(), limit: LIMIT,
            history: history.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(task => withVersion(task, this.notary)),
            page, pages, total: history.length, pageSize: PAGE_SIZE,
            lastSync: this.lastSync, error: this.error,
            latestFailure: recent.find(t => ['failed', 'unknown'].includes(t.status)) || null
        };
    }

    start() {
        this.notary.poll();
        this.notaryTimer = setInterval(() => this.notary.poll(), 30000);
        this.notaryTimer.unref();
        this.timer = setInterval(() => this.requestSync(), 5000);
        this.timer.unref();
        this.requestSync();
    }

    async close() {
        clearInterval(this.timer);
        clearInterval(this.notaryTimer);
        await Promise.all([this.notary.uploading, ...this.notary.work.values()]);
        await this.syncing;
        while (this.fetching.size) await Promise.all(this.fetching.values());
        this.db.close();
    }

    requestSync(force = false) {
        if (this.syncing) return this.syncing;
        const busy = this.waiting().length || this.running().length || Date.now() - this.lastVisit < 60000;
        if (!force && !busy) return;
        if (!force && Date.now() - this.lastCheck < 20000) return;
        this.lastCheck = Date.now();
        this.syncing = this.sync().then(() => {
            this.error = '';
            this.lastSync = Date.now();
        }).catch(() => {
            this.error = 'GitHub 同步失败，已暂停派发并保留现有记录。请检查服务器 gh 登录状态和网络。';
        }).finally(() => { this.syncing = null; });
        return this.syncing;
    }

    async sync() {
        const runs = await this.github.runs(Date.now() - WEEK);
        const known = new Map(this.all().filter(t => t.runId).map(t => [t.runId, t]));
        // 新派发的 run 可能还未出现在列表里，也要跟踪跨过时间窗口的任务。
        for (const task of this.running()) {
            if (!runs.some(r => r.id === task.runId)) runs.push(await this.github.run(task.runId));
        }
        for (const run of runs) {
            const old = known.get(run.id);
            const completed = run.status === 'completed';
            const committedAt = (run.head_commit?.id === run.head_sha ? run.head_commit.timestamp : null)
                ?? (old?.sha === run.head_sha ? old.committedAt : undefined);
            // 修正旧缓存中已结束但仍显示为准备中的平台。
            if (old?.completedAt && old.attempt === run.run_attempt && completed &&
                !Object.values(old.jobs).some(job => job.status === 'preparing')) {
                // 旧记录直接从工作流列表补齐提交时间，无需重读 Job 和日志。
                if (!old.committedAt && committedAt && old.sha === run.head_sha) this.save({ ...old, committedAt });
                continue;
            }
            const jobs = await this.github.jobs(run.id, completed);
            const task = (old && this.tasks.get(old.id)) || { id: 'gh-' + run.id, branch: run.head_branch, sha: run.head_sha,
                createdAt: run.created_at, runId: run.id, team: '', jobs: {} };
            for (const [platform, job] of Object.entries(jobs)) {
                const prior = task.jobs[platform];
                if (prior?.jobId === job.jobId) {
                    job.downloads = prior.downloads;
                    job.retryAt = prior.retryAt;
                }
            }
            const cancelling = task.status === 'cancelling' && run.run_attempt === 1 && Date.now() - task.cancelAt < 120000;
            const result = ['success', 'cancelled'].includes(run.conclusion) ? run.conclusion : 'failed';
            this.save({
                ...task, jobs, sha: run.head_sha, committedAt, attempt: run.run_attempt, number: run.run_number,
                version: task.sha === run.head_sha ? task.version : undefined,
                status: completed ? result : cancelling ? 'cancelling' : 'running',
                completedAt: completed ? run.updated_at : null,
                message: task.sha !== run.head_sha ? 'GitHub 实际构建的提交与排队时不同，请核对版本。' : task.message
            });
        }
        if (!this.running().length) await this.dispatchNext();
        this.fillLinks();
        await this.fillRevisions();
    }

    // 旧队列和从 GitHub 同步的任务按实际提交补齐版本和时间。
    async fillRevisions() {
        const tasks = [...this.running(), ...this.waiting()].filter(task => task.version === undefined || task.committedAt === undefined);
        for (const sha of new Set(tasks.map(task => task.sha))) {
            let revision;
            try {
                revision = this.refs?.find(ref => ref.sha === sha) ?? await this.github.revision(sha);
            } catch {
                continue;
            }
            for (const task of tasks) {
                const current = this.tasks.get(task.id);
                if (current?.sha === sha) this.save({ ...current, version: current.version ?? revision.version,
                    committedAt: current.committedAt ?? revision.committedAt ?? null });
            }
        }
    }

    fillLinks() {
        for (const task of this.all()) {
            if (Date.parse(task.completedAt) < Date.now() - WEEK) {
                this.db.prepare('DELETE FROM builds WHERE id=?').run(task.id);
                this.tasks.delete(task.id);
                continue;
            }
            for (const [platform, job] of Object.entries(task.jobs)) {
                if (job.status === 'success' && !Object.keys(job.downloads).length && !this.fetching.has(job.jobId)) {
                    this.loadLinks(job, platform, task.id);
                }
            }
        }
    }

    // 日志可能很大，取链接不阻塞队列和状态刷新。
    loadLinks(job, platform, id) {
        if (this.fetching.size >= 2 || job.retryAt > Date.now()) return;
        const load = this.github.links(job.jobId, platform).catch(() => ({})).then(links => {
            const task = this.tasks.get(id);
            const current = task?.jobs[platform];
            if (current?.jobId !== job.jobId) return;
            current.downloads = links;
            if (!Object.keys(links).length) current.retryAt = Date.now() + 300000;
            this.save(task);
        }).catch(() => {
            this.error = '下载地址缓存写入失败，请检查服务器存储空间。';
        }).finally(() => {
            this.fetching.delete(job.jobId);
            this.fillLinks();
        });
        this.fetching.set(job.jobId, load);
    }

    async dispatchNext() {
        for (const task of this.waiting()) {
            if (this.tasks.get(task.id).status !== 'queued') continue;
            const head = await this.github.head(task.branch);
            // 查询分支期间，用户可能已经从队列中移除了这一单。
            if (this.tasks.get(task.id).status !== 'queued') continue;
            if (head !== task.sha) {
                this.lastBranches = 0;
                this.finish(task, 'failed', '排队期间分支已更新，请刷新分支后重新提交。');
                continue;
            }
            this.save({ ...task, status: 'dispatching' });
            let runId;
            try {
                runId = await this.github.dispatch(task);
            } catch {
                this.finish(task, 'unknown', uncertain);
                return;
            }
            this.save({ ...task, runId, status: 'running' });
            return;
        }
    }
}

module.exports = { BuildService, fail };
