const express = require('express');
const { fail } = require('./build-service');

function createBuildRouter(service) {
    const router = express.Router();
    const handle = callback => (req, res, next) => Promise.resolve().then(() => callback(req, res)).catch(next);
    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    router.get('/branches', handle(async (req, res) => {
        res.json({ branches: await service.branches(req.query.refresh === '1') });
    }));
    router.get('/', handle((req, res) => {
        const page = Number(req.query.page ?? 1);
        if (!Number.isSafeInteger(page) || page < 1 || (req.query.days && req.query.days !== '7')) {
            fail(400, 'INVALID_PAGE', '仅支持最近 7 天，页码须为正整数。');
        }
        res.json(service.list(page));
    }));
    router.get('/:id', handle((req, res) => res.json(service.get(req.params.id))));
    router.get('/notarizations/:id', handle((req, res) => res.json(service.notary.get(req.params.id))));
    router.use(express.json({ limit: '4kb' }), (req, res, next) => {
        if (req.method !== 'POST') return next();
        if (!req.is('application/json')) fail(415, 'JSON_REQUIRED', '请使用 application/json。');
        const origin = req.get('origin');
        if (origin && !['http://' + req.get('host'), 'https://' + req.get('host')].includes(origin)) {
            fail(403, 'INVALID_ORIGIN', '请从当前站点提交打包任务。');
        }
        next();
    });
    router.post('/:id/cancel/prepare', handle((req, res) => {
        res.json(service.prepareCancel(req.params.id));
    }));
    router.post('/:id/cancel', handle(async (req, res) => {
        const task = await service.cancel(req.params.id, req.body?.token);
        res.status(task.status === 'cancelling' ? 202 : 200).json(task);
    }));
    router.post('/:id/notarize/prepare', handle((req, res) => {
        res.json(service.prepareNotarize(req.params.id));
    }));
    router.post('/:id/notarize', handle((req, res) => {
        res.status(202).json(service.notarize(req.params.id, req.body?.token));
    }));
    router.post('/', handle(async (req, res) => {
        const task = await service.submit(req.body, req.get('Idempotency-Key'));
        res.status(202).json(service.get(task.id));
    }));
    router.use((err, req, res, next) => {
        if (err.status === 429) res.set('Retry-After', '20');
        if ((err.status >= 400 && err.status < 500) || ['CANCEL_FAILED', 'NOTARY_UNAVAILABLE', 'NOTARY_BUSY'].includes(err.code)) {
            const error = err.type ? { code: 'INVALID_BODY', message: '请检查 JSON 格式和大小。' }
                : { code: err.code, message: err.message };
            return res.status(err.status).json({ error });
        }
        res.status(503).json({ error: { code: 'BUILD_UNAVAILABLE', message: '打包服务暂不可用，请检查服务器 gh 登录状态和网络。' } });
    });
    return router;
}

module.exports = { createBuildRouter };
