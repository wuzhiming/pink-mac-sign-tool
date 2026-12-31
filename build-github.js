const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

const REPO = 'repos/SUD-GLOBAL/PinK';
const WORKFLOW = 'pink-release-ext.yml';
const RELEASE = `${REPO}/actions/workflows/${WORKFLOW}`;
const RUNS = `${REPO}/actions/runs`;

async function gh(args) {
    const { stdout } = await exec('gh', ['api', ...args], {
        timeout: args[0].endsWith('/logs') ? 120000 : 30000, maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' }
    });
    return stdout;
}

function downloads(log, platform) {
    const links = {};
    const prefix = platform === 'windows' ? 'win32-' : 'darwin-';
    for (const match of log.matchAll(/https:\/\/download\.cocos\.org\/pink\/PinK-([\w.-]+)\.(zip|exe|dmg)(?=\s|$)/gi)) {
        if (match[1].startsWith(prefix) && !/\.(exe|dmg)$/i.test(match[1])) {
            links[match[2].toLowerCase()] = match[0];
        }
    }
    return links;
}

function summarizeJobs(jobs, completed = false) {
    const result = {};
    for (const platform of ['windows', 'macos']) {
        const group = jobs.filter(job => job.name.includes(`/ build-${platform} /`));
        const build = group.find(job => job.name.endsWith(`/ build-${platform}`));
        // 构建被跳过时，前置任务的成功不能掩盖后续步骤失败。
        const job = build && build.conclusion !== 'skipped' ? build :
            group.find(item => ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(item.conclusion))
            ?? group.find(item => item.conclusion === 'cancelled')
            ?? group.find(item => !item.conclusion)
            ?? group.find(item => item.conclusion !== 'skipped');
        if (!job) continue;
        const preparing = job !== build;
        const pending = preparing && (!job.conclusion || job.conclusion === 'success');
        result[platform] = {
            jobId: job.id,
            status: pending ? (completed ? 'skipped' : 'preparing') : job.conclusion || job.status,
            startedAt: preparing || job.status === 'queued' ? null : job.started_at,
            completedAt: preparing ? null : job.completed_at,
            downloads: {}
        };
    }
    return result;
}

function branchVersion(text) {
    try {
        const version = JSON.parse(text).pinkVersion;
        return typeof version === 'string' ? version.trim() || null : null;
    } catch {
        // 旧分支可能缺少 product.json，仍按工作流是否存在决定能否选择。
        return null;
    }
}

function createGitHub(call = gh) {
    async function json(path, ...args) {
        return JSON.parse(await call([path, ...args]));
    }
    async function pages(path, field) {
        const data = await json(path, '--paginate', '--slurp');
        return data.flatMap(page => field ? page[field] : page);
    }
    function revisionFields(sha, index) {
        return `p${index}:object(expression:"${sha}:product.json"){... on Blob{text}}
                c${index}:object(expression:"${sha}"){... on Commit{committedDate}}`;
    }
    function revision(repository, index) {
        return {
            version: branchVersion(repository['p' + index]?.text),
            committedAt: repository['c' + index]?.committedDate ?? null
        };
    }
    return {
        async branches() {
            const refs = await pages(`${REPO}/branches?per_page=100`);
            const eligible = [];
            // 检查提交树中的文件，分支名不参与 GraphQL 拼接。
            for (let i = 0; i < refs.length; i += 50) {
                const batch = refs.slice(i, i + 50);
                const fields = batch.map(({ commit }, index) =>
                    `b${index}:object(expression:"${commit.sha}:.github/workflows/${WORKFLOW}"){... on Blob{oid}}
                     ${revisionFields(commit.sha, index)}`);
                const query = `query{repository(owner:"SUD-GLOBAL",name:"PinK"){${fields.join(' ')}}}`;
                const { data } = await json('graphql', '-f', 'query=' + query);
                batch.forEach(({ name, commit }, index) => {
                    if (!data.repository['b' + index]?.oid) return;
                    eligible.push({ name, sha: commit.sha, ...revision(data.repository, index) });
                });
            }
            return eligible.sort((a, b) => a.name === 'main' ? -1 : b.name === 'main' ? 1 : a.name.localeCompare(b.name));
        },
        async revision(sha) {
            const query = `query{repository(owner:"SUD-GLOBAL",name:"PinK"){${revisionFields(sha, 0)}}}`;
            const { data } = await json('graphql', '-f', 'query=' + query);
            return revision(data.repository, 0);
        },
        async head(branch) {
            const path = branch.split('/').map(encodeURIComponent).join('/');
            try {
                return (await json(`${REPO}/git/ref/heads/${path}`)).object.sha;
            } catch (error) {
                if (error.stderr?.includes('HTTP 404')) return null;
                throw error;
            }
        },
        async dispatch({ branch, platform, notarize }) {
            const result = await json(`${RELEASE}/dispatches`, '--method', 'POST',
                '-H', 'X-GitHub-Api-Version: 2026-03-10', '-f', 'ref=' + branch,
                '-f', 'inputs[platform]=' + platform, '-f', 'inputs[build_type]=minified',
                '-F', 'inputs[notarize]=' + notarize);
            if (!Number.isSafeInteger(result.workflow_run_id)) throw new Error('Missing workflow run ID');
            return result.workflow_run_id;
        },
        async runs(since) {
            // 重跑保留最初的创建时间，因此每页都要检查。翻页时新增的运行可能导致重复。
            const runs = new Map();
            for (let page = 1; ; page++) {
                const { workflow_runs: batch } = await json(`${RELEASE}/runs?per_page=100&page=${page}&exclude_pull_requests=true`);
                for (const run of batch) {
                    if (run.status !== 'completed' || Date.parse(run.updated_at) >= since) runs.set(run.id, run);
                }
                if (batch.length < 100) return [...runs.values()];
            }
        },
        run(id) { return json(`${RUNS}/${id}`); },
        cancel(id) { return call([`${RUNS}/${id}/cancel`, '--method', 'POST']); },
        async jobs(id, completed) {
            return summarizeJobs(await pages(`${RUNS}/${id}/jobs?per_page=100`, 'jobs'), completed);
        },
        async links(jobId, platform) {
            return downloads(await call([`${REPO}/actions/jobs/${jobId}/logs`]), platform);
        }
    };
}

module.exports = { createGitHub, downloads, summarizeJobs };
