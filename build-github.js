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

function summarizeJobs(jobs) {
    const result = {};
    for (const platform of ['windows', 'macos']) {
        const group = jobs.filter(job => job.name.includes(`/ build-${platform} /`));
        const build = group.find(job => job.name.endsWith(`/ build-${platform}`));
        const job = build && build.conclusion !== 'skipped' ? build : group.find(item => item.conclusion !== 'skipped');
        if (!job) continue;
        const preparing = job !== build;
        result[platform] = {
            jobId: job.id,
            status: preparing && (!job.conclusion || job.conclusion === 'success') ? 'preparing' : job.conclusion || job.status,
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
    return {
        async branches() {
            const refs = await pages(`${REPO}/branches?per_page=100`);
            const eligible = [];
            // 检查提交树中的文件，分支名不参与 GraphQL 拼接。
            for (let i = 0; i < refs.length; i += 50) {
                const batch = refs.slice(i, i + 50);
                const fields = batch.map(({ commit }, index) =>
                    `b${index}:object(expression:"${commit.sha}:.github/workflows/${WORKFLOW}"){... on Blob{oid}}
                     p${index}:object(expression:"${commit.sha}:product.json"){... on Blob{text}}`);
                const query = `query{repository(owner:"SUD-GLOBAL",name:"PinK"){${fields.join(' ')}}}`;
                const { data } = await json('graphql', '-f', 'query=' + query);
                batch.forEach(({ name, commit }, index) => {
                    if (!data.repository['b' + index]?.oid) return;
                    const version = branchVersion(data.repository['p' + index]?.text);
                    eligible.push({ name, sha: commit.sha, version });
                });
            }
            return eligible.sort((a, b) => a.name === 'main' ? -1 : b.name === 'main' ? 1 : a.name.localeCompare(b.name));
        },
        async version(sha) {
            const text = await call([`${REPO}/contents/product.json?ref=${encodeURIComponent(sha)}`,
                '-H', 'Accept: application/vnd.github.raw+json']);
            return branchVersion(text);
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
            // 按完成时间过滤，包含跨天完成的构建。常规轮询只需请求一页。
            const runs = [];
            for (let page = 1; ; page++) {
                const { workflow_runs: batch } = await json(`${RELEASE}/runs?per_page=100&page=${page}`);
                runs.push(...batch.filter(r => r.status !== 'completed' || Date.parse(r.updated_at) >= since));
                if (batch.length < 100 || Date.parse(batch.at(-1).created_at) < since) return runs;
            }
        },
        run(id) { return json(`${RUNS}/${id}`); },
        cancel(id) { return call([`${RUNS}/${id}/cancel`, '--method', 'POST']); },
        async jobs(id) {
            return summarizeJobs(await pages(`${RUNS}/${id}/jobs?per_page=100`, 'jobs'));
        },
        async links(jobId, platform) {
            return downloads(await call([`${REPO}/actions/jobs/${jobId}/logs`]), platform);
        }
    };
}

module.exports = { createGitHub, downloads, summarizeJobs };
