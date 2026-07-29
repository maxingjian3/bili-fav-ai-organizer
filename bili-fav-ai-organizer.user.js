// ==UserScript==
// @name         B站 AI 收藏夹安全整理器 (V9.0)
// @namespace    http://tampermonkey.net/
// @version      9.0.0
// @description  基于原 V8.1 改造：AI 分批分析、严格校验、预览确认、备份、断点续传和撤销
// @author       lisidesu
// @match        https://space.bilibili.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @connect      *
// ==/UserScript==

(function () {
    'use strict';

    /**
     * 说明：
     * 1. 默认只分析并预览，未点击“确认执行”不会创建收藏夹或移动资源。
     * 2. 任务只保存视频元数据和操作记录，不保存 B 站 Cookie、CSRF 或 API Token。
     */

    const APP = Object.freeze({
        VERSION: '9.0.0',
        TASK_VERSION: 1,
        TASK_KEY: 'bili_ai_sorter_v9_current_task',
        LAST_EXECUTION_KEY: 'bili_ai_sorter_v9_last_execution',
        CONFIG_KEY: 'bili_ai_sorter_v9_config',
        REVIEW_FOLDER: '待复核',
        SKIP_VALUE: '__SKIP_MOVE__',
        DEFAULT_FOLDER_NAME: '默认收藏夹',
        PAGE_SIZE: 20,
        MOVE_BATCH_SIZE: 50,
        MAX_PAGE_COUNT: 10000,
        MAX_LOG_LENGTH: 16000
    });

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function ok(data) {
        return Object.assign({ success: true }, data || {});
    }

    function fail(code, message, resources, extra) {
        return Object.assign({
            success: false,
            code: code || 'unknown_error',
            message: message || '未知错误',
            resources: resources || ''
        }, extra || {});
    }

    function now() {
        return new Date().toISOString();
    }

    function makeId(prefix) {
        return `${prefix || 'task'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    }

    function text(value, fallback) {
        if (value === null || value === undefined) return fallback || '';
        return String(value);
    }

    function redactSensitive(value, secret) {
        let output = text(value);
        if (secret) {
            const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            output = output.replace(new RegExp(escaped, 'g'), '***');
        }
        output = output
            .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
            .replace(/gh[pousr]_[A-Za-z0-9_]+/g, 'token_***');
        return output;
    }

    function safeErrorMessage(error, secret) {
        if (!error) return '未知错误';
        return redactSensitive(error.userMessage || error.message || error, secret).slice(0, 1200);
    }

    function appendLog(message, level) {
        const safeMessage = redactSensitive(message);
        const prefix = level === 'error' ? '✖ ' : level === 'warn' ? '⚠ ' : '➜ ';
        console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](`[B站 AI 整理] ${safeMessage}`);
        const logDiv = document.getElementById('ai-status-log');
        if (!logDiv) return;
        const line = document.createElement('div');
        line.style.marginTop = '4px';
        line.textContent = `${prefix}${safeMessage}`;
        logDiv.appendChild(line);
        while (logDiv.childNodes.length > 200) logDiv.removeChild(logDiv.firstChild);
        logDiv.scrollTop = logDiv.scrollHeight;
    }

    class AppError extends Error {
        constructor(code, message, details) {
            super(message);
            this.name = 'AppError';
            this.code = code || 'unknown_error';
            this.userMessage = message || '未知错误';
            this.details = details || {};
            this.retryable = Boolean(this.details.retryable);
        }
    }

    class CancelledError extends AppError {
        constructor(message) {
            super('cancelled', message || '任务已取消', { retryable: false });
            this.name = 'CancelledError';
        }
    }

    /** 油猴存储统一封装，兼容同步 API 和返回 Promise 的实现。 */
    const StorageManager = {
        async get(key, fallback) {
            try {
                return await Promise.resolve(GM_getValue(key, fallback));
            } catch (error) {
                throw new AppError('storage_read_error', '读取脚本存储失败，请检查油猴权限。', { cause: error });
            }
        },
        async set(key, value) {
            try {
                await Promise.resolve(GM_setValue(key, value));
                return ok();
            } catch (error) {
                throw new AppError('storage_write_error', '保存任务数据失败，已停止后续操作。', { cause: error });
            }
        },
        async remove(key) {
            try {
                await Promise.resolve(GM_deleteValue(key));
                return ok();
            } catch (error) {
                throw new AppError('storage_delete_error', '清除任务数据失败。', { cause: error });
            }
        }
    };

    const ConfigManager = {
        DEFAULTS: Object.freeze({
            apiBaseUrl: '',
            apiToken: '',
            modelName: '',
            aiBatchSize: 50,
            maxRetries: 3,
            requestTimeoutMs: 30000,
            lowConfidenceThreshold: 0.65,
            allowNewFolders: true,
            minNewFolderVideos: 3,
            classificationMode: 'preferExisting',
            customRequirements: '',
            enhancedAnalysis: false,
            biliRequestIntervalMs: 500
        }),

        normalize(saved) {
            const source = Object.assign({}, this.DEFAULTS, saved || {});
            const modeList = ['existingOnly', 'preferExisting', 'free'];
            const numberOr = (value, fallback) => {
                const parsed = Number(value);
                return Number.isFinite(parsed) ? parsed : fallback;
            };
            return {
                apiBaseUrl: text(source.apiBaseUrl).trim().replace(/\/+$/, ''),
                apiToken: text(source.apiToken).trim(),
                modelName: text(source.modelName).trim(),
                aiBatchSize: Math.max(1, Math.min(200, numberOr(source.aiBatchSize, 50))),
                maxRetries: Math.max(0, Math.min(5, numberOr(source.maxRetries, 3))),
                requestTimeoutMs: Math.max(5000, Math.min(180000, numberOr(source.requestTimeoutMs, 30000))),
                lowConfidenceThreshold: Math.max(0, Math.min(1, numberOr(source.lowConfidenceThreshold, 0.65))),
                allowNewFolders: Boolean(source.allowNewFolders),
                minNewFolderVideos: Math.max(1, Math.min(100, numberOr(source.minNewFolderVideos, 3))),
                classificationMode: modeList.includes(source.classificationMode) ? source.classificationMode : 'preferExisting',
                customRequirements: text(source.customRequirements).slice(0, 4000),
                enhancedAnalysis: Boolean(source.enhancedAnalysis),
                biliRequestIntervalMs: Math.max(200, Math.min(5000, numberOr(source.biliRequestIntervalMs, 500)))
            };
        },

        async load() {
            return this.normalize(await StorageManager.get(APP.CONFIG_KEY, this.DEFAULTS));
        },

        validate(config) {
            const errors = [];
            if (!config.apiBaseUrl) errors.push('请先在“设置”中填写 AI API 地址。');
            if (!config.apiToken) errors.push('请先在“设置”中填写 AI API Token。');
            if (!config.modelName) errors.push('请先在“设置”中填写模型名称。');
            if (config.apiBaseUrl) {
                try {
                    const parsed = new URL(config.apiBaseUrl);
                    if (!['http:', 'https:'].includes(parsed.protocol)) errors.push('AI API 地址必须使用 HTTP 或 HTTPS。');
                } catch (error) {
                    errors.push('AI API 地址格式不正确。');
                }
            }
            return { valid: errors.length === 0, errors };
        },

        async save(next) {
            const normalized = this.normalize(next);
            await StorageManager.set(APP.CONFIG_KEY, normalized);
            return normalized;
        },

        async clear() {
            await StorageManager.remove(APP.CONFIG_KEY);
            return ok();
        },

        withoutSecret(config) {
            const safe = Object.assign({}, config || {});
            delete safe.apiToken;
            return safe;
        }
    };

    /** 取消令牌会中止当前 GM_xmlhttpRequest，并阻止后续重试、AI 请求和移动操作。 */
    function createCancelToken() {
        const aborters = new Set();
        return {
            cancelled: false,
            reason: '',
            addAborter(fn) {
                if (this.cancelled) {
                    try { fn(); } catch (error) { /* 忽略已取消请求的清理异常 */ }
                    return () => {};
                }
                aborters.add(fn);
                return () => aborters.delete(fn);
            },
            cancel(reason) {
                if (this.cancelled) return;
                this.cancelled = true;
                this.reason = reason || '用户取消任务';
                aborters.forEach((fn) => {
                    try { fn(); } catch (error) { /* 取消清理不应阻塞状态保存 */ }
                });
                aborters.clear();
            },
            throwIfCancelled() {
                if (this.cancelled) throw new CancelledError(this.reason || '任务已取消');
            }
        };
    }

    function sleepWithCancel(ms, cancelToken) {
        if (!cancelToken) return sleep(ms);
        cancelToken.throwIfCancelled();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                removeAborter();
                resolve();
            }, ms);
            const removeAborter = cancelToken.addAborter(() => {
                clearTimeout(timer);
                reject(new CancelledError(cancelToken.reason));
            });
        });
    }

    /** 统一网络请求：超时、指数退避、错误分类和取消都在这里处理。 */
    const RequestClient = {
        rawRequest(options, cancelToken) {
            return new Promise((resolve, reject) => {
                let request = null;
                let finished = false;
                let timer = null;
                let removeAborter = () => {};
                const finish = (fn, value) => {
                    if (finished) return;
                    finished = true;
                    if (timer) clearTimeout(timer);
                    removeAborter();
                    fn(value);
                };
                const abort = () => {
                    try { if (request && request.abort) request.abort(); } catch (error) { /* noop */ }
                    finish(reject, new CancelledError(cancelToken && cancelToken.reason));
                };
                try {
                    request = GM_xmlhttpRequest({
                        method: options.method || 'GET',
                        url: options.url,
                        headers: options.headers || {},
                        data: options.body,
                        timeout: options.timeoutMs,
                        responseType: 'text',
                        anonymous: false,
                        onload(response) {
                            finish(resolve, {
                                status: Number(response.status) || 0,
                                text: text(response.responseText),
                                headers: text(response.responseHeaders)
                            });
                        },
                        onerror(error) {
                            finish(reject, new AppError('network_error', '网络请求失败。', { cause: error, retryable: true }));
                        },
                        ontimeout() {
                            finish(reject, new AppError('timeout', '请求超时。', { retryable: true }));
                        },
                        onabort() {
                            finish(reject, cancelToken && cancelToken.cancelled
                                ? new CancelledError(cancelToken.reason)
                                : new AppError('aborted', '请求被中止。', { retryable: false }));
                        }
                    });
                    if (options.timeoutMs > 0) {
                        timer = setTimeout(() => {
                            try { if (request && request.abort) request.abort(); } catch (error) { /* noop */ }
                            finish(reject, new AppError('timeout', '请求超时。', { retryable: true }));
                        }, options.timeoutMs + 2000);
                    }
                    if (cancelToken) removeAborter = cancelToken.addAborter(abort);
                } catch (error) {
                    finish(reject, new AppError('network_error', '无法创建网络请求。', { cause: error, retryable: true }));
                }
            });
        },

        isRetryable(error) {
            if (!error) return false;
            if (error instanceof CancelledError || error.code === 'cancelled') return false;
            if (error.retryable) return true;
            return ['network_error', 'timeout', 'rate_limited', 'server_error'].includes(error.code);
        },

        async request(options, cancelToken) {
            const retries = Math.max(0, Math.min(5, Number(options.retries) || 0));
            let lastError = null;
            for (let attempt = 0; attempt <= retries; attempt += 1) {
                if (cancelToken) cancelToken.throwIfCancelled();
                try {
                    const response = await this.rawRequest(options, cancelToken);
                    if (response.status < 200 || response.status >= 300) {
                        const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
                        const code = response.status === 429 ? 'rate_limited' : response.status >= 500 ? 'server_error' : 'http_error';
                        throw new AppError(code, `HTTP 请求失败（${response.status}）。`, {
                            status: response.status,
                            body: redactSensitive(response.text).slice(0, 1000),
                            retryable
                        });
                    }
                    return ok({ status: response.status, text: response.text, headers: response.headers });
                } catch (error) {
                    lastError = error instanceof AppError ? error : new AppError('network_error', '网络请求失败。', { cause: error, retryable: true });
                    if (!this.isRetryable(lastError) || attempt >= retries) break;
                    const delay = Math.min(12000, 800 * Math.pow(2, attempt)) + Math.floor(Math.random() * 300);
                    appendLog(`请求失败，将在 ${Math.ceil(delay / 1000)} 秒后进行第 ${attempt + 1} 次重试。`, 'warn');
                    await sleepWithCancel(delay, cancelToken);
                }
            }
            throw lastError || new AppError('network_error', '网络请求失败。');
        },

        async json(options, cancelToken) {
            const response = await this.request(options, cancelToken);
            try {
                return ok({ status: response.status, data: JSON.parse(response.text), rawText: response.text });
            } catch (error) {
                throw new AppError('json_format_error', '接口返回的不是合法 JSON。', {
                    status: response.status,
                    rawResponse: redactSensitive(response.text).slice(0, 4000),
                    retryable: false
                });
            }
        }
    };

    function getBiliData() {
        const readCookie = (name) => {
            const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
            return match ? decodeURIComponent(match[1]) : '';
        };
        return { mid: readCookie('DedeUserID'), csrf: readCookie('bili_jct') };
    }

    function getSourceMediaId() {
        const params = new URLSearchParams(window.location.search);
        const queryId = params.get('fid') || params.get('media_id') || params.get('id');
        if (queryId) return queryId;
        const pathMatch = window.location.pathname.match(/(?:favlist|favorite)[^/]*\/([0-9]+)/i);
        return pathMatch ? pathMatch[1] : '';
    }

    function buildQuery(params) {
        return Object.keys(params || {})
            .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '')
            .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`)
            .join('&');
    }

    function buildFormData(params) {
        return new URLSearchParams(params || {}).toString();
    }

    function classifyBiliCode(code, message) {
        const numeric = Number(code);
        if (numeric === -101) return new AppError('login_expired', 'B站登录状态已失效，请重新登录。', { retryable: false });
        if (numeric === -111) return new AppError('csrf_invalid', 'B站 CSRF 校验失败，请刷新 B 站页面后重试。', { retryable: false });
        if (numeric === -412) return new AppError('bili_risk_control', 'B站请求触发风控，请稍后再试并适当增大请求间隔。', { retryable: false });
        if (numeric === -352) return new AppError('bili_verify_required', 'B站要求进行安全验证，当前任务已停止。', { retryable: false });
        if (numeric === -400) return new AppError('bili_bad_request', `B站拒绝了请求：${text(message, '请求参数错误')}`, { retryable: false });
        return new AppError('bili_api_error', `B站接口错误（${text(code)}）：${text(message, '未知错误')}`, { retryable: false });
    }

    function normalizeMetadata(raw, index, sourceFolderName) {
        const source = raw || {};
        const id = source.id === undefined || source.id === null ? '' : String(source.id);
        const type = source.type === undefined || source.type === null ? '' : String(source.type);
        const title = text(source.title, '（无标题）').trim() || '（无标题）';
        const intro = text(source.intro || source.description).slice(0, 500);
        const upperName = text(source.upperName || source.upper_name || (source.upper && source.upper.name)).slice(0, 120);
        const category = text(source.category || source.tname || source.tag_name).slice(0, 120);
        const tags = Array.isArray(source.tags) ? source.tags.slice(0, 20).map((item) => text(item)).filter(Boolean) : text(source.tags || source.tag).slice(0, 300);
        const duration = source.duration === undefined || source.duration === null ? '' : source.duration;
        const invalidText = `${title} ${intro}`;
        const isUnavailable = !id || !type || Number(id) <= 0 || /失效|已删除|已下架|视频不存在|已被UP主删除/i.test(invalidText);
        const key = id && type ? `${id}:${type}` : `invalid:${index}`;
        return {
            key,
            id,
            type,
            title,
            intro,
            upperName,
            category,
            tags,
            duration,
            sourceFolderName: text(sourceFolderName, '当前收藏夹'),
            isUnavailable,
            rawState: text(source.fav_state || source.state)
        };
    }

    function splitIntoBatches(items, size) {
        const batches = [];
        for (let index = 0; index < items.length; index += size) {
            batches.push(items.slice(index, index + size));
        }
        return batches;
    }

    const BilibiliApi = {
        endpoint(path, params) {
            const query = buildQuery(params);
            return `https://api.bilibili.com${path}${query ? `?${query}` : ''}`;
        },

        async request(path, params, options, cancelToken) {
            const response = await RequestClient.json({
                method: options && options.method ? options.method : 'GET',
                url: this.endpoint(path, options && options.method === 'POST' ? undefined : params),
                headers: Object.assign({ 'Accept': 'application/json' }, options && options.headers ? options.headers : {}),
                body: options && options.body,
                timeoutMs: options && options.timeoutMs ? options.timeoutMs : 30000,
                retries: options && options.retries !== undefined ? options.retries : 3
            }, cancelToken);
            const data = response.data;
            if (!data || Number(data.code) !== 0) throw classifyBiliCode(data && data.code, data && data.message);
            return ok({ data: data.data, raw: data });
        },

        getAuth() {
            const biliData = getBiliData();
            if (!biliData.mid || !biliData.csrf) {
                throw new AppError('login_required', '请确认已登录 B 站，并允许脚本读取当前页面 Cookie。');
            }
            return biliData;
        },

        async getFolders(biliData, config, cancelToken) {
            const result = await this.request('/x/v3/fav/folder/created/list-all', { up_mid: biliData.mid }, {
                retries: config.maxRetries,
                timeoutMs: config.requestTimeoutMs
            }, cancelToken);
            const list = result.data && Array.isArray(result.data.list) ? result.data.list : [];
            const folders = list.map((folder) => ({
                id: String(folder.id),
                title: text(folder.title).trim() || `未命名收藏夹_${folder.id}`,
                isDefault: text(folder.title).trim() === APP.DEFAULT_FOLDER_NAME || Boolean(folder.is_default)
            })).filter((folder) => folder.id);
            return ok({ folders });
        },

        async getAllVideos(sourceMediaId, sourceFolderName, biliData, config, cancelToken, onPage) {
            const videos = [];
            for (let page = 1; page <= APP.MAX_PAGE_COUNT; page += 1) {
                if (cancelToken) cancelToken.throwIfCancelled();
                if (onPage) onPage(page);
                let result;
                try {
                    result = await this.request('/x/v3/fav/resource/list', {
                        media_id: sourceMediaId,
                        pn: page,
                        ps: APP.PAGE_SIZE,
                        platform: 'web'
                    }, {
                        retries: config.maxRetries,
                        timeoutMs: config.requestTimeoutMs
                    }, cancelToken);
                } catch (error) {
                    if (error instanceof CancelledError) throw error;
                    throw new AppError('read_page_failed', `读取收藏夹第 ${page} 页失败；已停止分析，不能把前面读到的部分数据当作完整收藏夹。`, {
                        cause: error,
                        page,
                        retryable: false
                    });
                }
                const pageData = result.data || {};
                if (!Array.isArray(pageData.medias)) {
                    throw new AppError('read_page_failed', `读取收藏夹第 ${page} 页返回的数据结构不完整；已停止分析。`, { page, retryable: false });
                }
                const pageVideos = Array.isArray(pageData.medias) ? pageData.medias : [];
                if (pageVideos.length === 0) break;
                videos.push(...pageVideos.map((video, index) => normalizeMetadata(video, videos.length + index, sourceFolderName)));
                const hasMore = pageData.has_more === true || pageData.hasMore === true;
                if (!hasMore && pageVideos.length < APP.PAGE_SIZE) break;
                await sleepWithCancel(config.biliRequestIntervalMs, cancelToken);
            }
            if (videos.length >= APP.MAX_PAGE_COUNT * APP.PAGE_SIZE) {
                throw new AppError('page_limit', '收藏夹分页数量超过安全上限，已停止分析。');
            }
            const seen = new Set();
            const duplicateKeys = [];
            videos.forEach((video) => {
                if (seen.has(video.key)) duplicateKeys.push(video.key);
                seen.add(video.key);
            });
            if (duplicateKeys.length > 0) {
                throw new AppError('duplicate_source_resources', `B站返回了重复资源 ID（共 ${duplicateKeys.length} 个），为避免误移动已停止分析。`, { duplicateKeys });
            }
            return ok({ videos });
        },

        async createFolder(title, biliData, config, cancelToken) {
            const folderName = text(title).trim();
            if (!folderName || folderName === APP.REVIEW_FOLDER) {
                return fail('invalid_folder_name', '收藏夹名称为空或保留名称不可用。', '');
            }
            const result = await this.request('/x/v3/fav/folder/add', undefined, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: buildFormData({ title: folderName, privacy: 1, csrf: biliData.csrf }),
                retries: config.maxRetries,
                timeoutMs: config.requestTimeoutMs
            }, cancelToken);
            const id = result.data && result.data.id;
            if (!id) return fail('folder_create_invalid_response', '创建收藏夹接口没有返回有效 ID。', '');
            return ok({ id: String(id), title: folderName });
        },

        /** 移动失败会返回明确的失败结构，调用方可以逐批统计并继续其它目标组。 */
        async moveResources(sourceMediaId, targetMediaId, resourcesStr, biliData, config, cancelToken) {
            if (!sourceMediaId || !targetMediaId || String(sourceMediaId) === String(targetMediaId)) {
                return fail('invalid_move_target', '来源和目标收藏夹无效或相同，已阻止移动。', resourcesStr);
            }
            try {
                const result = await this.request('/x/v3/fav/resource/move', undefined, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: buildFormData({
                        src_media_id: sourceMediaId,
                        tar_media_id: targetMediaId,
                        mid: biliData.mid,
                        resources: resourcesStr,
                        csrf: biliData.csrf
                    }),
                    retries: config.maxRetries,
                    timeoutMs: config.requestTimeoutMs
                }, cancelToken);
                return ok({ resources: resourcesStr, data: result.data });
            } catch (error) {
                if (error instanceof CancelledError) throw error;
                return fail(error.code, safeErrorMessage(error), resourcesStr, { details: error.details || {} });
            }
        }
    };

    function normalizeFolderName(name) {
        return text(name)
            .normalize('NFKC')
            .toLocaleLowerCase()
            .replace(/[\s\u3000]+/g, '')
            .replace(/[，。、《》“”‘’'"`~!！@#$%^&*()（）[\]{}【】:：;；,_，./\\|、+＝=<>《》?-]/g, '');
    }

    // 只用于提示“可能重复”，不自动合并两个已有收藏夹。
    function folderSimilarityKey(name) {
        let value = normalizeFolderName(name);
        const synonymGroups = [
            ['programming', 'coding', '编程', '代码', '开发'],
            ['music', '歌曲', '音乐', '歌单'],
            ['movie', 'film', '影视', '电影', '影片'],
            ['game', 'games', '游戏'],
            ['study', 'learning', '学习', '教程']
        ];
        synonymGroups.forEach((group) => {
            const canonical = group[0];
            group.slice(1).forEach((word) => { value = value.replace(word, canonical); });
        });
        return value;
    }

    function folderMap(folders) {
        const map = {};
        (folders || []).forEach((folder) => {
            const key = normalizeFolderName(folder.title);
            if (key && !map[key]) map[key] = folder;
        });
        return map;
    }

    function getSourceFolder(folders, sourceId) {
        return (folders || []).find((folder) => String(folder.id) === String(sourceId)) || {
            id: String(sourceId),
            title: '当前收藏夹',
            isDefault: false
        };
    }

    function resultKeyFromItem(item) {
        if (!item || item.id === undefined || item.id === null || item.type === undefined || item.type === null) return '';
        return `${String(item.id)}:${String(item.type)}`;
    }

    function makeUnavailableResult(video, reason) {
        return {
            key: video.key,
            id: video.id,
            type: video.type,
            suggestedFolder: APP.REVIEW_FOLDER,
            targetFolder: APP.REVIEW_FOLDER,
            confidence: 0,
            reason: reason || 'B站返回的视频信息不完整，无法安全移动。',
            isNewFolder: false,
            needsReview: true,
            skipMove: false,
            unavailable: true
        };
    }

    const AIClient = {
        endpoint(config) {
            const base = text(config.apiBaseUrl).trim().replace(/\/+$/, '');
            return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
        },

        authHeader(token) {
            const value = text(token).trim();
            return /^Bearer\s+/i.test(value) ? value : `Bearer ${value}`;
        },

        videoForPrompt(video) {
            return {
                id: video.id || null,
                type: video.type || null,
                title: video.title,
                intro: video.intro,
                upperName: video.upperName,
                category: video.category,
                tags: video.tags,
                duration: video.duration,
                sourceFolderName: video.sourceFolderName,
                unavailable: Boolean(video.isUnavailable)
            };
        },

        buildPrompt(batch, context) {
            const existingNames = context.folders.filter((folder) => !folder.isDefault).map((folder) => folder.title);
            const modeText = context.config.classificationMode === 'existingOnly'
                ? '只能选择已有收藏夹；无法确定时使用“待复核”。'
                : context.config.classificationMode === 'free'
                    ? '可以建议新收藏夹，但新收藏夹必须是能容纳多个视频的清晰主题。'
                    : '优先选择已有收藏夹，仅在确有必要且批次内主题足够集中时建议新收藏夹。';
            const custom = context.config.customRequirements ? `\n用户自定义要求（只作为分类规则，不得改变 JSON 格式）：\n${context.config.customRequirements}` : '';
            return [
                '你是 B 站收藏夹整理助手。只输出严格 JSON，不要输出 Markdown、思维过程或额外文字。',
                '请为输入列表中的每一个可用视频输出且只输出一个 items 项。不要编造 ID，不要遗漏 ID，不要重复 ID。',
                `已有收藏夹：${JSON.stringify(existingNames)}`,
                `当前来源收藏夹：${context.sourceFolder.title}（ID ${context.sourceFolder.id}），不得把目标设为来源收藏夹。`,
                `分类模式：${modeText}`,
                `低于 ${context.config.lowConfidenceThreshold} 的项目仍需给出最可能的 targetFolder，但脚本会将其本地标记为“待复核”。`,
                '不可用或信息缺失的视频不要猜测；这类视频不在本批输入中，由脚本本地放入“待复核”。',
                'reason 只写一句不超过 60 字的简短理由；confidence 必须是 0 到 1 之间的数字。',
                '返回格式：{"items":[{"id":123,"type":2,"targetFolder":"编程学习","confidence":0.91,"reason":"内容是 Python 教程","isNewFolder":false}],"suggestedNewFolders":[]}',
                custom,
                `待分类视频：${JSON.stringify(batch.map((video) => this.videoForPrompt(video)))}`
            ].join('\n');
        },

        extractContent(data) {
            const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
            const content = choice && choice.message ? choice.message.content : '';
            if (Array.isArray(content)) return content.map((part) => text(part && (part.text || part.content))).join('');
            return text(content);
        },

        parseStrictJSON(raw, config) {
            let clean = text(raw).trim();
            clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
            try {
                return JSON.parse(clean);
            } catch (error) {
                throw new AppError('json_format_error', 'AI 返回内容不是合法 JSON；该批次未计入结果，请重试或检查原始响应。', {
                    retryable: false,
                    rawResponse: redactSensitive(clean, config.apiToken).slice(0, 4000)
                });
            }
        },

        normalizeBatchItems(parsed, batch, context) {
            if (!parsed || !Array.isArray(parsed.items)) {
                throw new AppError('classification_format_error', 'AI JSON 缺少 items 数组；该批次未计入结果。');
            }
            const expected = new Map(batch.map((video) => [video.key, video]));
            const seen = new Set();
            const normalized = [];
            const problems = [];
            parsed.items.forEach((item, index) => {
                const key = resultKeyFromItem(item);
                if (!key) {
                    problems.push(`第 ${index + 1} 项缺少合法 id/type`);
                    return;
                }
                if (!expected.has(key)) {
                    problems.push(`返回了不属于本批次的 ID：${key}`);
                    return;
                }
                if (seen.has(key)) {
                    problems.push(`本批次重复返回 ID：${key}`);
                    return;
                }
                seen.add(key);
                const confidence = Number(item.confidence);
                const target = text(item.targetFolder).trim();
                if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) problems.push(`ID ${key} 的 confidence 不在 0 到 1 之间`);
                if (!target) problems.push(`ID ${key} 的 targetFolder 为空`);
                const reason = text(item.reason).trim().replace(/\s+/g, ' ').slice(0, 120) || 'AI 未提供简短理由';
                const video = expected.get(key);
                const needsReview = confidence < context.config.lowConfidenceThreshold || target === APP.REVIEW_FOLDER;
                normalized.push({
                    key,
                    id: video.id,
                    type: video.type,
                    suggestedFolder: target || APP.REVIEW_FOLDER,
                    targetFolder: needsReview ? APP.REVIEW_FOLDER : target,
                    confidence: Number.isFinite(confidence) ? confidence : 0,
                    reason,
                    isNewFolder: false,
                    needsReview,
                    skipMove: false,
                    unavailable: false
                });
            });
            batch.forEach((video) => {
                if (!seen.has(video.key)) problems.push(`AI 遗漏了 ID：${video.key}`);
            });
            if (problems.length > 0) {
                throw new AppError('classification_validation_error', `AI 第 ${context.batchIndex + 1} 批结果校验失败：${problems.slice(0, 8).join('；')}`, {
                    retryable: false,
                    problems
                });
            }
            return ok({
                items: normalized,
                suggestedNewFolders: Array.isArray(parsed.suggestedNewFolders) ? parsed.suggestedNewFolders.map((item) => text(item).trim()).filter(Boolean).slice(0, 30) : []
            });
        },

        async analyzeBatch(batch, context, cancelToken) {
            if (!batch.length) return ok({ items: [], suggestedNewFolders: [] });
            const body = {
                model: context.config.modelName,
                messages: [{ role: 'user', content: this.buildPrompt(batch, context) }],
                temperature: 0.1,
                response_format: { type: 'json_object' }
            };
            const headers = {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Authorization': this.authHeader(context.config.apiToken)
            };
            let response;
            try {
                response = await RequestClient.json({
                    method: 'POST',
                    url: this.endpoint(context.config),
                    headers,
                    body: JSON.stringify(body),
                    timeoutMs: context.config.requestTimeoutMs,
                    retries: context.config.maxRetries
                }, cancelToken);
            } catch (error) {
                // 部分兼容 OpenAI 的服务不接受 response_format，安全地降级为本地 JSON 校验。
                if (error.code === 'http_error' && error.details && Number(error.details.status) === 400) {
                    const fallback = Object.assign({}, body);
                    delete fallback.response_format;
                    response = await RequestClient.json({
                        method: 'POST',
                        url: this.endpoint(context.config),
                        headers,
                        body: JSON.stringify(fallback),
                        timeoutMs: context.config.requestTimeoutMs,
                        retries: context.config.maxRetries
                    }, cancelToken);
                } else {
                    if (error.code === 'http_error' && error.details && [401, 403].includes(Number(error.details.status))) {
                        throw new AppError('token_invalid', 'AI Token 无效、过期或没有调用该模型的权限，请在设置中更新。', { retryable: false });
                    }
                    if (error.code === 'http_error' && error.details && Number(error.details.status) === 404) {
                        throw new AppError('model_unavailable', 'AI API 地址或模型不可用，请检查设置。', { retryable: false });
                    }
                    throw error;
                }
            }
            const content = this.extractContent(response.data);
            if (!content) throw new AppError('empty_ai_response', 'AI 返回为空，该批次未计入结果。');
            const parsed = this.parseStrictJSON(content, context.config);
            return this.normalizeBatchItems(parsed, batch, context);
        }
    };

    /**
     * 独立的全量校验：执行前和每次人工修改后都会调用。
     * 它不信任 AI 的 isNewFolder，而是根据当前 B 站收藏夹列表重新判断。
     */
    function validateClassificationResult(task, results, config, folders) {
        const issues = [];
            const existingByName = folderMap(folders);
        const originals = Array.isArray(task.videos) ? task.videos : [];
        const originalMap = new Map();
        originals.forEach((video) => {
            if (originalMap.has(video.key)) issues.push(`原始数据中存在重复资源：${video.key}`);
            originalMap.set(video.key, video);
        });
        const resultMap = results && typeof results === 'object' ? results : {};
        const resultKeys = Object.keys(resultMap);
        const seen = new Set();
        const normalized = {};
        const newGroups = {};
        let reviewCount = 0;
        let skippedCount = 0;
        let executableCount = 0;

        originals.forEach((video) => {
            const result = resultMap[video.key];
            if (!result) {
                issues.push(`遗漏视频：${video.title}（${video.key}）`);
                return;
            }
            const key = result.key || video.key;
            if (seen.has(key)) issues.push(`重复分类视频：${key}`);
            seen.add(key);
            if (String(result.id) !== String(video.id) || String(result.type) !== String(video.type)) {
                issues.push(`视频 ID/type 与原始数据不一致：${video.title}（${video.key}）`);
            }
            const isSkip = Boolean(result.skipMove) || result.targetFolder === APP.SKIP_VALUE;
            const target = isSkip ? APP.SKIP_VALUE : text(result.targetFolder).trim();
            if (!target) issues.push(`分类名称为空：${video.title}`);
            const actualExisting = !isSkip && target !== APP.REVIEW_FOLDER ? existingByName[normalizeFolderName(target)] : null;
            const canonicalTarget = actualExisting ? actualExisting.title : target;
            const manualOverride = task.manualOverrides && task.manualOverrides[video.key];
            const manuallyResolved = Boolean(manualOverride && !manualOverride.skipMove && manualOverride.targetFolder && manualOverride.targetFolder !== APP.REVIEW_FOLDER);
            const candidateTarget = !manualOverride && target === APP.REVIEW_FOLDER
                ? text(result.proposedNewFolder || result.suggestedFolder).trim() || target
                : target;
            const lowConfidence = !manuallyResolved && Number(result.confidence) < Number(config.lowConfidenceThreshold);
            const unavailable = Boolean(video.isUnavailable || result.unavailable);
            const candidateExisting = !isSkip && candidateTarget !== APP.REVIEW_FOLDER ? existingByName[normalizeFolderName(candidateTarget)] : null;
            const candidateCanonicalTarget = candidateExisting ? candidateExisting.title : candidateTarget;
            const candidateIsNew = Boolean(candidateCanonicalTarget && candidateCanonicalTarget !== APP.REVIEW_FOLDER && !candidateExisting);
            if (!isSkip && candidateTarget !== APP.REVIEW_FOLDER && normalizeFolderName(candidateTarget) === normalizeFolderName(task.sourceFolder.title)) {
                issues.push(`目标收藏夹不能是当前来源收藏夹：${video.title}`);
            }
            const approvedNewFolder = !candidateIsNew || Boolean(task.newFolderApprovals && task.newFolderApprovals[candidateCanonicalTarget] === true);
            const needsReview = !isSkip && (canonicalTarget === APP.REVIEW_FOLDER || Boolean(result.needsReview) || lowConfidence || unavailable || (candidateIsNew && !approvedNewFolder));
            if (!isSkip && canonicalTarget === APP.REVIEW_FOLDER) reviewCount += 1;
            if (needsReview && canonicalTarget !== APP.REVIEW_FOLDER) reviewCount += 1;
            if (isSkip) skippedCount += 1;
            if (candidateIsNew) {
                if (!newGroups[candidateCanonicalTarget]) newGroups[candidateCanonicalTarget] = [];
                newGroups[candidateCanonicalTarget].push(video.key);
            }
            if (!isSkip && !needsReview) {
                executableCount += 1;
            }
            normalized[video.key] = Object.assign({}, result, {
                key: video.key,
                id: video.id,
                type: video.type,
                targetFolder: needsReview ? APP.REVIEW_FOLDER : candidateCanonicalTarget,
                proposedNewFolder: candidateIsNew ? candidateCanonicalTarget : '',
                isNewFolder: candidateIsNew,
                needsReview,
                skipMove: isSkip
            });
        });

        resultKeys.forEach((key) => {
            if (!originalMap.has(key)) issues.push(`AI 返回了原始列表中不存在的 ID：${key}`);
        });

        Object.keys(newGroups).forEach((name) => {
            const count = newGroups[name].length;
            if (existingByName[normalizeFolderName(name)]) {
                issues.push(`新分类名称与已有收藏夹重复：${name}`);
            } else {
                const similar = (folders || []).find((folder) => folderSimilarityKey(folder.title) === folderSimilarityKey(name));
                if (similar) issues.push(`新分类“${name}”与已有收藏夹“${similar.title}”可能是近义重复，请在预览中改用已有收藏夹。`);
            }
            if (config.classificationMode === 'existingOnly' || !config.allowNewFolders) {
                issues.push(`新分类“${name}”不符合当前分类模式，已要求改为待复核。`);
            } else if (count < config.minNewFolderVideos) {
                issues.push(`新分类“${name}”只有 ${count} 条视频，少于最低 ${config.minNewFolderVideos} 条。`);
            }
            if (task.newFolderApprovals && task.newFolderApprovals[name] !== true) {
                issues.push(`新分类“${name}”尚未在预览界面批准创建。`);
            }
        });

        const missing = originals.filter((video) => !seen.has(video.key));
        missing.forEach((video) => {
            if (video.isUnavailable) {
                normalized[video.key] = makeUnavailableResult(video, '原始视频信息不完整，不能交给 AI 猜测。');
            }
        });

        const counts = {
            success: executableCount,
            failed: 0,
            skipped: skippedCount,
            review: reviewCount,
            newFolders: Object.keys(newGroups).length,
            total: originals.length
        };
        const hasBlockingIssues = issues.length > 0;
        const canExecute = !hasBlockingIssues && reviewCount === 0 && executableCount > 0;
        return {
            ok: !hasBlockingIssues,
            canExecute,
            issues,
            normalized,
            newGroups,
            counts,
            missingKeys: missing.map((video) => video.key)
        };
    }

    const TaskManager = {
        async load() {
            const task = await StorageManager.get(APP.TASK_KEY, null);
            if (!task || Number(task.version) !== APP.TASK_VERSION) return null;
            if (task.status === 'analyzing' || task.status === 'analysis_paused') {
                (task.batches || []).forEach((batch) => {
                    if (batch.status === 'running') {
                        batch.status = 'pending';
                        batch.error = '页面刷新时批次请求中断，等待继续。';
                    }
                });
            }
            return task;
        },

        async save(task) {
            task.updatedAt = now();
            await StorageManager.set(APP.TASK_KEY, task);
            return task;
        },

        async clear() {
            await StorageManager.remove(APP.TASK_KEY);
        },

        create(sourceFolder, folders, videos, config) {
            const validVideos = videos.filter((video) => !video.isUnavailable);
            const rawBatches = splitIntoBatches(validVideos, config.aiBatchSize);
            const task = {
                version: APP.TASK_VERSION,
                appVersion: APP.VERSION,
                taskId: makeId('sort'),
                createdAt: now(),
                updatedAt: now(),
                status: 'analyzing',
                sourceFolder: {
                    id: String(sourceFolder.id),
                    title: text(sourceFolder.title, '当前收藏夹')
                },
                folders: (folders || []).map((folder) => ({ id: String(folder.id), title: folder.title, isDefault: Boolean(folder.isDefault) })),
                videos: videos.map((video) => Object.assign({}, video)),
                batches: rawBatches.map((batch, index) => ({
                    index,
                    status: 'pending',
                    videoKeys: batch.map((video) => video.key),
                    results: [],
                    suggestedNewFolders: [],
                    error: '',
                    attempts: 0
                })),
                results: {},
                manualOverrides: {},
                newFolderApprovals: {},
                analysisProgress: { completed: 0, total: rawBatches.length },
                execution: null,
                summary: null,
                configSnapshot: ConfigManager.withoutSecret(config)
            };
            videos.filter((video) => video.isUnavailable).forEach((video) => {
                task.results[video.key] = makeUnavailableResult(video);
            });
            return task;
        },

        batchVideos(task, batchIndex) {
            const batch = task.batches[batchIndex];
            if (!batch) return [];
            const byKey = new Map(task.videos.map((video) => [video.key, video]));
            return batch.videoKeys.map((key) => byKey.get(key)).filter(Boolean);
        },

        completedBatches(task) {
            return (task.batches || []).filter((batch) => batch.status === 'completed').length;
        },

        pendingBatchIndexes(task) {
            return (task.batches || []).filter((batch) => batch.status !== 'completed').map((batch) => batch.index);
        },

        applyBatchResults(task, batchIndex, batchResult) {
            const batch = task.batches[batchIndex];
            if (!batch) throw new AppError('batch_not_found', '找不到要保存的批次。');
            batch.status = 'completed';
            batch.results = batchResult.items;
            batch.suggestedNewFolders = batchResult.suggestedNewFolders || [];
            batch.error = '';
            batchResult.items.forEach((item) => { task.results[item.key] = item; });
            task.analysisProgress.completed = this.completedBatches(task);
            return task;
        },

        markBatchFailed(task, batchIndex, error) {
            const batch = task.batches[batchIndex];
            if (!batch) return task;
            batch.status = 'failed';
            batch.error = safeErrorMessage(error);
            batch.attempts = Number(batch.attempts || 0) + 1;
            task.analysisProgress.completed = this.completedBatches(task);
            return task;
        },

        applyOverride(task, key, targetFolder, skipMove) {
            const result = task.results[key];
            if (!result) return false;
            const target = skipMove ? APP.SKIP_VALUE : text(targetFolder).trim();
            task.manualOverrides[key] = { targetFolder: target, skipMove: Boolean(skipMove), updatedAt: now() };
            result.targetFolder = target;
            result.skipMove = Boolean(skipMove);
            result.needsReview = target === APP.REVIEW_FOLDER;
            if (target !== APP.REVIEW_FOLDER && target !== APP.SKIP_VALUE) result.suggestedFolder = result.suggestedFolder || target;
            return true;
        },

        createExecutionRecord(task, validation) {
            const entries = task.videos.map((video) => {
                const item = validation.normalized[video.key];
                const needsReview = !item || Boolean(item.needsReview) || item.targetFolder === APP.REVIEW_FOLDER;
                const skipMove = Boolean(item && item.skipMove) || !item;
                return {
                    videoId: video.id,
                    videoType: video.type,
                    videoKey: video.key,
                    title: video.title,
                    sourceFolderId: String(task.sourceFolder.id),
                    sourceFolderName: task.sourceFolder.title,
                    targetFolderId: item && !needsReview && !skipMove ? null : '',
                    targetFolderName: item ? item.targetFolder : APP.REVIEW_FOLDER,
                    status: needsReview ? 'needs_review' : skipMove ? 'skipped' : 'pending',
                    errorMessage: needsReview ? '待复核，未执行移动' : skipMove ? '用户标记为不移动' : '',
                    executedAt: '',
                    undoStatus: ''
                };
            });
            return {
                taskId: task.taskId,
                executedAt: now(),
                sourceFolderId: String(task.sourceFolder.id),
                sourceFolderName: task.sourceFolder.title,
                entries,
                summary: { success: 0, failed: 0, skipped: 0, review: 0, newFolders: 0 }
            };
        },

        calculateExecutionSummary(execution) {
            const entries = execution && Array.isArray(execution.entries) ? execution.entries : [];
            return {
                success: entries.filter((entry) => entry.status === 'success').length,
                failed: entries.filter((entry) => entry.status === 'failed').length,
                skipped: entries.filter((entry) => entry.status === 'skipped').length,
                review: entries.filter((entry) => entry.status === 'needs_review').length,
                undone: entries.filter((entry) => entry.undoStatus === 'success').length,
                undoFailed: entries.filter((entry) => entry.undoStatus === 'failed').length,
                newFolders: Number(execution && execution.summary && execution.summary.newFolders) || 0
            };
        }
    };

    const BackupManager = {
        async saveLastExecution(execution) {
            await StorageManager.set(APP.LAST_EXECUTION_KEY, execution);
        },

        async loadLastExecution() {
            return StorageManager.get(APP.LAST_EXECUTION_KEY, null);
        },

        buildExportData(task, lastExecution) {
            return {
                exportVersion: 1,
                exportedAt: now(),
                appVersion: APP.VERSION,
                task: task ? JSON.parse(JSON.stringify(task)) : null,
                lastExecution: lastExecution ? JSON.parse(JSON.stringify(lastExecution)) : null,
                note: '本备份不包含 API Token、B站 Cookie、CSRF 或其它登录信息。'
            };
        },

        async exportJSON(task, lastExecution) {
            const payload = this.buildExportData(task, lastExecution);
            const content = JSON.stringify(payload, null, 2);
            const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = `bilibili-ai-sort-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            return ok();
        }
    };

    const PreviewUI = {
        root: null,
        panel: null,
        elements: {},
        initialized: false,
        create(tag, className, content) {
            const node = document.createElement(tag);
            if (className) node.className = className;
            if (content !== undefined) node.textContent = content;
            return node;
        },
        button(id, label, className) {
            const button = this.create('button', className || '', label);
            button.id = id;
            button.type = 'button';
            return button;
        },
        init() {
            if (this.initialized || document.getElementById('ai-sort-wrapper')) return;
            this.initialized = true;
            const style = document.createElement('style');
            style.textContent = `
                #ai-sort-wrapper,#ai-sort-settings{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:#222}
                #ai-sort-wrapper{position:fixed;right:24px;bottom:24px;width:min(780px,calc(100vw - 32px));max-height:calc(100vh - 48px);z-index:2147483000;display:none;flex-direction:column;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 10px 35px rgba(0,0,0,.22);overflow:hidden}
                #ai-sort-float{position:fixed;right:24px;bottom:24px;z-index:2147482999;background:#fb7299;color:#fff;width:58px;height:58px;border-radius:50%;display:flex;align-items:center;justify-content:center;text-align:center;font-size:12px;font-weight:700;cursor:pointer;box-shadow:0 5px 16px rgba(251,114,153,.42)}
                #ai-sort-wrapper .ai-head{background:#fb7299;color:#fff;padding:12px 15px;display:flex;align-items:center;justify-content:space-between;font-weight:700}
                #ai-sort-wrapper .ai-body{padding:12px;overflow:auto;background:#fff}
                #ai-sort-wrapper button{border:0;border-radius:6px;padding:7px 10px;cursor:pointer;background:#f3f4f6;color:#222;font-size:12px}
                #ai-sort-wrapper button.primary{background:#fb7299;color:#fff}.ai-danger{background:#ef4444!important;color:#fff!important}.ai-success{background:#16a34a!important;color:#fff!important}
                #ai-sort-wrapper button:disabled{opacity:.45;cursor:not-allowed}
                #ai-sort-wrapper input,#ai-sort-wrapper select,#ai-sort-wrapper textarea,#ai-sort-settings input,#ai-sort-settings select,#ai-sort-settings textarea{box-sizing:border-box;border:1px solid #d1d5db;border-radius:5px;padding:6px;font-size:12px;background:#fff;color:#222}
                #ai-sort-wrapper .ai-toolbar,#ai-sort-wrapper .ai-filters{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px}
                #ai-sort-wrapper .ai-toolbar button{flex:1 0 auto}.ai-muted{color:#6b7280;font-size:12px}.ai-status{background:#f8fafc;border:1px solid #e5e7eb;border-radius:6px;padding:7px;font-size:12px;white-space:pre-wrap}
                #ai-status-log{height:92px;overflow:auto;background:#111827;color:#d1d5db;border-radius:6px;padding:7px;font-size:11px;word-break:break-word;margin:8px 0}
                #ai-sort-wrapper .ai-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(115px,1fr));gap:6px;margin:8px 0}.ai-stat{background:#f8fafc;border-radius:6px;padding:7px;font-size:12px}.ai-stat strong{display:block;font-size:17px;color:#111827}
                #ai-sort-wrapper .ai-errors{color:#991b1b;background:#fef2f2;border:1px solid #fecaca;padding:7px;border-radius:6px;font-size:12px;margin:8px 0}.ai-errors ul{margin:5px 0 0 18px;padding:0}
                #ai-sort-wrapper .ai-table-wrap{max-height:390px;overflow:auto;border:1px solid #e5e7eb;border-radius:6px}.ai-table{border-collapse:collapse;width:100%;font-size:11px}.ai-table th,.ai-table td{border-bottom:1px solid #eee;padding:6px;vertical-align:top;text-align:left}.ai-table th{position:sticky;top:0;background:#f9fafb;z-index:1}.ai-table .ai-group td{background:#fdf2f8;color:#9d174d;font-weight:700}.ai-title{font-weight:600;max-width:210px;word-break:break-word}.ai-reason{color:#4b5563;max-width:160px;word-break:break-word}.ai-review{color:#b45309;font-weight:700}.ai-ok{color:#15803d}.ai-fail{color:#b91c1c}.ai-new-folder{background:#fff7ed;border:1px solid #fed7aa;padding:7px;border-radius:6px;font-size:12px;margin:8px 0}.ai-new-folder label{display:block;margin:4px 0}.ai-resume{background:#eff6ff;border:1px solid #bfdbfe;padding:8px;border-radius:6px;margin-bottom:8px;font-size:12px}.ai-modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2147483001;display:flex;align-items:center;justify-content:center;padding:16px}.ai-modal{width:min(620px,100%);max-height:calc(100vh - 32px);overflow:auto;background:#fff;border-radius:10px;padding:16px;box-shadow:0 10px 35px rgba(0,0,0,.28)}.ai-modal h3{margin:0 0 12px}.ai-form-row{display:grid;grid-template-columns:150px 1fr;gap:8px;align-items:center;margin:8px 0;font-size:12px}.ai-form-row textarea{min-height:80px;resize:vertical}.ai-form-help{font-size:11px;color:#6b7280;margin-top:2px}.ai-modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
            `;
            document.head.appendChild(style);

            const floatButton = this.button('ai-sort-float', 'AI\n整理');
            floatButton.style.whiteSpace = 'pre-line';
            const panel = this.create('div');
            panel.id = 'ai-sort-wrapper';
            panel.style.display = 'none';
            const head = this.create('div', 'ai-head');
            const headTitle = this.create('span', '', 'AI 收藏夹安全整理器');
            const close = this.button('ai-close-btn', '×');
            close.style.cssText = 'background:transparent;color:#fff;font-size:20px;padding:0 4px';
            head.append(headTitle, close);
            const body = this.create('div', 'ai-body');
            const status = this.create('div', 'ai-status', '当前页面：检测中…');
            const resume = this.create('div', 'ai-resume');
            resume.style.display = 'none';
            const resumeText = this.create('span');
            const resumeContinue = this.button('ai-resume-continue', '继续上次任务', 'primary');
            const resumeDiscard = this.button('ai-resume-discard', '放弃上次任务', 'ai-danger');
            resume.append(resumeText, this.create('div'), resumeContinue, resumeDiscard);

            const toolbar = this.create('div', 'ai-toolbar');
            const start = this.button('ai-start-btn', '开始分析', 'primary');
            const confirm = this.button('ai-confirm-btn', '确认执行', 'ai-success');
            const cancel = this.button('ai-cancel-btn', '取消任务', 'ai-danger');
            const exportButton = this.button('ai-export-btn', '导出备份');
            const undo = this.button('ai-undo-btn', '撤销上次整理');
            const clear = this.button('ai-clear-btn', '清除任务数据');
            const settings = this.button('ai-settings-btn', '设置');
            toolbar.append(start, confirm, cancel, exportButton, undo, clear, settings);

            const log = this.create('div');
            log.id = 'ai-status-log';
            log.textContent = '等待操作…';
            const progress = this.create('div', 'ai-muted', '暂无任务');
            const filters = this.create('div', 'ai-filters');
            const search = document.createElement('input');
            search.id = 'ai-search'; search.placeholder = '搜索视频标题'; search.style.flex = '1 1 180px';
            const low = document.createElement('input'); low.type = 'checkbox'; low.id = 'ai-filter-low';
            const lowLabel = this.create('label', 'ai-muted', '仅低置信度'); lowLabel.prepend(low);
            const review = document.createElement('input'); review.type = 'checkbox'; review.id = 'ai-filter-review';
            const reviewLabel = this.create('label', 'ai-muted', '仅待复核'); reviewLabel.prepend(review);
            const selectAll = document.createElement('input'); selectAll.type = 'checkbox'; selectAll.id = 'ai-select-all';
            const selectAllLabel = this.create('label', 'ai-muted', '全选当前筛选'); selectAllLabel.prepend(selectAll);
            const batchTarget = document.createElement('select'); batchTarget.id = 'ai-batch-target'; batchTarget.style.maxWidth = '170px';
            const batchApply = this.button('ai-batch-apply', '批量改目标');
            const markSkip = this.button('ai-mark-skip', '标记不移动');
            filters.append(search, lowLabel, reviewLabel, selectAllLabel, batchTarget, batchApply, markSkip);

            const summary = this.create('div', 'ai-summary');
            const newFolders = this.create('div', 'ai-new-folder');
            newFolders.style.display = 'none';
            const errors = this.create('div', 'ai-errors');
            errors.style.display = 'none';
            const tableWrap = this.create('div', 'ai-table-wrap');
            const table = this.create('table', 'ai-table');
            const thead = this.create('thead');
            const headRow = this.create('tr');
            ['选择', '视频 / UP主', '原收藏夹', 'AI 建议', '当前目标', '置信度', '理由', '状态'].forEach((label) => headRow.appendChild(this.create('th', '', label)));
            thead.appendChild(headRow);
            const tbody = this.create('tbody');
            table.append(thead, tbody); tableWrap.appendChild(table);

            body.append(status, resume, toolbar, log, progress, filters, summary, newFolders, errors, tableWrap);
            panel.append(head, body);
            document.body.append(floatButton, panel);
            this.root = floatButton; this.panel = panel;
            this.elements = { status, resume, resumeText, toolbar, start, confirm, cancel, exportButton, undo, clear, settings, log, progress, filters, search, low, review, selectAll, batchTarget, batchApply, markSkip, summary, newFolders, errors, tbody, tableWrap };

            floatButton.addEventListener('click', () => { floatButton.style.display = 'none'; panel.style.display = 'flex'; });
            close.addEventListener('click', () => { panel.style.display = 'none'; floatButton.style.display = 'flex'; });
            start.addEventListener('click', () => Controller.startAnalysis());
            confirm.addEventListener('click', () => Controller.executeTask());
            cancel.addEventListener('click', () => Controller.cancelTask());
            exportButton.addEventListener('click', () => Controller.exportBackup());
            undo.addEventListener('click', () => Controller.undoLast());
            clear.addEventListener('click', () => Controller.clearTask());
            settings.addEventListener('click', () => SettingsUI.open());
            resumeContinue.addEventListener('click', () => Controller.resumeTask());
            resumeDiscard.addEventListener('click', () => Controller.discardTask());
            [search, low, review].forEach((element) => element.addEventListener('input', () => this.renderResults()));
            selectAll.addEventListener('change', () => {
                this.elements.tbody.querySelectorAll('input[data-ai-row-select]').forEach((checkbox) => { checkbox.checked = selectAll.checked; });
            });
            batchApply.addEventListener('click', () => Controller.applyBatchTarget(batchTarget.value));
            markSkip.addEventListener('click', () => Controller.applyBatchTarget(APP.SKIP_VALUE, true));
            if (typeof GM_registerMenuCommand === 'function') GM_registerMenuCommand('B站 AI 整理设置', () => SettingsUI.open());
        },
        open() {
            if (!this.initialized) this.init();
            if (this.root) this.root.style.display = 'none';
            if (this.panel) this.panel.style.display = 'flex';
        },
        render(task, validation, lastExecution, context) {
            if (!this.initialized) this.init();
            const e = this.elements;
            const source = context && context.sourceId ? `${context.sourceName || '当前收藏夹'}（ID ${context.sourceId}）` : '未识别当前收藏夹';
            e.status.textContent = `当前页面：${source}\n任务状态：${task ? task.status : '无任务'}${task ? `\n任务 ID：${task.taskId}` : ''}`;
            const running = Boolean(context && (context.analysisRunning || context.executionRunning));
            e.start.textContent = task && (task.status === 'analysis_paused' || task.status === 'analyzing') ? '继续分析' : '开始分析';
            e.start.disabled = running || Boolean(task && task.status === 'executing');
            e.confirm.disabled = running || !validation || !validation.canExecute || !task || task.status !== 'preview';
            e.cancel.disabled = !task || (!running && ['completed', 'cancelled', 'abandoned'].includes(task.status));
            e.exportButton.disabled = !task && !lastExecution;
            e.undo.disabled = !lastExecution || Boolean(context && context.executionRunning);
            e.clear.disabled = running;
            e.progress.textContent = task ? this.progressText(task, validation) : '暂无任务';
            e.resume.style.display = 'none';
            if (context && context.resumePending) {
                e.resume.style.display = 'block';
                e.resumeText.textContent = `检测到未完成任务：${task ? task.taskId : ''}，状态为“${task ? task.status : ''}”。请选择继续或放弃。`;
            }
            this.renderSummary(task, validation, lastExecution);
            this.renderNewFolders(task, validation);
            this.renderErrors(task, validation);
            this.renderResults();
        },
        progressText(task, validation) {
            if (!task) return '暂无任务';
            const batches = task.batches || [];
            const done = batches.filter((batch) => batch.status === 'completed').length;
            const failed = batches.filter((batch) => batch.status === 'failed').length;
            const base = `分析批次：${done}/${batches.length}${failed ? `，失败 ${failed} 批` : ''}`;
            if (task.status === 'executing' || task.execution) {
                const summary = task.execution ? TaskManager.calculateExecutionSummary(task.execution) : null;
                return `${base}\n执行统计：成功 ${summary ? summary.success : 0}，失败 ${summary ? summary.failed : 0}`;
            }
            return `${base}${validation ? `\n预览统计：待复核 ${validation.counts.review}，不移动 ${validation.counts.skipped}，拟移动 ${validation.counts.success}` : ''}`;
        },
        stat(label, value) {
            const node = this.create('div', 'ai-stat');
            const strong = this.create('strong', '', text(value, '0'));
            node.append(strong, this.create('span', '', label));
            return node;
        },
        renderSummary(task, validation, lastExecution) {
            const e = this.elements;
            e.summary.replaceChildren();
            if (validation) {
                e.summary.append(
                    this.stat('成功数量（待执行）', validation.counts.success),
                    this.stat('失败数量', validation.counts.failed),
                    this.stat('跳过数量', validation.counts.skipped),
                    this.stat('待复核数量', validation.counts.review),
                    this.stat('新建收藏夹', validation.counts.newFolders)
                );
            } else if (lastExecution) {
                const summary = TaskManager.calculateExecutionSummary(lastExecution);
                e.summary.append(this.stat('成功数量', summary.success), this.stat('失败数量', summary.failed), this.stat('跳过数量', summary.skipped), this.stat('待复核数量', summary.review), this.stat('新建收藏夹', summary.newFolders));
            } else {
                e.summary.append(this.stat('成功数量', 0), this.stat('失败数量', 0), this.stat('跳过数量', 0), this.stat('待复核数量', 0), this.stat('新建收藏夹', 0));
            }
        },
        renderNewFolders(task, validation) {
            const box = this.elements.newFolders;
            box.replaceChildren();
            const groups = validation ? validation.newGroups : {};
            const names = Object.keys(groups);
            if (!names.length) { box.style.display = 'none'; return; }
            box.style.display = 'block';
            box.appendChild(this.create('div', '', '待确认的新收藏夹（取消勾选后，该组不能执行）'));
            names.forEach((name) => {
                const label = this.create('label');
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox'; checkbox.checked = Boolean(task.newFolderApprovals && task.newFolderApprovals[name] === true);
                checkbox.addEventListener('change', async () => {
                    task.newFolderApprovals[name] = checkbox.checked;
                    Object.keys(task.results || {}).forEach((key) => {
                        const result = task.results[key];
                        if (!result || result.proposedNewFolder !== name) return;
                        result.targetFolder = checkbox.checked ? name : APP.REVIEW_FOLDER;
                        result.needsReview = !checkbox.checked;
                    });
                    await TaskManager.save(task);
                    Controller.refreshValidation();
                });
                label.append(checkbox, this.create('span', '', ` 批准创建“${name}”（${groups[name].length} 条）`));
                box.appendChild(label);
            });
        },
        renderErrors(task, validation) {
            const box = this.elements.errors;
            box.replaceChildren();
            const issues = [];
            if (validation && validation.issues) issues.push(...validation.issues);
            (task && task.batches || []).filter((batch) => batch.status === 'failed').forEach((batch) => issues.push(`第 ${batch.index + 1} 批失败：${batch.error || '未知错误'}`));
            if (!issues.length) { box.style.display = 'none'; return; }
            box.style.display = 'block';
            box.appendChild(this.create('div', '', '当前存在阻止执行的问题：'));
            const list = this.create('ul');
            issues.slice(0, 40).forEach((issue) => list.appendChild(this.create('li', '', issue)));
            box.appendChild(list);
            if (task && (task.status === 'analysis_paused' || (task.batches || []).some((batch) => batch.status === 'failed'))) {
                const retryWrap = this.create('div');
                (task.batches || []).filter((batch) => batch.status === 'failed').forEach((batch) => {
                    const retry = this.button(`ai-retry-batch-${batch.index}`, `重试第 ${batch.index + 1} 批`, 'primary');
                    retry.addEventListener('click', () => Controller.retryBatch(batch.index));
                    retryWrap.appendChild(retry);
                });
                box.appendChild(retryWrap);
            }
        },
        targetOptions(task, validation) {
            const names = [];
            (task && task.folders || []).forEach((folder) => { if (!folder.isDefault && !names.includes(folder.title)) names.push(folder.title); });
            Object.keys(validation ? validation.newGroups : {}).forEach((name) => { if (!names.includes(name)) names.push(name); });
            if (!names.includes(APP.REVIEW_FOLDER)) names.push(APP.REVIEW_FOLDER);
            return names;
        },
        renderResults() {
            const task = Controller.state.task;
            const validation = Controller.state.validation;
            const e = this.elements;
            e.tbody.replaceChildren();
            e.batchTarget.replaceChildren();
            const options = this.targetOptions(task, validation);
            options.forEach((name) => e.batchTarget.appendChild(new Option(name, name)));
            e.batchTarget.appendChild(new Option('不移动', APP.SKIP_VALUE));
            if (!task || !task.results) return;
            const query = text(e.search.value).trim().toLocaleLowerCase();
            const byTarget = {};
            (task.videos || []).forEach((video) => {
                const item = task.results[video.key];
                if (!item) return;
                const target = item.skipMove ? APP.SKIP_VALUE : text(item.targetFolder, APP.REVIEW_FOLDER);
                const low = Number(item.confidence) < Number((Controller.state.config || {}).lowConfidenceThreshold || 0.65);
                const pending = target === APP.REVIEW_FOLDER || Boolean(item.needsReview) || low;
                if (query && !video.title.toLocaleLowerCase().includes(query)) return;
                if (e.low.checked && !low) return;
                if (e.review.checked && !pending) return;
                if (!byTarget[target]) byTarget[target] = [];
                byTarget[target].push({ video, item, low, pending });
            });
            Object.keys(byTarget).sort((a, b) => a.localeCompare(b, 'zh-CN')).forEach((target) => {
                const groupRow = this.create('tr', 'ai-group');
                const cell = this.create('td', '', `${target === APP.SKIP_VALUE ? '不移动' : target}（${byTarget[target].length} 条）`);
                cell.colSpan = 8; groupRow.appendChild(cell); e.tbody.appendChild(groupRow);
                byTarget[target].forEach(({ video, item, low, pending }) => e.tbody.appendChild(this.renderVideoRow(video, item, low, pending, options)));
            });
        },
        renderVideoRow(video, item, low, pending, options) {
            const row = this.create('tr');
            const selectCell = this.create('td');
            const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.dataset.aiRowSelect = '1'; checkbox.dataset.key = video.key;
            selectCell.appendChild(checkbox);
            const titleCell = this.create('td');
            titleCell.append(this.create('div', 'ai-title', video.title), this.create('div', 'ai-muted', video.upperName || 'UP 主未知'));
            const sourceCell = this.create('td', '', video.sourceFolderName || '当前收藏夹');
            const suggestedCell = this.create('td', '', item.suggestedFolder || item.targetFolder || APP.REVIEW_FOLDER);
            const targetCell = this.create('td');
            const select = document.createElement('select');
            options.forEach((name) => select.appendChild(new Option(name, name)));
            select.appendChild(new Option('不移动', APP.SKIP_VALUE));
            const current = item.skipMove ? APP.SKIP_VALUE : text(item.targetFolder, APP.REVIEW_FOLDER);
            if (![...select.options].some((option) => option.value === current)) select.appendChild(new Option(current, current));
            select.value = current;
            select.style.maxWidth = '130px';
            select.addEventListener('change', async () => {
                Controller.applyOverride(video.key, select.value, select.value === APP.SKIP_VALUE);
            });
            targetCell.appendChild(select);
            const confidenceCell = this.create('td', low ? 'ai-review' : 'ai-ok', `${Math.round(Number(item.confidence || 0) * 100)}%`);
            const reasonCell = this.create('td', 'ai-reason', item.reason || '—');
            const statusCell = this.create('td', pending ? 'ai-review' : 'ai-ok', pending ? '待复核' : item.skipMove ? '不移动' : '待执行');
            row.append(selectCell, titleCell, sourceCell, suggestedCell, targetCell, confidenceCell, reasonCell, statusCell);
            return row;
        },
        log(message, level) {
            appendLog(message, level);
        }
    };

    const SettingsUI = {
        async open() {
            const config = await ConfigManager.load();
            const backdrop = document.createElement('div'); backdrop.className = 'ai-modal-backdrop'; backdrop.id = 'ai-sort-settings';
            const modal = document.createElement('div'); modal.className = 'ai-modal';
            modal.appendChild(document.createElement('h3')).textContent = 'B站 AI 整理设置';
            const form = document.createElement('div');
            const fields = {};
            const add = (label, key, type, help) => {
                const row = document.createElement('label'); row.className = 'ai-form-row';
                const name = document.createElement('span'); name.textContent = label;
                const input = document.createElement(type === 'textarea' ? 'textarea' : 'input');
                if (type !== 'textarea') input.type = type;
                input.value = text(config[key]); input.dataset.setting = key;
                row.append(name, input); form.appendChild(row); fields[key] = input;
                if (help) { const helpNode = document.createElement('div'); helpNode.className = 'ai-form-help'; helpNode.textContent = help; row.appendChild(helpNode); }
            };
            add('API Base URL', 'apiBaseUrl', 'url', '可填完整 chat/completions 地址，也可填 API 根地址。');
            add('API Token', 'apiToken', 'password', '仅保存在油猴存储中，不会写入任务备份、日志或控制台。');
            add('模型名称', 'modelName', 'text');
            add('AI 批次大小', 'aiBatchSize', 'number', '默认 50，单批过大可能触发模型上下文限制。');
            add('最大重试次数', 'maxRetries', 'number', '最多 5 次，默认 3 次；不会无限重试。');
            add('请求超时（毫秒）', 'requestTimeoutMs', 'number');
            add('低置信度阈值', 'lowConfidenceThreshold', 'number', '0 到 1 之间，低于该值自动进入待复核。');
            add('新分类最少视频数', 'minNewFolderVideos', 'number');
            add('自定义分类要求', 'customRequirements', 'textarea', '只作为分类规则发送给 AI，不要填 Token、Cookie 或隐私信息。');
            const modeRow = document.createElement('label'); modeRow.className = 'ai-form-row';
            const modeLabel = document.createElement('span'); modeLabel.textContent = '分类模式';
            const mode = document.createElement('select');
            [['existingOnly', '仅使用已有收藏夹'], ['preferExisting', '优先已有，允许少量新建'], ['free', '允许自由分类']].forEach(([value, label]) => mode.appendChild(new Option(label, value)));
            mode.value = config.classificationMode; modeRow.append(mode); form.appendChild(modeRow); fields.classificationMode = mode;
            const allowRow = document.createElement('label'); allowRow.className = 'ai-form-row';
            const allow = document.createElement('input'); allow.type = 'checkbox'; allow.checked = config.allowNewFolders;
            const allowLabel = document.createElement('span'); allowLabel.textContent = '允许创建新收藏夹'; allowRow.append(allowLabel, allow); form.appendChild(allowRow); fields.allowNewFolders = allow;
            const intervalRow = document.createElement('label'); intervalRow.className = 'ai-form-row';
            const interval = document.createElement('input'); interval.type = 'number'; interval.value = config.biliRequestIntervalMs;
            intervalRow.append(document.createElement('span')); intervalRow.firstChild.textContent = 'B站请求间隔（毫秒）'; intervalRow.append(interval); form.appendChild(intervalRow); fields.biliRequestIntervalMs = interval;
            modal.appendChild(form);
            const note = document.createElement('div'); note.className = 'ai-form-help'; note.textContent = '增强分析模式暂不额外抓取逐视频详情，以避免对每个视频无限发请求；普通模式只使用收藏夹列表已返回的元数据。'; modal.appendChild(note);
            const actions = document.createElement('div'); actions.className = 'ai-modal-actions';
            const clear = PreviewUI.button('ai-clear-settings', '清除设置', 'ai-danger');
            const close = PreviewUI.button('ai-close-settings', '取消');
            const save = PreviewUI.button('ai-save-settings', '保存设置', 'primary');
            actions.append(clear, close, save); modal.appendChild(actions); backdrop.appendChild(modal); document.body.appendChild(backdrop);
            const closeModal = () => backdrop.remove();
            close.addEventListener('click', closeModal);
            backdrop.addEventListener('click', (event) => { if (event.target === backdrop) closeModal(); });
            clear.addEventListener('click', async () => {
                if (!window.confirm('确定要清除所有 AI 设置吗？')) return;
                if (!window.confirm('再次确认：这会删除 API 地址、Token 和分类配置。')) return;
                await ConfigManager.clear();
                closeModal();
                PreviewUI.log('设置已清除。', 'warn');
            });
            save.addEventListener('click', async () => {
                const next = Object.assign({}, config);
                Object.keys(fields).forEach((key) => { next[key] = fields[key].type === 'checkbox' ? fields[key].checked : fields[key].value; });
                const normalized = ConfigManager.normalize(next);
                const check = ConfigManager.validate(normalized);
                if (!check.valid) { window.alert(check.errors.join('\n')); return; }
                await ConfigManager.save(normalized);
                Controller.state.config = normalized;
                closeModal();
                PreviewUI.log('设置已保存。');
                Controller.refreshValidation();
            });
        }
    };

    const Controller = {
        state: {
            task: null,
            validation: null,
            config: null,
            lastExecution: null,
            folders: [],
            cancelToken: null,
            analysisRunning: false,
            executionRunning: false,
            resumePending: false,
            currentSourceId: '',
            currentSourceName: ''
        },

        async init() {
            PreviewUI.init();
            this.state.config = await ConfigManager.load();
            this.state.task = await TaskManager.load();
            this.state.lastExecution = await BackupManager.loadLastExecution();
            this.updateLocationContext();
            if (this.state.task && ['analyzing', 'analysis_paused', 'execution_interrupted', 'executing'].includes(this.state.task.status)) {
                this.state.resumePending = true;
                if (this.state.task.status === 'executing') this.state.task.status = 'execution_interrupted';
                await TaskManager.save(this.state.task);
            }
            this.refreshValidation();
            this.render();
        },

        updateLocationContext() {
            this.state.currentSourceId = getSourceMediaId() || '';
            const source = this.state.task && String(this.state.task.sourceFolder.id) === String(this.state.currentSourceId) ? this.state.task.sourceFolder : null;
            this.state.currentSourceName = source ? source.title : '';
            this.render();
        },

        render() {
            PreviewUI.render(this.state.task, this.state.validation, this.state.lastExecution, {
                sourceId: this.state.currentSourceId,
                sourceName: this.state.currentSourceName,
                analysisRunning: this.state.analysisRunning,
                executionRunning: this.state.executionRunning,
                resumePending: this.state.resumePending
            });
        },

        refreshValidation() {
            if (!this.state.task || !this.state.task.results || !this.state.config) {
                this.state.validation = null;
                this.render();
                return;
            }
            this.state.validation = validateClassificationResult(this.state.task, this.state.task.results, this.state.config, this.state.task.folders || this.state.folders);
            Object.keys(this.state.validation.normalized).forEach((key) => {
                if (this.state.task.results[key]) this.state.task.results[key] = this.state.validation.normalized[key];
            });
            this.render();
        },

        showError(error) {
            const message = safeErrorMessage(error, this.state.config && this.state.config.apiToken);
            PreviewUI.log(message, 'error');
            window.alert(message);
        },

        async startAnalysis() {
            if (this.state.analysisRunning || this.state.executionRunning) return;
            if (this.state.task && ['analyzing', 'analysis_paused'].includes(this.state.task.status)) {
                await this.resumeTask();
                return;
            }
            if (this.state.task && ['preview', 'analyzing', 'analysis_paused', 'executing', 'execution_interrupted'].includes(this.state.task.status)) {
                if (this.state.task.status === 'preview') {
                    if (!window.confirm('当前已有预览任务。开始新任务会覆盖当前预览，是否继续？')) return;
                } else if (this.state.task.status !== 'analysis_paused' && this.state.task.status !== 'analyzing') {
                    window.alert('当前任务尚未结束，请先取消、清除或处理当前任务。'); return;
                }
            }
            const config = await ConfigManager.load();
            this.state.config = config;
            const configCheck = ConfigManager.validate(config);
            if (!configCheck.valid) { window.alert(configCheck.errors.join('\n')); SettingsUI.open(); return; }
            const sourceMediaId = getSourceMediaId();
            if (!sourceMediaId) { window.alert('未能识别当前页面的收藏夹 ID，请打开具体收藏夹页面后重试。'); return; }
            const cancelToken = createCancelToken();
            this.state.cancelToken = cancelToken;
            this.state.analysisRunning = true;
            this.state.resumePending = false;
            this.state.validation = null;
            PreviewUI.open();
            PreviewUI.log('开始分析：默认仅预览，不会创建收藏夹或移动视频。');
            try {
                const biliData = BilibiliApi.getAuth();
                const folderResult = await BilibiliApi.getFolders(biliData, config, cancelToken);
                const sourceFolder = getSourceFolder(folderResult.folders, sourceMediaId);
                this.state.folders = folderResult.folders;
                PreviewUI.log(`已读取 ${folderResult.folders.length} 个收藏夹，来源为“${sourceFolder.title}”。`);
                const videoResult = await BilibiliApi.getAllVideos(sourceMediaId, sourceFolder.title, biliData, config, cancelToken, (page) => PreviewUI.log(`正在读取第 ${page} 页…`));
                if (!videoResult.videos.length) {
                    PreviewUI.log('当前收藏夹为空，没有可分析的视频。', 'warn');
                    return;
                }
                PreviewUI.log(`读取完成，共 ${videoResult.videos.length} 条；失效/信息缺失 ${videoResult.videos.filter((video) => video.isUnavailable).length} 条。`);
                this.state.task = TaskManager.create(sourceFolder, folderResult.folders, videoResult.videos, config);
                await TaskManager.save(this.state.task);
                await this.runBatches(this.state.task, TaskManager.pendingBatchIndexes(this.state.task), biliData, cancelToken);
            } catch (error) {
                if (error instanceof CancelledError) {
                    if (this.state.task) { this.state.task.status = 'cancelled'; await TaskManager.save(this.state.task); }
                    PreviewUI.log('任务已取消，未执行后续 AI 请求或移动操作。', 'warn');
                } else {
                    PreviewUI.log(`分析停止：${safeErrorMessage(error, config.apiToken)}`, 'error');
                    this.showError(error);
                }
            } finally {
                this.state.analysisRunning = false;
                this.state.cancelToken = null;
                this.refreshValidation();
                this.render();
            }
        },

        async runBatches(task, indexes, biliData, cancelToken) {
            const targetIndexes = Array.from(new Set(indexes || [])).filter((index) => task.batches[index] && task.batches[index].status !== 'completed');
            if (!targetIndexes.length) {
                task.status = 'preview'; await TaskManager.save(task); this.refreshValidation(); return;
            }
            for (const index of targetIndexes) {
                cancelToken.throwIfCancelled();
                const batch = task.batches[index];
                const batchVideos = TaskManager.batchVideos(task, index);
                batch.status = 'running';
                batch.attempts = Number(batch.attempts || 0) + 1;
                await TaskManager.save(task);
                PreviewUI.log(`正在调用 AI 分析第 ${index + 1}/${task.batches.length} 批（${batchVideos.length} 条）…`);
                try {
                    const result = await AIClient.analyzeBatch(batchVideos, {
                        config: this.state.config,
                        folders: task.folders,
                        sourceFolder: task.sourceFolder,
                        batchIndex: index
                    }, cancelToken);
                    TaskManager.applyBatchResults(task, index, result);
                    await TaskManager.save(task);
                    PreviewUI.log(`第 ${index + 1} 批完成，结果已保存，可在刷新后继续。`);
                } catch (error) {
                    if (error instanceof CancelledError) throw error;
                    TaskManager.markBatchFailed(task, index, error);
                    task.status = 'analysis_paused';
                    await TaskManager.save(task);
                    PreviewUI.log(`第 ${index + 1} 批失败，可单独重试：${safeErrorMessage(error, this.state.config.apiToken)}`, 'error');
                    this.refreshValidation();
                    return;
                }
            }
            task.status = task.batches.some((batch) => batch.status !== 'completed') ? 'analysis_paused' : 'preview';
            await TaskManager.save(task);
            this.refreshValidation();
            if (task.status === 'preview') PreviewUI.log('全部批次分析完成，已进入预览；点击“确认执行”前不会发生任何写操作。');
            else PreviewUI.log('本次批次已完成，但仍有未处理批次；可点击“继续分析”或重试失败批次。', 'warn');
        },

        async retryBatch(index) {
            if (this.state.analysisRunning || this.state.executionRunning || !this.state.task) return;
            const config = await ConfigManager.load(); this.state.config = config;
            const check = ConfigManager.validate(config); if (!check.valid) { window.alert(check.errors.join('\n')); return; }
            try {
                const biliData = BilibiliApi.getAuth();
                const token = createCancelToken(); this.state.cancelToken = token; this.state.analysisRunning = true; this.state.resumePending = false;
                this.state.task.status = 'analyzing'; await TaskManager.save(this.state.task);
                await this.runBatches(this.state.task, [index], biliData, token);
            } catch (error) {
                if (!(error instanceof CancelledError)) this.showError(error);
            } finally {
                this.state.cancelToken = null; this.state.analysisRunning = false; this.refreshValidation(); this.render();
            }
        },

        async resumeTask() {
            if (!this.state.task || this.state.analysisRunning || this.state.executionRunning) return;
            this.state.resumePending = false;
            if (this.state.task.status === 'preview') { this.refreshValidation(); return; }
            if (this.state.task.status === 'execution_interrupted') { window.alert('上次执行被页面刷新中断。为避免重复移动，请先查看导出记录；当前版本不自动重放中断执行。'); this.render(); return; }
            const config = await ConfigManager.load(); this.state.config = config;
            const check = ConfigManager.validate(config); if (!check.valid) { window.alert(check.errors.join('\n')); SettingsUI.open(); return; }
            try {
                const token = createCancelToken(); this.state.cancelToken = token; this.state.analysisRunning = true;
                const biliData = BilibiliApi.getAuth();
                this.state.task.status = 'analyzing'; await TaskManager.save(this.state.task);
                await this.runBatches(this.state.task, TaskManager.pendingBatchIndexes(this.state.task), biliData, token);
            } catch (error) {
                if (!(error instanceof CancelledError)) this.showError(error);
            } finally {
                this.state.cancelToken = null; this.state.analysisRunning = false; this.refreshValidation(); this.render();
            }
        },

        async applyOverride(key, target, skipMove) {
            if (!this.state.task) return;
            TaskManager.applyOverride(this.state.task, key, target, skipMove);
            await TaskManager.save(this.state.task);
            this.refreshValidation();
            PreviewUI.log('已保存人工修改，并重新运行本地校验。');
        },

        async applyBatchTarget(target, skipMove) {
            if (!this.state.task) return;
            const selected = Array.from(PreviewUI.elements.tbody.querySelectorAll('input[data-ai-row-select]:checked')).map((box) => box.dataset.key).filter(Boolean);
            if (!selected.length) { window.alert('请先勾选要批量修改的视频。'); return; }
            selected.forEach((key) => TaskManager.applyOverride(this.state.task, key, target, skipMove || target === APP.SKIP_VALUE));
            await TaskManager.save(this.state.task);
            PreviewUI.elements.selectAll.checked = false;
            this.refreshValidation();
            PreviewUI.log(`已批量修改 ${selected.length} 条视频，并重新运行本地校验。`);
        },

        async executeTask() {
            if (this.state.executionRunning || !this.state.task || this.state.task.status !== 'preview') return;
            const validation = validateClassificationResult(this.state.task, this.state.task.results, this.state.config, this.state.task.folders);
            this.state.validation = validation; this.render();
            if (!validation.canExecute) { window.alert('当前校验未通过，确认执行按钮已禁用。请先处理页面上列出的待复核或校验问题。'); return; }
            if (String(getSourceMediaId()) !== String(this.state.task.sourceFolder.id)) { window.alert('当前页面来源收藏夹已变化，为避免误移动，请回到原收藏夹任务页面后再执行。'); return; }
            if (!window.confirm(`确认执行吗？将尝试移动 ${validation.counts.success} 条视频，并可能创建 ${validation.counts.newFolders} 个已批准的新收藏夹。此操作不可由脚本删除收藏夹。`)) return;
            const token = createCancelToken(); this.state.cancelToken = token; this.state.executionRunning = true; this.state.resumePending = false;
            const task = this.state.task;
            try {
                const config = await ConfigManager.load(); this.state.config = config;
                const biliData = BilibiliApi.getAuth();
                // 执行前刷新收藏夹列表，避免目标收藏夹在预览后被删除或重命名。
                const freshFoldersResult = await BilibiliApi.getFolders(biliData, config, token);
                const freshFolders = freshFoldersResult.folders;
                task.execution = TaskManager.createExecutionRecord(task, validation);
                await BackupManager.saveLastExecution(task.execution);
                task.status = 'executing';
                await TaskManager.save(task);
                const freshByName = folderMap(freshFolders);
                const targetNames = Object.keys(validation.newGroups).concat(Object.keys(task.results || {}).map((key) => task.results[key] && task.results[key].targetFolder).filter((name) => name && name !== APP.REVIEW_FOLDER && name !== APP.SKIP_VALUE));
                const uniqueTargetNames = Array.from(new Set(targetNames));
                const targetIds = {};
                for (const targetName of uniqueTargetNames) {
                    token.throwIfCancelled();
                    if (targetName === APP.REVIEW_FOLDER || targetName === APP.SKIP_VALUE) continue;
                    try {
                        const existing = freshByName[normalizeFolderName(targetName)];
                        if (existing) {
                            if (String(existing.id) === String(task.sourceFolder.id)) throw new AppError('invalid_move_target', `目标收藏夹“${targetName}”是来源收藏夹，已停止执行。`);
                            targetIds[targetName] = existing.id;
                            continue;
                        }
                        if (!task.newFolderApprovals || task.newFolderApprovals[targetName] !== true) throw new AppError('new_folder_not_approved', `新收藏夹“${targetName}”未获预览批准。`);
                        const created = await BilibiliApi.createFolder(targetName, biliData, config, token);
                        if (!created.success) throw new AppError(created.code, created.message);
                        targetIds[targetName] = created.id;
                        task.execution.summary.newFolders += 1;
                        await TaskManager.save(task); await BackupManager.saveLastExecution(task.execution);
                        PreviewUI.log(`已创建经用户批准的收藏夹“${targetName}”。`);
                        await sleepWithCancel(config.biliRequestIntervalMs, token);
                    } catch (error) {
                        if (error instanceof CancelledError) throw error;
                        targetIds[targetName] = '';
                        task.execution.entries.filter((entry) => entry.status === 'pending' && entry.targetFolderName === targetName).forEach((entry) => {
                            entry.status = 'failed';
                            entry.errorMessage = `创建或确认目标收藏夹失败：${safeErrorMessage(error, config.apiToken)}`;
                        });
                        await TaskManager.save(task); await BackupManager.saveLastExecution(task.execution);
                        PreviewUI.log(`目标收藏夹“${targetName}”不可用，该组已记为失败并继续其它目标：${safeErrorMessage(error, config.apiToken)}`, 'error');
                    }
                }
                const entriesByTarget = {};
                task.execution.entries.forEach((entry) => {
                    if (entry.status !== 'pending') return;
                    entry.targetFolderId = targetIds[entry.targetFolderName] || '';
                    if (!entry.targetFolderId) {
                        entry.status = 'failed'; entry.errorMessage = '未找到目标收藏夹 ID。'; return;
                    }
                    if (!entriesByTarget[entry.targetFolderName]) entriesByTarget[entry.targetFolderName] = [];
                    entriesByTarget[entry.targetFolderName].push(entry);
                });
                for (const targetName of Object.keys(entriesByTarget)) {
                    const targetId = targetIds[targetName];
                    const entries = entriesByTarget[targetName];
                    for (let offset = 0; offset < entries.length; offset += APP.MOVE_BATCH_SIZE) {
                        token.throwIfCancelled();
                        const chunk = entries.slice(offset, offset + APP.MOVE_BATCH_SIZE);
                        const resources = chunk.map((entry) => `${entry.videoId}:${entry.videoType}`).join(',');
                        PreviewUI.log(`正在移动 ${chunk.length} 条视频到“${targetName}”…`);
                        const moved = await BilibiliApi.moveResources(task.sourceFolder.id, targetId, resources, biliData, config, token);
                        if (moved.success) {
                            chunk.forEach((entry) => { entry.status = 'success'; entry.executedAt = now(); entry.errorMessage = ''; });
                        } else {
                            chunk.forEach((entry) => { entry.status = 'failed'; entry.executedAt = now(); entry.errorMessage = moved.message; });
                            PreviewUI.log(`目标“${targetName}”的 ${chunk.length} 条移动失败：${moved.message}`, 'error');
                        }
                        await TaskManager.save(task); await BackupManager.saveLastExecution(task.execution);
                        await sleepWithCancel(config.biliRequestIntervalMs, token);
                    }
                }
                task.execution.summary = TaskManager.calculateExecutionSummary(task.execution);
                task.status = task.execution.summary.failed > 0 ? 'completed_with_errors' : 'completed';
                task.summary = task.execution.summary;
                await TaskManager.save(task); await BackupManager.saveLastExecution(task.execution);
                const s = task.execution.summary;
                PreviewUI.log(`执行结束：成功 ${s.success}，失败 ${s.failed}，跳过 ${s.skipped}，待复核 ${s.review}，新建收藏夹 ${s.newFolders}。`, s.failed ? 'error' : '');
                if (s.failed) window.alert(`整理结束，但有 ${s.failed} 条视频移动失败；成功 ${s.success} 条，请查看日志并导出备份。`);
                else window.alert(`整理完成：成功移动 ${s.success} 条视频，新建 ${s.newFolders} 个收藏夹。`);
            } catch (error) {
                if (error instanceof CancelledError) {
                    task.status = 'cancelled';
                    if (task.execution) { task.execution.summary = TaskManager.calculateExecutionSummary(task.execution); await BackupManager.saveLastExecution(task.execution); }
                    await TaskManager.save(task);
                    PreviewUI.log('执行已取消，未继续发送请求；已成功移动的记录已保留，可用于撤销。', 'warn');
                } else {
                    task.status = task.execution ? 'completed_with_errors' : 'preview';
                    if (task.execution) { task.execution.summary = TaskManager.calculateExecutionSummary(task.execution); await BackupManager.saveLastExecution(task.execution); }
                    await TaskManager.save(task);
                    PreviewUI.log(`执行停止：${safeErrorMessage(error, this.state.config.apiToken)}`, 'error');
                    this.showError(error);
                }
            } finally {
                this.state.cancelToken = null; this.state.executionRunning = false; this.state.lastExecution = await BackupManager.loadLastExecution(); this.refreshValidation(); this.render();
            }
        },

        async cancelTask() {
            if (!this.state.task) return;
            if (!window.confirm('确认取消当前任务吗？未开始的 AI 请求和移动操作会停止，已保存的数据不会自动删除。')) return;
            if (this.state.cancelToken) this.state.cancelToken.cancel('用户点击了“取消任务”');
            this.state.task.status = 'cancelled';
            await TaskManager.save(this.state.task);
            this.state.resumePending = false;
            PreviewUI.log('已取消任务；不会继续发起 AI 请求或移动操作。', 'warn');
            this.render();
        },

        async discardTask() {
            if (!this.state.task) return;
            if (!window.confirm('确定放弃上次任务吗？这只会清除未完成的分析任务，不会撤销已经执行的移动。')) return;
            if (this.state.cancelToken) this.state.cancelToken.cancel('用户放弃任务');
            await TaskManager.clear(); this.state.task = null; this.state.validation = null; this.state.resumePending = false;
            PreviewUI.log('上次未完成任务已放弃。', 'warn'); this.render();
        },

        async clearTask() {
            if (!this.state.task) { window.alert('当前没有任务数据。'); return; }
            if (!window.confirm('确定清除当前任务数据吗？已导出的文件不会受影响，最近一次执行记录仍保留用于撤销。')) return;
            if (this.state.cancelToken) this.state.cancelToken.cancel('用户清除任务数据');
            await TaskManager.clear(); this.state.task = null; this.state.validation = null; this.state.resumePending = false;
            PreviewUI.log('当前任务数据已清除；最近一次执行记录仍保留。', 'warn'); this.render();
        },

        async exportBackup() {
            try {
                const last = this.state.lastExecution || await BackupManager.loadLastExecution();
                if (!this.state.task && !last) { window.alert('没有可导出的任务或执行记录。'); return; }
                await BackupManager.exportJSON(this.state.task, last);
                PreviewUI.log('备份已导出；文件不包含 Token、Cookie 或 CSRF。');
            } catch (error) { this.showError(error); }
        },

        async undoLast() {
            if (this.state.executionRunning || this.state.analysisRunning) return;
            const execution = this.state.lastExecution || await BackupManager.loadLastExecution();
            if (!execution || !Array.isArray(execution.entries)) { window.alert('没有可撤销的执行记录。'); return; }
            const movable = execution.entries.filter((entry) => entry.status === 'success' && entry.undoStatus !== 'success' && entry.targetFolderId);
            if (!movable.length) { window.alert('没有可撤销的成功移动记录。'); return; }
            if (!window.confirm(`确认撤销上次整理吗？将尝试把 ${movable.length} 条已成功移动的视频移回“${execution.sourceFolderName}”。脚本不会删除收藏夹。`)) return;
            const config = await ConfigManager.load();
            const token = createCancelToken(); this.state.cancelToken = token; this.state.executionRunning = true;
            try {
                const biliData = BilibiliApi.getAuth();
                const groups = {};
                movable.forEach((entry) => { const key = `${entry.targetFolderId}`; if (!groups[key]) groups[key] = []; groups[key].push(entry); });
                for (const targetId of Object.keys(groups)) {
                    for (let offset = 0; offset < groups[targetId].length; offset += APP.MOVE_BATCH_SIZE) {
                        token.throwIfCancelled();
                        const chunk = groups[targetId].slice(offset, offset + APP.MOVE_BATCH_SIZE);
                        const resources = chunk.map((entry) => `${entry.videoId}:${entry.videoType}`).join(',');
                        const moved = await BilibiliApi.moveResources(targetId, execution.sourceFolderId, resources, biliData, config, token);
                        chunk.forEach((entry) => {
                            entry.undoStatus = moved.success ? 'success' : 'failed';
                            if (!moved.success) entry.errorMessage = `撤销失败：${moved.message}`;
                        });
                        await BackupManager.saveLastExecution(execution);
                        await sleepWithCancel(config.biliRequestIntervalMs, token);
                    }
                }
                this.state.lastExecution = execution;
                const summary = TaskManager.calculateExecutionSummary(execution);
                PreviewUI.log(`撤销结束：成功撤销 ${summary.undone} 条，失败 ${summary.undoFailed} 条。`, summary.undoFailed ? 'error' : '');
                window.alert(summary.undoFailed ? `撤销完成但有 ${summary.undoFailed} 条失败。` : `已撤销 ${summary.undone} 条视频。`);
            } catch (error) {
                if (error instanceof CancelledError) PreviewUI.log('撤销任务已取消，已处理记录已保存。', 'warn');
                else this.showError(error);
            } finally {
                this.state.cancelToken = null; this.state.executionRunning = false; this.render();
            }
        }
    };

    function watchBiliNavigation() {
        let lastUrl = location.href;
        const check = () => {
            if (location.href === lastUrl) return;
            lastUrl = location.href;
            Controller.updateLocationContext();
            PreviewUI.log('检测到 B 站页面导航，已重新检查当前收藏夹 ID。');
        };
        ['pushState', 'replaceState'].forEach((method) => {
            const original = history[method];
            history[method] = function () {
                const result = original.apply(this, arguments);
                setTimeout(check, 0);
                return result;
            };
        });
        window.addEventListener('popstate', check);
        setInterval(check, 1000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { Controller.init(); watchBiliNavigation(); });
    } else {
        Controller.init();
        watchBiliNavigation();
    }
})();
