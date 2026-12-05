// @ts-nocheck
/* ==================================================
   ST-Charta — 用户设定整理
   --------------------------------------------------
   1) 左侧人设列表换成自建列表：★ 置顶 + 单层文件夹 + 未分组
   2) 窄屏切成「列表」「编辑」两个独立全屏视图
   3) 编辑区完全复用原生右列，不改写酒馆数据流
   4) 文件夹与星标存服务端 extension_settings

   依赖的原生锚点（1.19.0）：
     #persona-management-block
     .persona_management_left_column / .persona_management_right_column
     #user_avatar_block            隐藏，仅作「选中人设」的委托入口
     #persona_pagination_container 隐藏（分页与文件夹分组冲突）
   ================================================== */

(function () {
    'use strict';

    const EXT_ID = 'ST-Charta';
    const LOG = '[ST-Charta]';
    const VERSION = '1.4.9';
    const TITLE_LIST = '用户设定管理';
    const TITLE_EDIT = '用户设定编辑';
    const NARROW_QUERY = '(max-width: 1000px)';

    /* ==================================================
       1. 基础工具
       ================================================== */

    function getCtx() {
        try {
            return globalThis.SillyTavern?.getContext?.() ?? null;
        } catch (error) {
            return null;
        }
    }

    const byId = (id) => document.getElementById(id);
    const panel = () => byId('PersonaManagement');
    const narrowMedia = window.matchMedia(NARROW_QUERY);
    const coarseMedia = window.matchMedia('(hover: none) and (pointer: coarse)');

    function isNarrow() {
        const width = window.innerWidth || document.documentElement.clientWidth || 0;
        if (narrowMedia.matches) return true;

        // 某些手机的布局视口会被算到 1000px 以上（缩放 / 桌面模式 / 折叠屏），
        // 对触摸设备一路放宽到 1400px，否则两屏模式永远不触发。
        const touchy = coarseMedia.matches || (navigator.maxTouchPoints || 0) > 0;
        return touchy && width <= 1400;
    }

    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function iconBtn(cls, icon, title) {
        const b = el('button', cls);
        b.type = 'button';
        if (title) b.title = title;
        b.appendChild(el('i', 'fa-solid ' + icon));
        return b;
    }

    function quote(value) {
        return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    }

    function stripExt(name) {
        return String(name).replace(/\.[^.]+$/, '');
    }

    function debounce(fn, wait) {
        let timer = 0;
        return function (...args) {
            clearTimeout(timer);
            timer = setTimeout(() => fn.apply(this, args), wait);
        };
    }

    function toast(message, title, kind) {
        const box = globalThis.toastr;
        if (!box) return;
        const fn = box[kind] || box.info;
        if (typeof fn === 'function') fn.call(box, message, title);
    }

    /* ==================================================
       2. 状态（服务端 extension_settings）
       ================================================== */

    function defaults() {
        return {
            version: 1,
            folders: [],
            assign: {},
            stars: {},
            collapsed: {},
            grid: false,
            sort: 'asc',
            current: '',
            // 三个功能开关互相独立；后续功能只读取自己的键，不要互相覆盖。
            userOrganizerEnabled: true,
            charOrganizerEnabled: false,
            keyboardHelperEnabled: true,
        };
    }

    let settings = defaults();

    function readFlag(raw, key, fallback) {
        return typeof raw[key] === 'boolean' ? raw[key] : fallback;
    }

    function loadSettings() {
        const ctx = getCtx();
        const store = ctx?.extensionSettings;
        const base = defaults();
        const raw = store && typeof store === 'object' ? store[EXT_ID] : null;

        if (!raw || typeof raw !== 'object') {
            settings = base;
            if (store) store[EXT_ID] = settings;
            return;
        }

        if (Array.isArray(raw.folders)) {
            base.folders = raw.folders
                .filter((f) => f && typeof f.id === 'string' && f.id && typeof f.name === 'string')
                .map((f, i) => ({
                    id: f.id,
                    name: String(f.name).slice(0, 80),
                    order: Number.isFinite(f.order) ? Number(f.order) : i,
                }));
        }

        if (raw.assign && typeof raw.assign === 'object') {
            for (const [key, value] of Object.entries(raw.assign)) {
                if (typeof value === 'string' && value) base.assign[key] = value;
            }
        }

        if (raw.stars && typeof raw.stars === 'object') {
            for (const [key, value] of Object.entries(raw.stars)) {
                const seq = Number(value);
                base.stars[key] = Number.isFinite(seq) ? seq : Date.now();
            }
        }

        if (raw.collapsed && typeof raw.collapsed === 'object') {
            for (const [key, value] of Object.entries(raw.collapsed)) {
                if (value === true) base.collapsed[key] = true;
            }
        }

        base.grid = raw.grid === true;
        base.sort = raw.sort === 'desc' ? 'desc' : 'asc';
        base.current = typeof raw.current === 'string' ? raw.current : '';

        // 旧存档没有这三个键时回落到默认值：用户 / 键盘开，角色关。
        base.userOrganizerEnabled = readFlag(raw, 'userOrganizerEnabled', true);
        base.charOrganizerEnabled = readFlag(raw, 'charOrganizerEnabled', false);
        base.keyboardHelperEnabled = readFlag(raw, 'keyboardHelperEnabled', true);

        settings = base;
        if (store) store[EXT_ID] = settings;
    }

    function save() {
        const ctx = getCtx();
        if (!ctx) return;
        try {
            if (ctx.extensionSettings && typeof ctx.extensionSettings === 'object') {
                ctx.extensionSettings[EXT_ID] = settings;
            }
            ctx.saveSettingsDebounced?.();
        } catch (error) {
            console.warn(LOG, '保存设置失败', error);
        }
    }

    /* ==================================================
       3. 数据缓存
       ================================================== */

    const cache = {
        avatars: [],
        names: {},
        descs: {},
        titles: {},
        hay: {},
        query: '',
    };

    let bound = false;
    let userTitleOriginal = '';
    // reload（重新拉头像列表）和 repaint（只重读本地元数据）分开排队：
    // 否则后到的 repaint 会把还没执行的 reload 取消掉。
    let reloadQueued = 0;
    let repaintQueued = 0;
    // 移动端打开系统相册时，不要在相册还开着的时候重绘页面，否则部分浏览器会取消选择。
    let refreshPausedUntil = 0;
    let pendingTarget = '';
    let activeCtx = null;

    function pauseRefreshForPicker(ms = 4000) {
        refreshPausedUntil = Math.max(refreshPausedUntil, Date.now() + ms);
    }

    function refreshPaused() {
        return Date.now() < refreshPausedUntil;
    }

    function readMeta(ids) {
        const ctx = getCtx();
        const pu = ctx?.powerUserSettings || {};
        const personas = pu.personas || {};
        const descriptions = pu.persona_descriptions || {};

        for (const id of ids) {
            cache.names[id] = String(personas[id] || '').trim() || stripExt(id);
            const descriptor = descriptions[id] || {};
            cache.descs[id] = String(descriptor.description || '').trim();
            cache.titles[id] = String(descriptor.title || '').trim();
            // 搜索用的小写索引，避免每次敲键都重新拼接长描述
            cache.hay[id] = (cache.names[id] + '\n' + cache.titles[id] + '\n' + cache.descs[id]).toLowerCase();
        }
    }

    async function fetchAvatars() {
        const ctx = getCtx();
        if (!ctx?.getRequestHeaders) return null;
        try {
            const response = await fetch('/api/avatars/get', {
                method: 'POST',
                headers: ctx.getRequestHeaders({ omitContentType: true }),
            });
            if (!response.ok) return null;
            const list = await response.json();
            if (!Array.isArray(list)) return null;
            return list.filter((item) => typeof item === 'string' && item);
        } catch (error) {
            console.warn(LOG, '拉取人设列表失败', error);
            return null;
        }
    }

    /* ---------------- 连接修复 ----------------
       酒馆的「角色」连接存的是头像文件名（avatar id）。角色改名后文件名会变，
       但原生 1.19.0 不会把 persona_descriptions[*].connections 里的旧 id 迁移过去，
       于是旧连接会一直留在数据里，列表上就会显示成旧角色名。

       这里做三件事：
       1) 收到 CHARACTER_RENAMED 时把旧 id 换成新 id；
       2) 顺手去重（旧、新 id 同时存在时只保留一个）；
       3) 人设列表加载完成后，清掉指向已不存在角色 / 群组的失效连接。
    */

    function personaDescriptionMap() {
        const ctx = getCtx();
        const map = ctx?.powerUserSettings?.persona_descriptions;
        return map && typeof map === 'object' ? map : null;
    }

    function connectionKey(connection) {
        return String(connection?.type) + '\u0000' + String(connection?.id);
    }

    function migrateCharacterConnections(oldAvatar, newAvatar) {
        if (!oldAvatar || !newAvatar || oldAvatar === newAvatar) return false;

        const ctx = getCtx();
        const map = personaDescriptionMap();
        if (!ctx || !map) return false;

        let dirty = false;

        for (const descriptor of Object.values(map)) {
            if (!descriptor || !Array.isArray(descriptor.connections)) continue;

            const next = [];
            const seen = new Set();
            let changed = false;

            for (const original of descriptor.connections) {
                let connection = original;
                if (!connection || typeof connection !== 'object') {
                    changed = true;
                    continue;
                }

                if (connection.type === 'character' && connection.id === oldAvatar) {
                    connection = { ...connection, id: newAvatar };
                    changed = true;
                }

                const key = connectionKey(connection);
                if (seen.has(key)) {
                    changed = true;
                    continue;
                }
                seen.add(key);
                next.push(connection);
            }

            if (changed) {
                descriptor.connections = next;
                dirty = true;
            }
        }

        if (dirty) ctx.saveSettingsDebounced?.();
        return dirty;
    }

    // 角色改名会先触发事件、再刷新 characters 列表。刷新完成前不能清理「未知」连接，
    // 否则刚迁移过去的新 id 会被当成失效项删掉。
    let connectionSweepBlockedUntil = 0;

    function sweepConnections() {
        if (Date.now() < connectionSweepBlockedUntil) return false;

        const ctx = getCtx();
        const map = personaDescriptionMap();
        if (!ctx || !map) return false;

        const characters = Array.isArray(ctx.characters) ? ctx.characters : [];
        // characters 还没加载完（或确实一个角色都没有）时不清理，避免误删有效连接。
        if (!characters.length) return false;

        const characterIds = new Set(characters.map((c) => c?.avatar).filter(Boolean));
        const groups = Array.isArray(ctx.groups) ? ctx.groups : [];
        const groupIds = new Set(groups.map((g) => String(g?.id)).filter(Boolean));
        const groupsKnown = groups.length > 0;

        let dirty = false;

        for (const descriptor of Object.values(map)) {
            if (!descriptor || !Array.isArray(descriptor.connections)) continue;

            const next = [];
            const seen = new Set();
            let changed = false;

            for (const connection of descriptor.connections) {
                if (!connection || typeof connection !== 'object' || !connection.type || !connection.id) {
                    changed = true;
                    continue;
                }

                const key = connectionKey(connection);
                if (seen.has(key)) {
                    changed = true;
                    continue;
                }
                seen.add(key);

                if (connection.type === 'character' && !characterIds.has(connection.id)) {
                    changed = true;
                    continue;
                }
                if (connection.type === 'group' && groupsKnown && !groupIds.has(String(connection.id))) {
                    changed = true;
                    continue;
                }

                next.push(connection);
            }

            if (changed) {
                descriptor.connections = next;
                dirty = true;
            }
        }

        if (dirty) ctx.saveSettingsDebounced?.();
        return dirty;
    }

    function reconcile() {
        let dirty = false;
        const alive = new Set(cache.avatars);

        for (const key of Object.keys(settings.assign)) {
            if (!alive.has(key)) { delete settings.assign[key]; dirty = true; }
        }
        for (const key of Object.keys(settings.stars)) {
            if (!alive.has(key)) { delete settings.stars[key]; dirty = true; }
        }
        if (settings.current && !alive.has(settings.current)) {
            settings.current = '';
            dirty = true;
        }
        sweepConnections();
        if (dirty) save();
    }

    async function reload(delay = 60) {
        if (settings.userOrganizerEnabled !== true) {
            clearTimeout(reloadQueued);
            return;
        }
        clearTimeout(reloadQueued);
        reloadQueued = setTimeout(async () => {
            if (refreshPaused()) return;
            const list = await fetchAvatars();
            if (list) {
                cache.avatars = list;
                readMeta(list);
                reconcile();
            }
            renderLimit = PAGE_SIZE;
            detectCurrent();
            render();
        }, delay);
    }

    function repaint(delay = 120) {
        if (settings.userOrganizerEnabled !== true) {
            clearTimeout(repaintQueued);
            return;
        }
        clearTimeout(repaintQueued);
        repaintQueued = setTimeout(() => {
            if (refreshPaused()) return;
            if (cache.avatars.length) readMeta(cache.avatars);
            sweepConnections();
            // 不重置 renderLimit：只是元数据 / 连接变化，保留用户已经滚动加载出来的行数，
            // 避免在编辑描述时列表反复跳回前 60 条。
            detectCurrent();
            render();
        }, delay);
    }

    function detectCurrent() {
        if (settings.current && cache.avatars.includes(settings.current)) return;

        const selected = document.querySelector('#user_avatar_block .avatar-container.selected');
        const selectedId = selected?.getAttribute('data-avatar-id');
        if (selectedId && (!cache.avatars.length || cache.avatars.includes(selectedId))) {
            settings.current = selectedId;
            return;
        }

        const shown = byId('your_name')?.textContent?.trim();
        if (!shown || !cache.avatars.length) return;
        const hit = cache.avatars.find((id) => cache.names[id] === shown);
        if (hit) settings.current = hit;
    }

    /* ==================================================
       4. 选中人设 / 行内操作
       ================================================== */

    function selectPersona(avatarId) {
        pendingTarget = avatarId;

        const block = byId('user_avatar_block');
        if (block) {
            const proxy = el('div', 'avatar-container charta-proxy');
            proxy.dataset.avatarId = avatarId;
            block.appendChild(proxy);
            try {
                proxy.click();
            } catch (error) {
                console.warn(LOG, '代理点击失败', error);
            }
            proxy.remove();
        } else {
            runCommand('/persona-set mode=lookup ' + quote(avatarId));
        }

        setTimeout(() => {
            if (pendingTarget === avatarId && settings.current !== avatarId) {
                runCommand('/persona-set mode=lookup ' + quote(avatarId));
            }
            if (pendingTarget === avatarId) pendingTarget = '';
        }, 400);
    }

    async function runCommand(command) {
        const ctx = getCtx();
        if (!ctx?.executeSlashCommandsWithOptions) return;
        try {
            await ctx.executeSlashCommandsWithOptions(command);
        } catch (error) {
            console.warn(LOG, '命令执行失败', command, error);
        }
    }

    function setCurrent(avatarId) {
        if (!avatarId || settings.current === avatarId) {
            pendingTarget = '';
            return;
        }
        settings.current = avatarId;
        pendingTarget = '';
        save();
        repaint(0);
    }

    function toggleStar(avatarId) {
        if (settings.stars[avatarId] !== undefined) {
            delete settings.stars[avatarId];
        } else {
            const values = Object.values(settings.stars);
            settings.stars[avatarId] = values.length ? Math.max(...values) + 1 : 1;
        }
        save();
        render();
    }

    function assignFolder(avatarId, folderId) {
        if (folderId) settings.assign[avatarId] = folderId;
        else delete settings.assign[avatarId];
        save();
        render();
    }

    async function createFolder() {
        const ctx = getCtx();
        if (!ctx?.callGenericPopup) return '';

        const name = await ctx.callGenericPopup('新建文件夹', ctx.POPUP_TYPE.INPUT, '');
        if (!name || typeof name !== 'string') return '';

        const folder = {
            id: 'f_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
            name: String(name).trim().slice(0, 80) || '新文件夹',
            order: settings.folders.length,
        };
        settings.folders.push(folder);
        save();
        render();
        return folder.id;
    }

    async function renameFolder(folderId) {
        const ctx = getCtx();
        const folder = settings.folders.find((f) => f.id === folderId);
        if (!folder || !ctx?.callGenericPopup) return;

        const name = await ctx.callGenericPopup('重命名文件夹', ctx.POPUP_TYPE.INPUT, folder.name);
        if (!name || typeof name !== 'string') return;

        folder.name = String(name).trim().slice(0, 80) || folder.name;
        save();
        render();
    }

    async function deleteFolder(folderId) {
        const ctx = getCtx();
        const folder = settings.folders.find((f) => f.id === folderId);
        if (!folder) return;

        if (ctx?.callGenericPopup) {
            const box = el('div', 'charta-confirm');
            box.appendChild(el('div', '', '删除文件夹「' + folder.name + '」？'));
            box.appendChild(el('div', '', '里面的人设会移到「未分组」，不会被删除。'));
            const result = await ctx.callGenericPopup(box, ctx.POPUP_TYPE.CONFIRM);
            if (result !== ctx.POPUP_RESULT.AFFIRMATIVE) return;
        }

        for (const [avatarId, target] of Object.entries(settings.assign)) {
            if (target === folderId) delete settings.assign[avatarId];
        }
        delete settings.collapsed[folderId];
        settings.folders = settings.folders.filter((f) => f.id !== folderId);
        settings.folders.forEach((f, i) => { f.order = i; });
        save();
        render();
    }

    async function renamePersona(avatarId) {
        const ctx = getCtx();
        if (!ctx?.callGenericPopup) return;

        const currentName = cache.names[avatarId] || stripExt(avatarId);
        const name = await ctx.callGenericPopup('重命名人设', ctx.POPUP_TYPE.INPUT, currentName);
        if (!name || typeof name !== 'string') return;

        const next = String(name).trim();
        if (!next || next === currentName) return;

        await runCommand('/persona-update persona=' + quote(avatarId) + ' name=' + quote(next));
        repaint(260);
    }

    async function duplicatePersona(avatarId) {
        await runCommand('/persona-duplicate persona=' + quote(avatarId));
        reload(400);
    }

    /**
     * 单独导出：沿用原生备份的文件结构，可直接用原生「恢复」导入。
     */
    function exportPersona(avatarId) {
        const ctx = getCtx();
        const pu = ctx?.powerUserSettings || {};
        const name = String(pu.personas?.[avatarId] || stripExt(avatarId));
        const descriptor = pu.persona_descriptions?.[avatarId] || {};

        const payload = {
            personas: { [avatarId]: name },
            persona_descriptions: { [avatarId]: JSON.parse(JSON.stringify(descriptor)) },
        };
        if (pu.default_persona === avatarId) payload.default_persona = avatarId;

        const stamp = new Date().toISOString().split('T')[0].replace(/-/g, '');
        const safeName = name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) || 'persona';
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'persona_' + safeName + '_' + stamp + '.json';

        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        toast('已导出「' + name + '」，可用原生「恢复」导入。', '单独导出', 'success');
    }

    async function deletePersona(avatarId) {
        await runCommand('/persona-delete persona=' + quote(avatarId));
        reload(300);
    }

    async function editPersona(avatarId) {
        setView('edit');
        if (settings.current !== avatarId) selectPersona(avatarId);
        window.setTimeout(() => {
            const right = document.querySelector('#persona-management-block .persona_management_right_column');
            if (right) right.scrollTop = 0;
        }, 0);
    }

    /* ==================================================
       5. 渲染
       ================================================== */

    function sortedFolders() {
        return settings.folders
            .slice()
            .sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
    }

    function connectionLabel(avatarId) {
        const ctx = activeCtx || getCtx();
        const pu = ctx?.powerUserSettings || {};
        const characters = ctx?.characters || [];
        const groups = ctx?.groups || [];
        const parts = [];

        if (pu.default_persona === avatarId) parts.push('默认');

        const connections = pu.persona_descriptions?.[avatarId]?.connections || [];
        for (const connection of connections) {
            if (connection?.type === 'character') {
                const character = characters.find((c) => c?.avatar === connection.id);
                if (character) {
                    parts.push('角色 · ' + character.name);
                } else if (Date.now() < connectionSweepBlockedUntil) {
                    // 角色刚改名：原生 characters 列表还没换过来，先用新文件名占位。
                    parts.push('角色 · ' + stripExt(connection.id));
                }
                // 其余情况是失效连接：不再把旧角色名显示出来，稍后 sweepConnections 会删掉。
            } else if (connection?.type === 'group') {
                const group = groups.find((g) => String(g?.id) === String(connection.id));
                if (group) {
                    parts.push('群组 · ' + group.name);
                } else if (!groups.length) {
                    parts.push('群组 · ' + connection.id);
                }
            }
        }

        if (ctx?.chatMetadata?.persona === avatarId) parts.push('聊天');

        return parts.join(' ／ ');
    }

    /**
     * 快捷绑定：把这个人设绑到当前打开的角色（等同原生「角色」锁）。
     */
    function linkPersonaToCurrentCharacter(avatarId) {
        const ctx = getCtx();
        const character = ctx?.characters?.[ctx?.characterId];
        const personaName = cache.names[avatarId] || stripExt(avatarId);

        if (!character?.avatar) {
            toast('当前没有打开的角色，先开一个角色再绑定', '人设连接', 'warning');
            return;
        }

        const pu = ctx.powerUserSettings || {};
        const descriptor = pu.persona_descriptions?.[avatarId];
        if (!descriptor) {
            toast('这个人设还没有描述数据，先到编辑页保存一次', '人设连接', 'warning');
            return;
        }

        // 先把指向已删除角色 / 群组的旧连接清掉，避免「旧名 + 新名」同时出现。
        sweepConnections();

        descriptor.connections = Array.isArray(descriptor.connections) ? descriptor.connections : [];
        const already = descriptor.connections.some((c) => c?.type === 'character' && c?.id === character.avatar);
        if (already) {
            toast('「' + personaName + '」已经绑定到「' + character.name + '」', '人设连接', 'info');
            return;
        }

        // 与原生一致：不允许一人多绑时，先把同一角色从别的人设上摘掉
        if (!pu.persona_allow_multi_connections) {
            for (const [otherId, other] of Object.entries(pu.persona_descriptions || {})) {
                if (otherId === avatarId || !Array.isArray(other?.connections)) continue;
                other.connections = other.connections
                    .filter((c) => !(c?.type === 'character' && c?.id === character.avatar));
            }
        }

        descriptor.connections.push({ type: 'character', id: character.avatar });

        ctx.saveSettingsDebounced?.();
        repaint(0);
        toast('已把「' + personaName + '」绑定到「' + character.name + '」', '人设连接', 'success');
    }

    function matchesQuery(avatarId) {
        const query = cache.query.trim().toLowerCase();
        if (!query) return true;
        return (cache.hay[avatarId] || '').includes(query);
    }

    function buildUnits() {
        const folders = sortedFolders();
        const buckets = new Map();
        const folderNames = new Map();
        folders.forEach((f) => {
            buckets.set(f.id, []);
            folderNames.set(f.id, String(f.name || '').toLowerCase());
        });

        const query = cache.query.trim().toLowerCase();
        const searching = query.length > 0;
        const starred = [];
        const loose = [];

        for (const avatarId of cache.avatars) {
            const assigned = settings.assign[avatarId];
            const inFolder = !!assigned && buckets.has(assigned);

            // 搜索命中：人设本身 或 它所在的文件夹名
            const folderName = inFolder ? folderNames.get(assigned) : '';
            if (query && !matchesQuery(avatarId) && !(folderName && folderName.includes(query))) {
                continue;
            }

            if (settings.stars[avatarId] !== undefined) {
                starred.push(avatarId);
                continue;
            }
            if (inFolder) buckets.get(assigned).push(avatarId);
            else loose.push(avatarId);
        }

        const direction = settings.sort === 'desc' ? -1 : 1;
        const cmp = (a, b) => direction * String(cache.names[a] || a)
            .localeCompare(String(cache.names[b] || b), 'zh-Hans-CN');

        starred.sort((a, b) => (settings.stars[a] - settings.stars[b]) || cmp(a, b));
        loose.sort(cmp);
        buckets.forEach((arr) => arr.sort(cmp));

        const units = [];
        let renderable = 0;

        const addGroup = (key, rows, showEmpty) => {
            if (!rows.length && !showEmpty) return;
            const collapsedHere = !searching && settings.collapsed[key] === true;
            units.push({ type: 'header', key, count: rows.length, only: collapsedHere || rows.length === 0 });
            if (collapsedHere) return;
            rows.forEach((avatarId) => {
                units.push({ type: 'row', id: avatarId, key });
                renderable += 1;
            });
        };

        // 顺序：★ 置顶 → 未分组 → 自定义文件夹
        addGroup('star', starred, false);
        addGroup('none', loose, false);
        for (const folder of folders) addGroup(folder.id, buckets.get(folder.id) || [], !searching);

        const total = starred.length + loose.length
            + folders.reduce((sum, f) => sum + (buckets.get(f.id)?.length || 0), 0);

        return { units, total, renderable };
    }

    function makeHeader(key, count) {
        const isStar = key === 'star';
        const isLoose = key === 'none';
        const folder = isStar || isLoose ? null : settings.folders.find((f) => f.id === key);

        const header = el('div', 'charta-folder' + (isStar ? ' is-star' : '') + (isLoose ? ' is-loose' : ''));
        header.dataset.groupKey = key;

        const collapsed = settings.collapsed[key] === true;
        const caret = iconBtn('charta-icon-btn charta-caret', collapsed ? 'fa-caret-right' : 'fa-caret-down', '折叠 / 展开');
        caret.addEventListener('click', (event) => {
            event.stopPropagation();
            if (settings.collapsed[key] === true) delete settings.collapsed[key];
            else settings.collapsed[key] = true;
            save();
            render();
        });

        const mark = el('i', 'fa-solid ' + (isStar ? 'fa-star' : isLoose ? 'fa-layer-group' : 'fa-folder') + ' charta-folder-mark');
        const label = el('span', 'charta-folder-name', isStar ? '★ 置顶' : isLoose ? '未分组' : (folder?.name || '文件夹'));
        const badge = el('span', 'charta-folder-count', count);

        header.append(caret, mark, label, badge);

        if (folder) {
            const actions = el('div', 'charta-folder-actions');
            const rename = iconBtn('charta-icon-btn', 'fa-pen', '重命名文件夹');
            rename.addEventListener('click', (event) => {
                event.stopPropagation();
                renameFolder(folder.id);
            });
            const remove = iconBtn('charta-icon-btn is-danger', 'fa-trash-can', '删除文件夹');
            remove.addEventListener('click', (event) => {
                event.stopPropagation();
                deleteFolder(folder.id);
            });
            actions.append(rename, remove);
            header.appendChild(actions);
        }

        header.addEventListener('click', (event) => {
            if (event.target.closest('button')) return;
            if (settings.collapsed[key] === true) delete settings.collapsed[key];
            else settings.collapsed[key] = true;
            save();
            render();
        });

        header.addEventListener('dragover', (event) => {
            event.preventDefault();
            header.classList.add('is-drop');
        });
        header.addEventListener('dragleave', () => header.classList.remove('is-drop'));
        header.addEventListener('drop', (event) => {
            event.preventDefault();
            header.classList.remove('is-drop');
            const avatarId = event.dataTransfer?.getData('text/plain');
            if (!avatarId || !cache.avatars.includes(avatarId)) return;
            if (key === 'star') toggleStar(avatarId);
            else assignFolder(avatarId, key === 'none' ? '' : key);
        });

        return header;
    }

    function makeRow(avatarId) {
        const row = el('div', 'charta-row');
        row.dataset.avatarId = avatarId;
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.draggable = true;
        if (settings.current === avatarId) row.classList.add('is-current');

        const avatar = el('img', 'charta-ava');
        avatar.alt = '';
        avatar.loading = 'lazy';
        avatar.src = (activeCtx || getCtx())?.getThumbnailUrl?.('persona', avatarId)
            || '/User Avatars/' + encodeURIComponent(avatarId);

        const main = el('div', 'charta-main');
        const nameLine = el('div', 'charta-name-line');
        nameLine.appendChild(el('span', 'charta-name', cache.names[avatarId] || stripExt(avatarId)));
        if (cache.titles[avatarId]) {
            nameLine.appendChild(el('small', 'charta-title', cache.titles[avatarId]));
        }

        const link = connectionLabel(avatarId);
        const sub = el('div', 'charta-sub' + (link ? '' : ' is-empty'), '当前链接: ' + (link || '—'));

        main.append(nameLine, sub);

        const actions = el('div', 'charta-actions');

        const starred = settings.stars[avatarId] !== undefined;
        const star = iconBtn('charta-icon-btn charta-star' + (starred ? ' is-on' : ''), 'fa-star', starred ? '取消置顶' : '置顶');
        if (!starred) star.querySelector('i').className = 'fa-regular fa-star';
        star.addEventListener('click', (event) => {
            event.stopPropagation();
            toggleStar(avatarId);
        });

        const linkBadge = el('span', 'charta-link' + (link ? ' is-on' : ''));
        linkBadge.title = link
            ? '当前连接：' + link + '\n点击可绑定到当前对话角色'
            : '未绑定，点击绑定到当前对话角色';
        linkBadge.appendChild(el('i', 'fa-solid fa-link'));
        linkBadge.addEventListener('click', (event) => {
            event.stopPropagation();
            linkPersonaToCurrentCharacter(avatarId);
        });

        const del = iconBtn('charta-icon-btn is-danger charta-del', 'fa-skull', '删除人设');
        del.addEventListener('click', (event) => {
            event.stopPropagation();
            deletePersona(avatarId);
        });

        const more = iconBtn('charta-icon-btn charta-more', 'fa-ellipsis', '更多');
        more.addEventListener('click', (event) => {
            event.stopPropagation();
            openMenu(more, buildRowMenu(avatarId, more));
        });

        actions.append(star, linkBadge, del, more);
        row.append(avatar, main, actions);

        row.addEventListener('click', () => selectPersona(avatarId));
        row.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            selectPersona(avatarId);
        });
        row.addEventListener('dragstart', (event) => {
            event.dataTransfer?.setData('text/plain', avatarId);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
            row.classList.add('is-dragging');
        });
        row.addEventListener('dragend', () => row.classList.remove('is-dragging'));

        return row;
    }

    function buildRowMenu(avatarId, anchor) {
        const moveItems = [
            {
                label: '＋ 新建文件夹并移入', run: async () => {
                    const id = await createFolder();
                    if (id) assignFolder(avatarId, id);
                },
            },
            null,
            { label: '未分组', run: () => assignFolder(avatarId, '') },
            ...sortedFolders().map((folder) => ({
                label: '移到「' + folder.name + '」',
                run: () => assignFolder(avatarId, folder.id),
            })),
        ];

        return [
            { label: '移动到文件夹…', run: () => openMenu(anchor, moveItems) },
            { label: '重命名', run: () => renamePersona(avatarId) },
            { label: '复制一份', run: () => duplicatePersona(avatarId) },
            { label: '单独导出', run: () => exportPersona(avatarId) },
            { label: '进入编辑', run: () => editPersona(avatarId) },
        ];
    }

    let openMenuNode = null;

    function closeMenus() {
        if (openMenuNode) {
            openMenuNode.remove();
            openMenuNode = null;
        }
    }

    function openMenu(anchor, items) {
        closeMenus();
        if (!anchor) return;

        const menu = el('div', 'charta-menu');
        items.forEach((item) => {
            if (!item) {
                menu.appendChild(el('div', 'charta-menu-sep'));
                return;
            }
            if (item.gap) menu.appendChild(el('div', 'charta-menu-gap'));
            const button = el('button', 'charta-menu-item' + (item.danger ? ' is-danger' : ''), item.label);
            button.type = 'button';
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                event.preventDefault();
                closeMenus();
                try {
                    const result = item.run(anchor);
                    if (result && typeof result.catch === 'function') {
                        result.catch((error) => console.warn(LOG, error));
                    }
                } catch (error) {
                    console.warn(LOG, error);
                }
            });
            menu.appendChild(button);
        });

        // 必须挂在抽屉内部：酒馆在 html 上监听 touchstart/mousedown，
        // 点到 .openDrawer 之外就会把整个抽屉收起来 —— 菜单挂 body 上会被当成「点外面」。
        // 用户设定面板与角色面板是两个不同的抽屉，菜单要挂在各自抽屉里。
        const host = anchor.closest('#right-nav-panel') || panel() || document.body;
        host.appendChild(menu);
        openMenuNode = menu;

        // 双保险：别让按下事件冒到 html
        const swallow = (event) => event.stopPropagation();
        menu.addEventListener('touchstart', swallow, { passive: true });
        menu.addEventListener('mousedown', swallow);

        const hostRect = host.getBoundingClientRect();
        const rect = anchor.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();

        let left = rect.right - hostRect.left - menuRect.width;
        let top = rect.bottom - hostRect.top + 4;

        if (top + menuRect.height > hostRect.height - 6) {
            top = rect.top - hostRect.top - menuRect.height - 4;
        }

        const maxLeft = hostRect.width - menuRect.width - 6;
        const maxTop = hostRect.height - menuRect.height - 6;

        menu.style.left = Math.min(Math.max(6, left), Math.max(6, maxLeft)) + 'px';
        menu.style.top = Math.min(Math.max(6, top), Math.max(6, maxTop)) + 'px';
    }

    const PAGE_SIZE = 60;
    let renderLimit = PAGE_SIZE;
    let lastRowTotal = 0;
    // 列表是独立滚动容器。重绘会清空子节点，所以要把滚动位置记在 JS 里再恢复。
    let listScrollTop = 0;
    let listScrollLeft = 0;

    function render({ keepScroll = true } = {}) {
        if (!bound || settings.userOrganizerEnabled !== true) return;
        const list = byId('charta-persona-list');
        const pager = byId('charta-pager');
        const countNode = byId('charta-count');
        if (!list) return;

        if (!keepScroll) {
            listScrollTop = 0;
            listScrollLeft = 0;
        } else if (list.clientHeight > 0) {
            // 可见时以 DOM 当前值为准；隐藏时沿用上次记录的值。
            listScrollTop = list.scrollTop;
            listScrollLeft = list.scrollLeft;
        }

        activeCtx = getCtx();

        const { units, total, renderable } = buildUnits();

        const fragment = document.createDocumentFragment();
        let pendingHeader = null;
        let rendered = 0;
        let truncated = false;

        for (const unit of units) {
            if (unit.type === 'header') {
                if (unit.only) {
                    fragment.appendChild(makeHeader(unit.key, unit.count));
                    pendingHeader = null;
                } else {
                    pendingHeader = unit;
                }
                continue;
            }

            if (rendered >= renderLimit) {
                truncated = true;
                break;
            }

            if (pendingHeader) {
                fragment.appendChild(makeHeader(pendingHeader.key, pendingHeader.count));
                pendingHeader = null;
            }

            fragment.appendChild(makeRow(unit.id));
            rendered += 1;
        }

        lastRowTotal = renderable;

        if (truncated) {
            fragment.appendChild(el('div', 'charta-load-hint', '继续向下滚动加载其余 ' + (renderable - rendered) + ' 个'));
        } else if (renderable > PAGE_SIZE) {
            fragment.appendChild(el('div', 'charta-load-hint is-done', '已全部显示（共 ' + total + ' 个）'));
        }

        activeCtx = null;

        list.textContent = '';
        list.appendChild(fragment);
        list.classList.toggle('charta-grid', settings.grid === true);

        // 恢复滚动位置（内容变短时浏览器会自动夹到最大值）。
        // 搜索 / 排序明确要求回顶部时，这里把滚动条复位。
        if (!keepScroll) {
            list.scrollTop = 0;
            list.scrollLeft = 0;
        } else if (listScrollTop || listScrollLeft) {
            list.scrollTop = listScrollTop;
            list.scrollLeft = listScrollLeft;
        }

        if (countNode) countNode.textContent = '共 ' + total + ' 个';
        if (pager) pager.textContent = cache.query.trim() ? '匹配 ' + total + ' 个' : '';
        pager?.classList.toggle('is-hidden', !cache.query.trim());

        if (!cache.avatars.length) {
            list.appendChild(el('div', 'charta-empty-note', '还没有任何人设，点上面的「创建」开始。'));
        }
    }

    /* ==================================================
       6. 视图切换（窄屏两屏）
       ================================================== */

    function titleNode() {
        return panel()?.querySelector('.flex-container h3 span') || null;
    }

    function setView(view) {
        const root = panel();
        if (!root) return;

        const edit = view === 'edit';
        const narrow = isNarrow();
        root.dataset.chartaView = edit ? 'edit' : 'list';

        const left = root.querySelector('.persona_management_left_column');
        const right = root.querySelector('.persona_management_right_column');

        // 显隐直接内联 !important：不依赖样式表命中，也不怕 CSS 被缓存
        if (narrow) {
            left?.style.setProperty('display', edit ? 'none' : 'flex', 'important');
            right?.style.setProperty('display', edit ? 'block' : 'none', 'important');
        } else {
            left?.style.removeProperty('display');
            right?.style.removeProperty('display');
        }

        const title = titleNode();
        if (title) title.textContent = edit && narrow ? TITLE_EDIT : TITLE_LIST;

        const target = edit ? right : left;
        if (target) target.scrollTop = 0;

        // 从编辑页返回列表时，把列表自己的滚动位置恢复回去。
        if (!edit) {
            const list = byId('charta-persona-list');
            if (list) {
                list.scrollTop = listScrollTop;
                list.scrollLeft = listScrollLeft;
            }
        }
    }

    function currentView() {
        return panel()?.dataset.chartaView === 'edit' ? 'edit' : 'list';
    }

    function syncNarrowClass() {
        const head = document.body || document.documentElement;
        head.classList.toggle('charta-narrow', isNarrow());
        setView(currentView());
        updateVersionBadge();
    }

    /** 标题旁的小标签：版本 + 当前模式，用来确认手机加载的是哪一版 */
    function updateVersionBadge() {
        const badge = document.querySelector('.charta-ver');
        if (!badge) return;

        const narrow = isNarrow();
        badge.textContent = 'v' + VERSION + ' · ' + (narrow ? '双屏' : '单页');
        badge.title = [
            'ST-Charta v' + VERSION,
            '模式 ' + (narrow ? '双屏' : '单页'),
            '宽 ' + window.innerWidth,
            'coarse ' + coarseMedia.matches,
            'touch ' + (navigator.maxTouchPoints || 0),
        ].join('｜');
    }

    /* ==================================================
       6.5 设置面板
       ================================================== */

    // 每个开关只读写自己的键，互不联动；后续三个功能分别读取对应键。
    const SETTING_ITEMS = [
        {
            key: 'userOrganizerEnabled',
            label: '用户界面整理',
            hint: '文件夹、置顶与列表布局',
        },
        {
            key: 'charOrganizerEnabled',
            label: '角色界面整理',
            hint: '行式列表、置顶、切换与世界书',
        },
        {
            key: 'keyboardHelperEnabled',
            label: '键盘辅助',
            hint: '移动端避免自动弹出软键盘',
        },
    ];

    let settingsEntryNode = null;
    let settingsReturnScroll = 0;

    function settingRow(item) {
        const row = el('button', 'charta-setting-row');
        row.type = 'button';
        row.dataset.settingKey = item.key;
        row.setAttribute('role', 'switch');

        const text = el('span', 'charta-setting-text');
        text.appendChild(el('span', 'charta-setting-label', item.label));
        text.appendChild(el('span', 'charta-setting-hint', item.hint));

        const track = el('span', 'charta-switch');
        track.appendChild(el('span', 'charta-switch-knob'));

        row.append(text, track);
        row.addEventListener('click', (event) => {
            event.stopPropagation();
            const next = settings[item.key] !== true;
            settings[item.key] = next;
            row.classList.toggle('is-on', next);
            row.setAttribute('aria-checked', String(next));
            save();
            // 三个开关各自立即生效，互不联动。
            if (item.key === 'userOrganizerEnabled') applyUserOrganizer();
            else if (item.key === 'charOrganizerEnabled') applyCharOrganizer();
            else if (item.key === 'keyboardHelperEnabled') applyKeyboardHelper();
        });

        return row;
    }

    function buildSettingsPanel() {
        const node = el('div', 'charta-settings-panel');
        node.id = 'charta-settings-panel';

        const card = el('div', 'charta-settings-card');
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-labelledby', 'charta-settings-title');

        const head = el('div', 'charta-settings-head');
        const title = el('span', 'charta-settings-title', '设置');
        title.id = 'charta-settings-title';

        const close = iconBtn('charta-settings-close', 'fa-xmark', '关闭');
        close.setAttribute('aria-label', '关闭设置');
        close.addEventListener('click', () => closeSettingsPanel());

        head.append(title, close);

        const body = el('div', 'charta-settings-body');
        SETTING_ITEMS.forEach((item) => body.appendChild(settingRow(item)));

        const foot = el('div', 'charta-settings-foot', '更改会立即保存');

        card.append(head, body, foot);
        node.appendChild(card);

        // 面板挂在抽屉内部，但别让按下事件冒到酒馆的「点外面收抽屉」监听。
        node.addEventListener('mousedown', (event) => event.stopPropagation());
        node.addEventListener('touchstart', (event) => event.stopPropagation(), { passive: true });
        node.addEventListener('click', (event) => {
            if (event.target === node) closeSettingsPanel();
        });

        return node;
    }

    function ensureSettingsPanel() {
        let node = byId('charta-settings-panel');
        if (node) return node;

        node = buildSettingsPanel();
        (panel() || document.body).appendChild(node);
        return node;
    }

    function syncSettingsPanel() {
        const node = byId('charta-settings-panel');
        if (!node) return;

        node.querySelectorAll('.charta-setting-row').forEach((row) => {
            const on = settings[row.dataset.settingKey] === true;
            row.classList.toggle('is-on', on);
            row.setAttribute('aria-checked', String(on));
        });
    }

    function openSettingsPanel() {
        const host = panel();
        if (!host) return;

        const node = ensureSettingsPanel();
        syncSettingsPanel();

        // 面板是抽屉内的绝对定位层：先把抽屉滚回顶部并锁住滚动，
        // 关闭时再恢复原来的滚动位置。
        settingsReturnScroll = host.scrollTop;
        host.classList.add('charta-settings-open');
        host.scrollTop = 0;
        node.classList.add('is-open');

        window.setTimeout(() => node.querySelector('.charta-settings-close')?.focus(), 0);
    }

    function closeSettingsPanel({ restoreFocus = true } = {}) {
        const host = panel();
        const node = byId('charta-settings-panel');
        if (!node || !node.classList.contains('is-open')) return;

        node.classList.remove('is-open');
        host?.classList.remove('charta-settings-open');
        if (restoreFocus) settingsEntryNode?.focus({ preventScroll: true });
        if (host) host.scrollTop = settingsReturnScroll;
    }

    function installSettingsEntry() {
        const title = titleNode();
        if (!title || title.dataset.chartaSettingsEntry === '1') return;

        title.dataset.chartaSettingsEntry = '1';
        title.classList.add('charta-settings-entry');
        title.setAttribute('role', 'button');
        title.tabIndex = 0;
        title.title = '打开设置';

        title.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openSettingsPanel();
        });
        title.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            openSettingsPanel();
        });

        settingsEntryNode = title;
    }

    /* ==================================================
       7. DOM 接管
       ================================================== */

    function injectChrome(left, right) {
        if (!userTitleOriginal) userTitleOriginal = titleNode()?.textContent || '';

        const nativePager = byId('persona_pagination_container');
        if (nativePager && !byId('charta-pager')) {
            const pager = el('div', 'charta-pager is-hidden');
            pager.id = 'charta-pager';
            nativePager.parentElement.insertBefore(pager, nativePager);
        }

        const heading = panel()?.querySelector('.flex-container h3');
        if (heading && !heading.parentElement.querySelector('.charta-meta')) {
            // 版本号与原生文档「?」并排：问号在前，尺寸跟随版本号
            const meta = el('span', 'charta-meta');
            const help = heading.querySelector(':scope > a');
            if (help) {
                help.classList.add('charta-ver-help');
                meta.appendChild(help);
            }
            meta.appendChild(el('span', 'charta-ver'));
            heading.insertAdjacentElement('afterend', meta);
            updateVersionBadge();
        }

        const nativeList = byId('user_avatar_block');
        if (nativeList && !byId('charta-list-root')) {
            const root = el('div', 'charta-list-root');
            root.id = 'charta-list-root';

            const head = el('div', 'charta-head');

            const newFolder = el('button', 'charta-head-btn');
            newFolder.type = 'button';
            newFolder.title = '新建文件夹';
            newFolder.appendChild(el('i', 'fa-solid fa-folder-plus'));
            newFolder.appendChild(el('span', '', '文件夹'));
            newFolder.addEventListener('click', () => createFolder());

            const count = el('span', 'charta-count');
            count.id = 'charta-count';

            const collapseAll = el('button', 'charta-head-btn charta-head-collapse');
            collapseAll.type = 'button';
            collapseAll.title = '折叠全部 / 展开全部';
            collapseAll.appendChild(el('i', 'fa-solid fa-compress'));
            collapseAll.addEventListener('click', () => {
                const keys = ['star', 'none', ...settings.folders.map((f) => f.id)];
                const anyOpen = keys.some((key) => settings.collapsed[key] !== true);
                keys.forEach((key) => {
                    if (anyOpen) settings.collapsed[key] = true;
                    else delete settings.collapsed[key];
                });
                save();
                render();
            });

            head.append(newFolder, count, collapseAll);

            const list = el('div', 'charta-persona-list');
            list.id = 'charta-persona-list';

            // 无限滚动：滚到底部再追加一批（不打断分组、不用页码）
            let loadingMore = false;
            list.addEventListener('scroll', () => {
                listScrollTop = list.scrollTop;
                listScrollLeft = list.scrollLeft;

                if (loadingMore) return;
                if (list.scrollTop + list.clientHeight < list.scrollHeight - 160) return;
                if (renderLimit >= lastRowTotal) return;

                loadingMore = true;
                const anchorTop = list.scrollTop;
                renderLimit += PAGE_SIZE;
                render();
                list.scrollTop = anchorTop;
                window.setTimeout(() => { loadingMore = false; }, 0);
            });

            root.append(head, list);
            nativeList.parentElement.insertBefore(root, nativeList);
        }

        if (!byId('charta-back')) {
            const back = el('div', 'charta-back');
            back.id = 'charta-back';
            back.setAttribute('role', 'button');
            back.tabIndex = 0;
            back.appendChild(el('i', 'fa-solid fa-chevron-left'));
            back.appendChild(el('span', '', '返回列表'));
            back.addEventListener('click', () => {
                setView('list');
                repaint(0);
            });
            back.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setView('list');
                }
            });
            right.insertBefore(back, right.firstChild);
        }

        installSettingsEntry();
    }

    /**
     * 原生右列不是所有操作都会发事件（例如「角色 / 聊天 / 默认」连接切换只改内存，
     * 不发 PERSONA_UPDATED），所以要直接观察原生编辑器。
     *
     * 注意：这里只观察几个具体的原生节点，绝不观察 body / 文档，也不观察我们自己渲染的
     * 列表；而 repaint() 只写 #charta-persona-list，不写这些原生节点，所以不会形成
     * 「观察 -> 刷新 -> 再触发观察」的死循环。
     */
    const watchedNodes = new WeakSet();

    function watchNativePersonaEditor() {
        const right = panel()?.querySelector('.persona_management_right_column');
        if (!right) return;

        const kick = debounce(() => repaint(80), 180);

        // 描述 / 位置 / 深度输入：原生会发 PERSONA_UPDATED，但这里再兜一层。
        if (right.dataset.chartaInput !== '1') {
            right.dataset.chartaInput = '1';
            right.addEventListener('input', kick, true);
            right.addEventListener('change', kick, true);
        }

        if (typeof MutationObserver !== 'function') return;

        const observe = (node, options) => {
            if (!node || watchedNodes.has(node)) return;
            watchedNodes.add(node);
            const observer = new MutationObserver(() => kick());
            observer.observe(node, options);
        };

        // 只盯会出现在列表里的信息：名字、连接列表、连接按钮状态。
        observe(byId('your_name'), { childList: true, characterData: true, subtree: true });
        observe(byId('persona_connections_list'), { childList: true, characterData: true, subtree: true });
        observe(byId('persona_connections_info_block'), { childList: true, characterData: true, subtree: true });
        observe(byId('persona_connections_buttons'), {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class'],
        });
    }

    /**
     * 原生「恢复」不会发 PERSONA_* 事件：
     * onPersonasRestoreInput() 直接改 power_user.personas / persona_descriptions，
     * 然后只调用 getUserAvatars() 重建隐藏的 #user_avatar_block。
     * 所以这里观察隐藏列表的重建，把恢复结果同步进自建列表，不用用户按 F5。
     *
     * 只观察 childList：原生分页回调会 $(listId).empty() 后重新 append 卡片。
     * selectPersona() 临时插入的 .charta-proxy 属于自己人，跳过以免自己触发自己。
     */
    let nativeListObserver = null;

    function watchNativeAvatarList() {
        const nativeList = byId('user_avatar_block');
        if (!nativeList || nativeListObserver || typeof MutationObserver !== 'function') return;

        const kick = debounce(() => {
            if (refreshPaused()) return;
            reload(0);
        }, 160);

        const isOwnNode = (node) => node instanceof Element && node.classList.contains('charta-proxy');

        nativeListObserver = new MutationObserver((records) => {
            for (const record of records) {
                const touched = [...record.addedNodes, ...record.removedNodes]
                    .some((node) => !isOwnNode(node));
                if (touched) {
                    kick();
                    return;
                }
            }
        });

        nativeListObserver.observe(nativeList, { childList: true });
    }

    function takeoverControls() {
        const ctx = getCtx();

        const search = byId('persona_search_bar');
        if (search && !search.dataset.chartaBound) {
            search.dataset.chartaBound = '1';
            search.addEventListener('input', debounce(() => {
                if (settings.userOrganizerEnabled !== true) return;
                cache.query = String(search.value || '');
                renderLimit = PAGE_SIZE;
                render({ keepScroll: false });
                // 原生 verifyPersonaSearchSortRule 可能把下拉切成 Search，稍后复原
                window.setTimeout(() => {
                    if (settings.userOrganizerEnabled !== true) return;
                    const select = byId('persona_sort_order');
                    if (select && select.value === 'search') select.value = settings.sort;
                }, 420);
            }, 180));
        }

        const sort = byId('persona_sort_order');
        if (sort && !sort.dataset.chartaBound) {
            sort.dataset.chartaBound = '1';
            sort.value = settings.sort;
            sort.addEventListener('input', () => {
                if (settings.userOrganizerEnabled !== true) return;
                settings.sort = sort.value === 'desc' ? 'desc' : 'asc';
                save();
                renderLimit = PAGE_SIZE;
                render({ keepScroll: false });
            });
        }

        const grid = byId('persona_grid_toggle');
        if (grid && !grid.dataset.chartaBound) {
            grid.dataset.chartaBound = '1';
            grid.addEventListener('click', () => {
                window.setTimeout(() => {
                    if (settings.userOrganizerEnabled !== true) return;
                    const stored = ctx?.accountStorage?.getItem('Personas_GridView') === 'true';
                    if (stored === settings.grid) {
                        settings.grid = !settings.grid;
                        ctx?.accountStorage?.setItem('Personas_GridView', String(settings.grid));
                    } else {
                        settings.grid = stored;
                    }
                    save();
                    render();
                }, 0);
            });
        }
    }

    /* ==================================================
       7.5 角色界面整理
       ================================================== */

    const CHAR_ON_CLASS = 'charta-char-on';
    const CHAR_PEEK_CLASS = 'charta-char-peek';
    const CHAR_SWITCHING_CLASS = 'charta-char-switching';
    // 只在真正切到「另一个角色」时加：显示「切换中」遮罩、锁住列表，避免连点排队。
    const CHAR_SWITCH_LOADING_CLASS = 'charta-char-switch-loading';
    const CHAR_ROW_CLASS = 'charta-char-row';
    const CHAR_ACTIONS_CLASS = 'charta-char-actions';

    let nativeCharModules = null;
    let nativeCharModulesPromise = null;
    let charOrganizerInstalled = false;
    let charListObserver = null;
    let charDrawerObserver = null;
    // 切换角色期间，原生 getChat() 会调用 select_selected_character() 打开编辑页；
    // 用计数标记这段时间，拦截那一次编辑页打开。
    let switchingCharCount = 0;
    // 每行点击监听器的引用：关闭时按引用移除，重新开启时重新绑定，避免重复监听。
    const charRowClickHandlers = new WeakMap();

    // ⇄ 切换的视觉事务。token 区分连续多次切换，pending 只表示“目标角色还没真正切换完成”。
    // 完成信号只认本次 selectCharacterById 的返回：原生在 getChat()/printMessages() 之后才返回，
    // 成功、同角色、被拒绝、聊天加载失败都会返回；另有兜底超时。CHAT_LOADED 的 detail.id 取的是
    // 事件触发瞬间的 this_chid，不是发起请求的目标，连续切换时会张冠李戴，不能作为完成信号。
    const CHAR_SWITCH_TIMEOUT_MS = 10000;
    let charSwitchToken = 0;
    let pendingCharSwitch = null;

    // 顶部「当前角色」卡片。currentCardId 是卡片此刻显示的角色 id，
    // 用来在切换事务期间把卡片按在旧角色上（见 displayedCurrentCharId）。
    const CHAR_CURRENT_ID = 'charta-char-current';
    const CHAR_CURRENT_LABEL_ID = 'charta-char-current-label';
    const CHAR_BUSY_ID = 'charta-char-busy';
    let currentCardId = '';

    /**
     * 角色整理要用到几个原生模块。它们在页面启动时已经加载过，
     * 这里动态 import 拿到的就是同一份模块实例，不会重复初始化。
     */
    function loadNativeCharModules() {
        if (nativeCharModulesPromise) return nativeCharModulesPromise;

        nativeCharModulesPromise = Promise.all([
            import('/script.js'),
            import('/scripts/world-info.js'),
            import('/scripts/tags.js'),
            import('/scripts/group-chats.js'),
        ]).then(([script, world, tags, groups]) => {
            nativeCharModules = { script, world, tags, groups };
            // 关闭角色管理后才加载完时，不要再同步角色列表。
            if (settings.charOrganizerEnabled === true) syncAllCharRowStates();
            return nativeCharModules;
        }).catch((error) => {
            console.warn(LOG, '原生角色模块加载失败', error);
            nativeCharModulesPromise = null;
            return null;
        });

        return nativeCharModulesPromise;
    }

    function charPanelHost() {
        return byId('right-nav-panel');
    }

    function charListRoot() {
        return byId('rm_print_characters_block');
    }

    function charBaseName(avatar) {
        return String(avatar || '').replace(/\.[^/.]+$/, '');
    }

    async function unshallowChar(id, modules) {
        if (typeof modules?.script?.unshallowCharacter !== 'function') return;
        try {
            await modules.script.unshallowCharacter(Number(id));
        } catch (error) {
            console.warn(LOG, '加载角色完整数据失败', error);
        }
    }

    function getCharEntry(id, ctx = getCtx()) {
        const chars = ctx?.characters;
        if (!Array.isArray(chars)) return null;
        const index = Number(id);
        return Number.isFinite(index) ? chars[index] || null : null;
    }

    /**
     * 酒馆真实的当前角色 id。群聊里没有单一当前角色，返回空串。
     * 顶部卡片只读这里（原生 this_chid），不维护第二套当前角色状态。
     */
    function currentCharId(ctx = getCtx()) {
        if (!ctx || ctx.groupId) return '';
        const id = ctx.characterId;
        if (id === undefined || id === null || id === '') return '';
        return String(id);
    }

    function isCharCurrent(id, ctx = getCtx()) {
        const current = currentCharId(ctx);
        return current !== '' && current === String(id);
    }

    // 切换未完成前，顶部卡片保持显示发起切换前的角色，不提前显示目标角色。
    function displayedCurrentCharId(ctx = getCtx()) {
        if (pendingCharSwitch) return pendingCharSwitch.keep ?? '';
        return currentCharId(ctx);
    }

    function clearPendingCharSwitch() {
        if (pendingCharSwitch) {
            window.clearTimeout(pendingCharSwitch.timer);
            pendingCharSwitch = null;
        }
    }

    function cancelPendingCharSwitch() {
        if (!pendingCharSwitch) return;
        clearPendingCharSwitch();
        charSwitchToken += 1;
    }

    function settlePendingCharSwitch(token) {
        // token 不匹配说明这是更早一次切换的收尾，不能覆盖当前这次。
        if (!token || !pendingCharSwitch || pendingCharSwitch.token !== token) return;
        clearPendingCharSwitch();
        syncAllCharRowStates();
    }

    /**
     * 开始一次 ⇄ 切换的视觉事务，返回本次事务的 token。
     * 同目标重复点击返回 null：那只是加入正在进行的切换，不能用自己的返回提前结束它。
     */
    function beginCharSwitch(id) {
        const idText = String(id);
        if (pendingCharSwitch && pendingCharSwitch.id === idText) return null;

        const token = ++charSwitchToken;
        clearPendingCharSwitch();

        // 同一角色：原生只打开编辑页，不重载聊天，卡片上的当前角色始终是真实的，不需要保持。
        if (isCharCurrent(id)) return token;

        // keep 记录卡片此刻显示的角色：切换完成前不能把目标角色当成当前角色显示。
        pendingCharSwitch = { token, id: idText, keep: currentCardId, timer: 0 };
        pendingCharSwitch.timer = window.setTimeout(() => {
            // 原生一直没有返回（例如聊天加载卡住）时恢复真实状态，避免卡片永久停在旧角色。
            settlePendingCharSwitch(token);
        }, CHAR_SWITCH_TIMEOUT_MS);

        return token;
    }

    function charIsFavorite(character) {
        return character?.fav === true || character?.fav === 'true';
    }

    function charExtraBooks(character) {
        if (!character) return [];
        const lore = nativeCharModules?.world?.world_info?.charLore;
        if (!Array.isArray(lore)) return [];
        const entry = lore.find((item) => item && item.name === charBaseName(character.avatar));
        return Array.isArray(entry?.extraBooks) ? entry.extraBooks : [];
    }

    /**
     * 标签最多显示 2 个，其余收进 +N，保证右侧四个按钮永远留出固定宽度。
     * 只改 DOM 的显隐，不删除 / 不修改任何标签数据。
     */
    function syncCharTagLimit(row) {
        const tags = row?.querySelector('.tags.tags_inline');
        if (!tags) return;

        const chips = Array.from(tags.querySelectorAll('.tag'))
            .filter((chip) => !chip.classList.contains('charta-tag-more'));
        const realTags = chips.filter((chip) => !chip.classList.contains('placeholder-expander'));
        const enabled = settings.charOrganizerEnabled === true;
        const signature = (enabled ? 'on' : 'off')
            + '|' + realTags.length
            + '|' + realTags.map((chip) => chip.querySelector('.tag_name')?.textContent || '').join('\u0001');

        // 标签集合没变时不做任何 DOM 写入，避免每次同步都移除/重建 +N。
        if (tags.dataset.chartaTagLimit === signature) return;
        tags.dataset.chartaTagLimit = signature;

        tags.querySelectorAll('.charta-tag-more').forEach((node) => node.remove());
        chips.forEach((chip) => { chip.style.display = ''; });

        if (!enabled) return;

        const placeholder = tags.querySelector('.placeholder-expander');
        if (placeholder) placeholder.style.display = 'none';

        if (realTags.length <= 2) return;

        const overflow = realTags.slice(2);
        overflow.forEach((chip) => { chip.style.display = 'none'; });

        const more = el('span', 'tag charta-tag-more', '+' + overflow.length);
        more.title = overflow
            .map((chip) => chip.querySelector('.tag_name')?.textContent || '')
            .filter(Boolean)
            .join('、');
        tags.appendChild(more);
    }

    function resetCharTagLimit(row) {
        const tags = row?.querySelector('.tags.tags_inline');
        if (!tags) return;
        delete tags.dataset.chartaTagLimit;
        tags.querySelectorAll('.charta-tag-more').forEach((node) => node.remove());
        tags.querySelectorAll('.tag').forEach((chip) => { chip.style.display = ''; });
    }

    function resetAllCharTagLimits() {
        const root = charListRoot();
        if (!root) return;
        root.querySelectorAll('.character_select').forEach(resetCharTagLimit);
    }

    /** ★ / 世界书图标的 on 状态；列表行和顶部卡片共用同一份角色数据。 */
    function syncCharActionState(container, character) {
        if (!container || !character) return;

        const favorite = charIsFavorite(character);
        const star = container.querySelector('.charta-char-star');
        if (star) {
            star.classList.toggle('is-on', favorite);
            star.title = favorite ? '取消置顶' : '置顶';
            star.setAttribute('aria-label', star.title);
        }

        const world = container.querySelector('.charta-char-world');
        if (world) {
            const primary = String(character.data?.extensions?.world || '');
            const extras = charExtraBooks(character);
            const bound = Boolean(primary || extras.length);
            world.classList.toggle('is-on', bound);
            world.title = bound
                ? '世界书：' + [
                    primary || '未设置主要世界书',
                    extras.length ? '附加 ' + extras.length + ' 本' : '',
                ].filter(Boolean).join(' · ')
                : '世界书：未绑定';
            world.setAttribute('aria-label', world.title);
        }
    }

    function syncCharRowState(row, id, ctx = getCtx()) {
        const character = getCharEntry(id, ctx);
        if (!character) return;

        // 当前角色只在顶部卡片上标示：列表行不再有当前角色专属高亮 / 置顶。
        row.classList.toggle('is_fav', charIsFavorite(character));
        syncCharActionState(row, character);
        syncCharTagLimit(row);
    }

    function syncAllCharRowStates(ctx = getCtx()) {
        syncCharCurrentCard(ctx);

        const root = charListRoot();
        if (!root) return;
        root.querySelectorAll('.character_select').forEach((row) => {
            const id = row.getAttribute('data-chid');
            if (id !== null && id !== '') syncCharRowState(row, id, ctx);
        });

        const groupId = ctx?.groupId;
        root.querySelectorAll('.group_select').forEach((row) => {
            const id = row.getAttribute('data-grid') || row.getAttribute('data-chid') || '';
            row.classList.toggle('is-current', Boolean(groupId) && id !== '' && String(id) === String(groupId));
        });
    }

    /* ---------------- 顶部当前角色卡片 ---------------- */

    function syncCharHeaderLabel(name) {
        const label = byId(CHAR_CURRENT_LABEL_ID);
        if (!label) return;
        const text = String(name || '').trim();
        const next = '当前角色：' + (text || '—');
        if (label.textContent !== next) label.textContent = next;
        label.title = text || '当前没有选中的角色';
    }

    function ensureCharCurrentCard() {
        if (settings.charOrganizerEnabled !== true) return null;
        const block = byId('rm_characters_block');
        if (!block) return null;

        const existing = byId(CHAR_CURRENT_ID);
        if (existing) return existing;

        const card = el('div', 'charta-char-current is-empty');
        card.id = CHAR_CURRENT_ID;
        card.setAttribute('role', 'group');
        card.setAttribute('aria-label', '当前角色');

        const avatar = el('div', 'charta-char-current-avatar');
        const image = document.createElement('img');
        image.alt = '';
        image.decoding = 'async';
        avatar.appendChild(image);

        const body = el('div', 'charta-char-current-body');
        const name = el('div', 'ch_name charta-char-current-name');
        const tags = el('div', 'tags tags_inline charta-char-current-tags');
        body.append(name, tags);

        // 按钮永远操作卡片此刻显示的角色，切换后不需要重建 DOM。
        card.append(avatar, body, buildCharActions(() => currentCardId));

        // 头像打开当前角色的原生「管理聊天文件」；其余非按钮区域进入当前角色编辑页。
        // 当前卡片只代表酒馆此刻的当前角色，所以这里不会触发切换。
        // 四个按钮自己会 stopPropagation，这里再按容器判断一次，避免按钮和卡片事件互相触发。
        card.addEventListener('click', (event) => {
            if (settings.charOrganizerEnabled !== true) return;
            const target = event.target;
            if (!(target instanceof Element)) return;
            if (target.closest('.' + CHAR_ACTIONS_CLASS)) return;

            const id = currentCardId;
            if (!id) return;

            if (target.closest('.charta-char-current-avatar')) {
                event.preventDefault();
                event.stopPropagation();
                // 切换动画期间卡片可能仍显示旧角色；不是原生当前角色时不要借机切换。
                if (!isCharCurrent(id)) return;
                openCharChatManager(id).catch((error) => console.warn(LOG, error));
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            openCharEditor(id).catch((error) => console.warn(LOG, error));
        });

        // 放在列表工具栏之上、标题之下：编辑页 / 群组页不显示这一块。
        block.insertBefore(card, byId('charListFixedTop') || block.firstChild);

        // 「切换中」遮罩：覆盖整个列表区（含卡片 / 工具栏 / 分页），切换大聊天时先给反馈。
        if (!byId(CHAR_BUSY_ID)) {
            const busy = el('div', 'charta-char-busy');
            busy.id = CHAR_BUSY_ID;
            busy.setAttribute('role', 'status');
            busy.setAttribute('aria-live', 'polite');
            busy.appendChild(el('i', 'fa-solid fa-spinner'));
            busy.appendChild(el('span', '', '切换中…'));
            block.appendChild(busy);
        }

        return card;
    }

    function removeCharCurrentCard() {
        byId(CHAR_CURRENT_ID)?.remove();
        byId(CHAR_BUSY_ID)?.remove();
        currentCardId = '';
    }

    /** 标签签名：只有标签集合 / 颜色变化时才重新渲染，避免每行同步都重建 DOM。 */
    function charCardTagSignature(character) {
        const tagModule = nativeCharModules?.tags;
        if (!character || typeof tagModule?.getTagsList !== 'function') return '';
        try {
            const list = tagModule.getTagsList(character.avatar) || [];
            return list
                .map((tag) => [tag.id, tag.name, tag.color, tag.color2].join('\u0001'))
                .join('\u0002');
        } catch (error) {
            console.warn(LOG, '读取当前角色标签失败', error);
            return '';
        }
    }

    function syncCharCurrentCard(ctx = getCtx()) {
        if (settings.charOrganizerEnabled !== true) return;

        const id = displayedCurrentCharId(ctx);
        const character = id ? getCharEntry(id, ctx) : null;
        const card = ensureCharCurrentCard();
        currentCardId = character ? id : '';

        if (!card) {
            syncCharHeaderLabel(character?.name || '');
            return;
        }

        card.classList.toggle('is-empty', !character);
        card.classList.toggle('is_fav', Boolean(character) && charIsFavorite(character));

        const nameNode = card.querySelector('.charta-char-current-name');
        const avatarImg = card.querySelector('.charta-char-current-avatar img');
        const tagsNode = card.querySelector('.charta-char-current-tags');

        if (!character) {
            syncCharHeaderLabel('');
            if (nameNode) nameNode.textContent = '';
            if (avatarImg) {
                avatarImg.removeAttribute('src');
                avatarImg.alt = '';
            }
            if (tagsNode) {
                tagsNode.replaceChildren();
                delete tagsNode.dataset.chartaTagSig;
                delete tagsNode.dataset.chartaTagLimit;
            }
            return;
        }

        syncCharHeaderLabel(character.name);
        if (nameNode && nameNode.textContent !== character.name) nameNode.textContent = character.name;
        if (avatarImg) {
            const src = ctx?.getThumbnailUrl?.('avatar', character.avatar);
            if (src && avatarImg.getAttribute('src') !== src) avatarImg.src = src;
            if (avatarImg.alt !== character.name) avatarImg.alt = character.name;
        }

        syncCharActionState(card, character);

        if (tagsNode) {
            const signature = charCardTagSignature(character);
            if (tagsNode.dataset.chartaTagSig !== signature) {
                tagsNode.dataset.chartaTagSig = signature;
                delete tagsNode.dataset.chartaTagLimit;
                tagsNode.replaceChildren();
                if (signature && nativeCharModules?.tags?.printTagList && typeof globalThis.$ === 'function') {
                    try {
                        nativeCharModules.tags.printTagList(globalThis.$(tagsNode), {
                            forEntityOrKey: Number(id),
                            tagOptions: { isCharacterList: true },
                        });
                    } catch (error) {
                        console.warn(LOG, '刷新当前角色标签失败', error);
                    }
                }
            }
            syncCharTagLimit(card);
        }
    }

    /**
     * ★ / ⇄ / 世界书 / ⋯ 四个按钮。resolveId 延迟取 id：
     * 列表行传固定的 data-chid，顶部卡片传 currentCardId，切换后按钮自动指向新角色。
     */
    function buildCharActions(resolveId) {
        const getId = () => {
            const value = typeof resolveId === 'function' ? resolveId() : resolveId;
            return value === undefined || value === null ? '' : String(value);
        };

        const actions = el('div', CHAR_ACTIONS_CLASS);

        const star = iconBtn('charta-char-icon charta-char-star', 'fa-star', '置顶');
        star.setAttribute('aria-label', '置顶');
        star.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (settings.charOrganizerEnabled !== true) return;
            const id = getId();
            if (!id) return;
            toggleCharFavorite(id).catch((error) => console.warn(LOG, error));
        });

        const swap = iconBtn('charta-char-icon charta-char-switch', 'fa-right-left', '切换为当前角色');
        swap.setAttribute('aria-label', '切换为当前角色');
        swap.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (settings.charOrganizerEnabled !== true) return;
            const id = getId();
            if (!id) return;
            switchToChar(id).catch((error) => console.warn(LOG, error));
        });

        const world = iconBtn('charta-char-icon charta-char-world', 'fa-book-atlas', '世界书');
        world.setAttribute('aria-label', '世界书');
        world.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (settings.charOrganizerEnabled !== true) return;
            const id = getId();
            if (!id) return;
            openCharWorldPicker(id).catch((error) => console.warn(LOG, error));
        });

        const more = iconBtn('charta-char-icon charta-char-more', 'fa-ellipsis', '更多');
        more.setAttribute('aria-label', '更多');
        more.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (settings.charOrganizerEnabled !== true) return;
            const id = getId();
            if (!id) return;
            openCharMenu(more, id);
        });

        actions.append(star, swap, world, more);
        return actions;
    }

    function decorateCharRow(row) {
        if (!row?.classList?.contains('character_select')) return;
        const id = row.getAttribute('data-chid');
        if (id === null || id === '' || !Number.isFinite(Number(id))) return;
        if (row.dataset.chartaCharRow === '1') return;

        row.dataset.chartaCharRow = '1';
        row.classList.add(CHAR_ROW_CLASS);

        row.appendChild(buildCharActions(id));

        const onClick = (event) => {
            // 功能关掉后把点击交还给原生，行仍是最初的原生行。
            if (settings.charOrganizerEnabled !== true) return;

            const target = event.target;
            if (!(target instanceof Element)) return;
            if (target.closest('.' + CHAR_ACTIONS_CLASS)) return;

            const root = charListRoot();
            if (root?.classList.contains('bulk_select') || root?.classList.contains('group_overlay_mode_select')) {
                return;
            }

            // 头像：打开该角色的原生「管理聊天文件」。只监听 click，不碰 touchstart / touchmove，
            // 避免移动端轻滑列表时被当成点按。
            if (target.closest('.avatar')) {
                event.preventDefault();
                event.stopPropagation();
                openCharChatManager(id).catch((error) => console.warn(LOG, error));
                return;
            }

            // 除头像和右侧按钮外，整行（名字 / 标签 / 留白）都进入编辑页。
            event.preventDefault();
            event.stopPropagation();
            openCharEditor(id).catch((error) => console.warn(LOG, error));
        };
        charRowClickHandlers.set(row, onClick);
        row.addEventListener('click', onClick);
    }

    function decorateAllCharRows() {
        const root = charListRoot();
        if (!root) return;
        const ctx = getCtx();
        root.querySelectorAll('.character_select').forEach(decorateCharRow);
        syncAllCharRowStates(ctx);
        syncCharQuickControls();
    }

    /**
     * 关闭角色管理时清掉行上的 Charta 专属节点和标记。
     * 只移除本扩展追加的按钮 / class / dataset 与监听；原生节点、数据、事件都不动。
     */
    function clearCharRowDecoration(row) {
        if (!row?.classList?.contains('character_select')) return;

        row.querySelectorAll('.' + CHAR_ACTIONS_CLASS).forEach((node) => node.remove());
        row.classList.remove(CHAR_ROW_CLASS);
        delete row.dataset.chartaCharRow;

        const onClick = charRowClickHandlers.get(row);
        if (onClick) {
            row.removeEventListener('click', onClick);
            charRowClickHandlers.delete(row);
        }
    }

    function clearAllCharRowDecorations() {
        const root = charListRoot();
        if (!root) return;
        root.querySelectorAll('.character_select').forEach(clearCharRowDecoration);
        // 群组行的「当前群组」标记也是角色管理加的，不在 .character_select 里，一并清掉。
        root.querySelectorAll('.group_select.is-current').forEach((row) => row.classList.remove('is-current'));
    }

    function updateCharRowContent(id, ctx = getCtx()) {
        const root = charListRoot();
        const character = getCharEntry(id, ctx);
        if (!root || !character) return;

        const row = root.querySelector(`.character_select[data-chid="${Number(id)}"]`);
        if (!row) return;

        if (row.dataset.chartaCharRow !== '1') decorateCharRow(row);

        const nameNode = row.querySelector('.ch_name');
        if (nameNode) nameNode.textContent = character.name;

        const avatarImg = row.querySelector('.avatar img');
        if (avatarImg) {
            const src = ctx.getThumbnailUrl?.('avatar', character.avatar);
            if (src) avatarImg.src = src;
            avatarImg.alt = character.name;
        }

        const tags = row.querySelector('.tags.tags_inline');
        if (tags && nativeCharModules?.tags?.printTagList && typeof globalThis.$ === 'function') {
            try {
                delete tags.dataset.chartaTagLimit;
                nativeCharModules.tags.printTagList(globalThis.$(tags), {
                    forEntityOrKey: Number(id),
                    tagOptions: { isCharacterList: true },
                });
            } catch (error) {
                console.warn(LOG, '刷新角色标签失败', error);
            }
        }

        syncCharRowState(row, id, ctx);
    }

    function ensureCharHeader() {
        const panel = charPanelHost();
        if (!panel || byId('charta-char-head')) return;

        const head = el('div', 'charta-char-head');
        head.id = 'charta-char-head';

        // 标题本身就是“返回列表”入口，不再在右侧单独放按钮。
        const titleButton = el('button', 'charta-char-head-title');
        titleButton.type = 'button';
        titleButton.title = '返回角色列表';
        titleButton.setAttribute('aria-label', '角色设定管理，点击返回角色列表');
        titleButton.appendChild(el('i', 'fa-solid fa-list-ul'));
        titleButton.appendChild(el('span', '', '角色设定管理'));
        titleButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            byId('rm_button_characters')?.click();
        });
        head.appendChild(titleButton);

        // 当前角色名只用于展示：不可点击，不绑定任何交互。
        const currentLabel = el('div', 'charta-char-current-label');
        currentLabel.id = CHAR_CURRENT_LABEL_ID;
        head.appendChild(currentLabel);

        const anchor = byId('CharListButtonAndHotSwaps') || panel.querySelector('.scrollableInner');
        if (anchor) panel.insertBefore(head, anchor);
        else panel.appendChild(head);
    }

    function removeCharHeader() {
        byId('charta-char-head')?.remove();
    }

    function charFilterTag(selector) {
        return byId('rm_characters_block')?.querySelector('.rm_tag_filter ' + selector) || null;
    }

    function syncCharQuickControls() {
        if (settings.charOrganizerEnabled !== true) return;

        const groupButton = byId('charta-char-quick-group');
        if (!groupButton) return;

        const groupTag = charFilterTag('.filterByGroups');
        const groupOn = Boolean(groupTag?.classList.contains('selected'));
        groupButton.classList.toggle('is-on', groupOn);
        groupButton.title = groupOn ? '取消群组筛选' : '只显示群组';
        groupButton.setAttribute('aria-label', groupButton.title);

        const showButton = byId('charta-char-quick-tags');
        if (showButton) {
            const showTag = charFilterTag('.showTagList');
            const showOn = Boolean(showTag?.classList.contains('selected'));
            showButton.classList.toggle('is-on', showOn);
            showButton.title = showOn ? '隐藏标签筛选' : '显示标签筛选';
            showButton.setAttribute('aria-label', showButton.title);
        }
    }

    let charFilterFlashTimer = 0;

    function suppressCharFilterAnimation() {
        document.body.classList.add('charta-char-filtering');
        window.clearTimeout(charFilterFlashTimer);
        charFilterFlashTimer = window.setTimeout(() => {
            document.body.classList.remove('charta-char-filtering');
        }, 250);
    }

    function clickNativeFilterTag(selector) {
        suppressCharFilterAnimation();
        charFilterTag(selector)?.click();
        window.setTimeout(syncCharQuickControls, 0);
    }

    function toggleGroupFilter() {
        const tag = charFilterTag('.filterByGroups');
        if (!tag) return;

        suppressCharFilterAnimation();
        const selected = tag.getAttribute('data-toggle-state') === 'SELECTED'
            || tag.classList.contains('selected');

        // 直接绕开三态点击：选中时点两次回到未选，未选时点一次进入选中。
        charFilterTwoStateGuard = true;
        try {
            tag.click();
            if (selected) tag.click();
        } finally {
            charFilterTwoStateGuard = false;
        }
        window.setTimeout(syncCharQuickControls, 0);
    }

    let charFilterTwoStateGuard = false;

    function installCharFilterTwoState() {
        const filter = byId('rm_characters_block')?.querySelector('.rm_tag_filter');
        if (!filter || filter.dataset.chartaTwoState === '1') return;
        filter.dataset.chartaTwoState = '1';

        filter.addEventListener('click', (event) => {
            if (settings.charOrganizerEnabled !== true) return;
            if (charFilterTwoStateGuard) return;

            const tag = event.target instanceof Element ? event.target.closest('.tag') : null;
            if (!tag || !filter.contains(tag)) return;

            const isGroup = tag.classList.contains('filterByGroups');
            const isRegularTag = !tag.classList.contains('actionable');
            if (!isGroup && !isRegularTag) return;

            suppressCharFilterAnimation();

            // 原本是 未选 -> 选中 -> 排除 三段；这里只在 未选 <-> 选中 之间切换。
            // data-toggle-state 为 SELECTED 时，原生一次点击会进入 EXCLUDED，再点一次才回 UNDEFINED。
            if (tag.getAttribute('data-toggle-state') !== 'SELECTED') return;

            event.preventDefault();
            event.stopImmediatePropagation();
            charFilterTwoStateGuard = true;
            try {
                tag.click(); // SELECTED -> EXCLUDED
                tag.click(); // EXCLUDED -> UNDEFINED
            } finally {
                charFilterTwoStateGuard = false;
            }
            window.setTimeout(syncCharQuickControls, 0);
        }, true);
    }

    function ensureCharQuickControls() {
        installCharFilterTwoState();

        const container = byId('rm_buttons_container');
        if (!container) return;

        if (!byId('charta-char-quick')) {
            const wrap = el('div', 'charta-char-quick');
            wrap.id = 'charta-char-quick';

            const group = iconBtn('charta-char-quick-btn', 'fa-users', '只显示群组');
            group.id = 'charta-char-quick-group';
            group.setAttribute('aria-label', '只显示群组');
            group.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                toggleGroupFilter();
            });

            const manage = iconBtn('charta-char-quick-btn', 'fa-gear', '管理标签');
            manage.setAttribute('aria-label', '管理标签');
            manage.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                clickNativeFilterTag('.manageTags');
            });

            const show = iconBtn('charta-char-quick-btn', 'fa-tags', '显示标签筛选');
            show.id = 'charta-char-quick-tags';
            show.setAttribute('aria-label', '显示标签筛选');
            show.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                clickNativeFilterTag('.showTagList');
            });

            wrap.append(group, manage, show);
            container.appendChild(wrap);
        }

        syncCharQuickControls();
    }

    function removeCharQuickControls() {
        byId('charta-char-quick')?.remove();
    }

    function showCharEditorName(name) {
        document.querySelectorAll('.charta-char-edit-name').forEach((node) => node.remove());
        const block = byId('rm_ch_create_block');
        const text = String(name || '').trim();
        if (!block || !text) return;

        // 原生编辑模式会把 #name_div 隐藏；这里用一行标题补回角色名，不添加说明文字。
        block.insertBefore(el('div', 'charta-char-edit-name', text), block.firstChild);
    }

    function exitCharPeek() {
        const wasPeeking = document.body.classList.contains(CHAR_PEEK_CLASS);
        document.body.classList.remove(CHAR_PEEK_CLASS);
        document.querySelectorAll('.charta-peek-note, .charta-char-edit-name').forEach((node) => node.remove());

        // 预览编辑期间不重印列表（会覆盖编辑器标签）；离开预览后补一次，让保存的改动回到行里。
        if (wasPeeking) nativeCharModules?.script?.printCharactersDebounced?.();
    }

    async function openCharEditor(id) {
        const modules = await loadNativeCharModules();
        if (!modules?.script?.select_selected_character) {
            toast('角色编辑器加载失败，请刷新页面后重试。', '角色界面整理', 'error');
            return;
        }

        await unshallowChar(id, modules);
        const character = getCharEntry(id);
        if (!character) return;

        closeMenus();

        if (isCharCurrent(id)) {
            exitCharPeek();
            modules.script.select_selected_character(Number(id));
            showCharEditorName(character.name);
            return;
        }

        const header = byId('rm_button_selected_ch')?.querySelector('h2');
        const previousHeader = header?.textContent || '';

        document.body.classList.add(CHAR_PEEK_CLASS);

        try {
            modules.script.select_selected_character(Number(id));
            // 编辑器显示的是被点的角色，但顶部对话标题仍然保持当前对话的角色。
            if (header && previousHeader) header.textContent = previousHeader;
            modules.tags?.applyTagsOnCharacterSelect?.(Number(id));
            showCharEditorName(character.name);
        } catch (error) {
            console.warn(LOG, '打开角色编辑器失败', error);
            exitCharPeek();
        }
    }

    /**
     * 让浏览器先把当前 DOM 画出来（最多等 timeoutMs），再执行可能长时间阻塞主线程的
     * 原生调用。rAF 之后再排一个 0ms 任务，保证中间至少有一帧被绘制。
     * 页面在后台时 rAF 不会触发，超时兜底保证切换继续。
     */
    function nextPaint(timeoutMs = 120) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                resolve();
            };
            const timer = window.setTimeout(finish, timeoutMs);
            if (typeof window.requestAnimationFrame === 'function') {
                window.requestAnimationFrame(() => window.setTimeout(finish, 0));
            } else {
                finish();
            }
        });
    }

    async function switchToChar(id) {
        const ctx = getCtx();
        if (typeof ctx?.selectCharacterById !== 'function') return;

        exitCharPeek();
        closeMenus();

        document.body.classList.add(CHAR_SWITCHING_CLASS);
        switchingCharCount += 1;

        // 切到同一角色只会打开编辑页，不显示「切换中」，也不额外让出一帧。
        const switchingAway = !isCharCurrent(id);
        if (switchingAway) document.body.classList.add(CHAR_SWITCH_LOADING_CLASS);

        const switchToken = beginCharSwitch(id);

        // 原生 selectCharacterById 会同步加载并渲染整段聊天，大聊天可能卡 1~2 秒。
        // 先把「切换中」画出来再调用原生，卡住期间至少还有反馈，也不会吞掉连点。
        if (switchingAway) await nextPaint();

        try {
            await ctx.selectCharacterById(Number(id));
        } catch (error) {
            console.warn(LOG, '切换角色失败', error);
        } finally {
            switchingCharCount = Math.max(0, switchingCharCount - 1);
            // selectCharacterById 返回即代表这次原生切换尝试结束：
            // 成功（getChat/printMessages 已完成）、同角色、被原生拒绝、聊天加载失败都会走到这里。
            // 这是唯一可靠的完成信号；token 保证旧请求的返回不会结算新一次切换。
            settlePendingCharSwitch(switchToken);
        }

        window.setTimeout(() => {
            if (settings.charOrganizerEnabled === true) {
                // 切回列表后把视线带回顶部（当前角色卡片固定在列表上方，不需要滚动找）。
                const host = charPanelHost();
                const scroller = host?.querySelector('.scrollableInner') || host;
                if (scroller) scroller.scrollTop = 0;
                if (charListRoot()) charListRoot().scrollTop = 0;
                syncAllCharRowStates();
                decorateAllCharRows();
            }

            // 等原生列表打印/切换完成后再撤掉无动画保护；连续快速切换时由最后一次负责。
            // 关闭状态下这一步只是清理切换态，不碰角色列表。
            if (switchingCharCount === 0) {
                document.body.classList.remove(CHAR_SWITCHING_CLASS);
                document.body.classList.remove(CHAR_SWITCH_LOADING_CLASS);
                const listBlock = byId('rm_characters_block');
                listBlock?.style.removeProperty('transition');
            }
        }, 150);
    }

    /**
     * 打开角色对应的原生「管理聊天文件」。
     * 原生 chat-manager / displayPastChats 只读取 this_chid，不能直接指定角色；
     * 非当前角色先用原生切换把它变成当前角色，再交给原生 /chat-manager，避免自建聊天列表。
     */
    let openingCharChatManager = false;

    async function openCharChatManager(id) {
        if (settings.charOrganizerEnabled !== true) return;
        if (openingCharChatManager) return;

        const ctx = getCtx();
        const character = getCharEntry(id, ctx);
        if (!ctx || !character) return;

        openingCharChatManager = true;
        try {
            closeMenus();

            if (!isCharCurrent(id, ctx)) {
                await switchToChar(id);
                // 生成中 / 保存中时原生会拒绝切换，此时不能打开，否则会管理到错误的角色。
                if (!isCharCurrent(id)) {
                    toast('未能切换到该角色，聊天文件管理没有打开。', '角色界面整理', 'warning');
                    return;
                }
            }

            await runCommand('/chat-manager');
        } finally {
            openingCharChatManager = false;
        }
    }

    async function toggleCharFavorite(id) {
        const ctx = getCtx();
        const character = getCharEntry(id);
        if (!ctx || !character) return;

        const next = !charIsFavorite(character);
        const index = ctx.characters.indexOf(character);

        character.fav = next;
        if (!character.data) character.data = {};
        if (!character.data.extensions) character.data.extensions = {};
        character.data.extensions.fav = next;
        syncAllCharRowStates();

        try {
            if (typeof ctx.writeExtensionField === 'function' && index >= 0) {
                await ctx.writeExtensionField(index, 'fav', next);
            } else {
                const response = await fetch('/api/characters/merge-attributes', {
                    method: 'POST',
                    headers: ctx.getRequestHeaders(),
                    body: JSON.stringify({
                        avatar: character.avatar,
                        fav: next,
                        data: { extensions: { fav: next } },
                    }),
                });
                if (!response.ok) throw new Error('HTTP ' + response.status);
            }
        } catch (error) {
            console.warn(LOG, '保存角色置顶状态失败', error);
            character.fav = !next;
            character.data.extensions.fav = !next;
            syncAllCharRowStates();
            toast('保存置顶状态失败。', '角色界面整理', 'error');
            return;
        }

        const modules = await loadNativeCharModules();
        modules?.script?.printCharactersDebounced?.();
    }

    function openCharMenu(anchor, id) {
        openMenu(anchor, [
            { label: '重命名', run: () => renameChar(id) },
            { label: '复制一份', run: () => duplicateChar(id) },
            {
                label: '单独导出',
                run: () => openMenu(anchor, [
                    { label: '导出 PNG', run: () => exportChar(id, 'png') },
                    { label: '导出 JSON', run: () => exportChar(id, 'json') },
                ]),
            },
            null,
            { label: '删除', danger: true, gap: true, run: () => deleteChar(id) },
        ]);
    }

    async function renameChar(id) {
        const ctx = getCtx();
        const modules = await loadNativeCharModules();
        const character = getCharEntry(id);
        if (!ctx || !character || !modules?.script) return;

        const name = await ctx.callGenericPopup('重命名角色', ctx.POPUP_TYPE.INPUT, character.name);
        if (!name || typeof name !== 'string') return;

        const nextName = name.trim();
        if (!nextName || nextName === character.name) return;

        if (isCharCurrent(id)) {
            await modules.script.renameCharacter(nextName, { silent: true, renameChats: false });
            return;
        }

        try {
            const response = await fetch('/api/characters/rename', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ avatar_url: character.avatar, new_name: nextName }),
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);

            const data = await response.json();
            const newAvatar = data?.avatar;
            if (!newAvatar) throw new Error('没有返回新的头像文件名');

            modules.tags?.renameTagKey?.(character.avatar, newAvatar);

            const oldAvatar = character.avatar;
            const oldBase = charBaseName(oldAvatar);
            const newBase = charBaseName(newAvatar);
            const lore = modules.world?.world_info?.charLore;
            if (Array.isArray(lore)) {
                const entry = lore.find((item) => item && item.name === oldBase);
                if (entry) {
                    entry.name = newBase;
                    ctx.saveSettingsDebounced?.();
                }
            }

            const notes = ctx.extensionSettings?.note?.chara;
            if (Array.isArray(notes)) {
                const note = notes.find((item) => item && item.name === oldBase);
                if (note) {
                    note.name = newBase;
                    ctx.saveSettingsDebounced?.();
                }
            }

            try {
                await modules.groups?.renameGroupMember?.(character.avatar, newAvatar, nextName);
            } catch (error) {
                console.warn(LOG, '同步群组成员名失败', error);
            }

            // 只刷新这一个角色，不走 getCharacters()：后者会按 this_chid 重新选中，
            // 群聊里正在被引用的成员被改名时可能触发「当前角色已不存在」的重载。
            character.avatar = newAvatar;
            character.name = nextName;
            if (character.data) character.data.name = nextName;

            const renamedEvent = ctx.eventTypes?.CHARACTER_RENAMED;
            if (renamedEvent && ctx.eventSource?.emit) {
                await ctx.eventSource.emit(renamedEvent, oldAvatar, newAvatar);
            }

            if (typeof modules.script.getOneCharacter === 'function') {
                await modules.script.getOneCharacter(newAvatar);
            }
            modules.script.printCharactersDebounced?.();
        } catch (error) {
            console.warn(LOG, '重命名角色失败', error);
            toast('重命名失败：' + (error?.message || error), '角色界面整理', 'error');
        }
    }

    async function duplicateChar(id) {
        const modules = await loadNativeCharModules();
        const character = getCharEntry(id);
        if (!modules?.script?.duplicateCharacter || !character) {
            toast('复制失败：原生模块未加载。', '角色界面整理', 'error');
            return;
        }

        try {
            await modules.script.duplicateCharacter({ avatar: character.avatar, silent: true });
        } catch (error) {
            console.warn(LOG, '复制角色失败', error);
            toast('复制失败。', '角色界面整理', 'error');
        }
    }

    async function exportChar(id, format) {
        const ctx = getCtx();
        const character = getCharEntry(id);
        if (!ctx || !character) return;

        try {
            const response = await fetch('/api/characters/export', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ format, avatar_url: character.avatar }),
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);

            const blob = await response.blob();
            const filename = character.avatar.replace(/\.png$/i, '.' + format);
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            link.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 5000);
            toast('已导出「' + character.name + '」。', '单独导出', 'success');
        } catch (error) {
            console.warn(LOG, '导出角色失败', error);
            toast('导出失败。', '单独导出', 'error');
        }
    }

    async function deleteChar(id) {
        const ctx = getCtx();
        const modules = await loadNativeCharModules();
        const character = getCharEntry(id);
        if (!ctx || !character || typeof ctx.callGenericPopup !== 'function') return;

        let deleteChats = false;
        const box = el('div', 'charta-confirm');
        box.appendChild(el('div', '', '删除角色「' + character.name + '」？'));
        box.appendChild(el('div', '', '此操作不可撤销。'));

        const checkLabel = el('label', 'charta-confirm-check');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.id = 'charta-delete-char-chats';
        checkLabel.append(check, document.createTextNode(' 同时删除该角色的聊天记录'));
        box.appendChild(checkLabel);

        const result = await ctx.callGenericPopup(box, ctx.POPUP_TYPE.CONFIRM, '', {
            okButton: '删除',
            cancelButton: '取消',
            onClose: () => { deleteChats = check.checked; },
        });
        if (result !== ctx.POPUP_RESULT.AFFIRMATIVE) return;

        closeMenus();
        exitCharPeek();

        if (isCharCurrent(id)) {
            if (!modules?.script?.deleteCharacter) {
                toast('删除失败：原生删除模块未加载。', '角色界面整理', 'error');
                return;
            }
            await modules.script.deleteCharacter(character.avatar, { deleteChats });
            return;
        }

        try {
            const response = await fetch('/api/characters/delete', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ avatar_url: character.avatar, delete_chats: deleteChats }),
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);

            if (modules?.tags?.tag_map) delete modules.tags.tag_map[character.avatar];
            ctx.accountStorage?.removeItem('AlertWI_' + character.avatar);
            ctx.accountStorage?.removeItem('AlertRegex_' + character.avatar);
            ctx.accountStorage?.removeItem('mediaWarningShown:' + character.avatar);

            const index = ctx.characters.indexOf(character);
            const deletedEvent = ctx.eventTypes?.CHARACTER_DELETED;
            if (deletedEvent && ctx.eventSource?.emit) {
                await ctx.eventSource.emit(deletedEvent, { id: index, character });
            }

            // 群聊里 this_chid 可能正好指向被删成员；先清掉，避免 getCharacters 找不到旧头像而强制重载。
            if (String(ctx.characterId) === String(id)) {
                modules?.script?.setCharacterId?.(undefined);
            }

            if (modules?.script?.getCharacters) {
                await modules.script.getCharacters();
            } else {
                window.location.reload();
            }
        } catch (error) {
            console.warn(LOG, '删除角色失败', error);
            toast('删除失败。', '角色界面整理', 'error');
        }
    }

    function bookRow(name, type, checked, groupName, label) {
        const row = el('label', 'charta-book-row');
        const input = document.createElement('input');
        input.type = type;
        input.name = groupName;
        input.value = name;
        input.checked = checked;
        row.append(input, el('span', 'charta-book-name', label ?? (name || '不绑定')));
        return row;
    }

    function worldEmptyNote(text) {
        return el('div', 'charta-book-empty', text);
    }

    async function openCharWorldPicker(id) {
        const ctx = getCtx();
        const modules = await loadNativeCharModules();
        if (!ctx || !modules?.world) {
            toast('世界书数据加载失败，请刷新页面后重试。', '角色界面整理', 'error');
            return;
        }

        await unshallowChar(id, modules);
        const character = getCharEntry(id);
        if (!character) return;
        syncAllCharRowStates();

        const worldNames = Array.isArray(modules.world.world_names) ? modules.world.world_names.slice() : [];
        const currentPrimary = String(character.data?.extensions?.world || '');
        const currentExtras = charExtraBooks(character);

        const primaryOptions = worldNames.slice();
        if (currentPrimary && !primaryOptions.includes(currentPrimary)) primaryOptions.unshift(currentPrimary);
        const extraOptions = worldNames.slice();
        currentExtras.forEach((name) => {
            if (!extraOptions.includes(name)) extraOptions.push(name);
        });

        const box = el('div', 'charta-world-picker');

        const primarySection = el('section', 'charta-book-section');
        primarySection.appendChild(el('div', 'charta-book-title', '主要世界书'));
        const primaryList = el('div', 'charta-book-list');
        primaryList.appendChild(bookRow('', 'radio', !currentPrimary, 'charta-primary-world', '不绑定'));
        primaryOptions.forEach((name) => {
            primaryList.appendChild(bookRow(name, 'radio', name === currentPrimary, 'charta-primary-world'));
        });
        if (!primaryOptions.length) primaryList.appendChild(worldEmptyNote('还没有世界书。'));
        primarySection.appendChild(primaryList);

        const extraSection = el('section', 'charta-book-section');
        extraSection.appendChild(el('div', 'charta-book-title', '附加世界书'));
        const extraList = el('div', 'charta-book-list');
        extraOptions.forEach((name) => {
            extraList.appendChild(bookRow(name, 'checkbox', currentExtras.includes(name), 'charta-extra-world'));
        });
        if (!extraOptions.length) extraList.appendChild(worldEmptyNote('还没有世界书。'));
        extraSection.appendChild(extraList);

        box.append(primarySection, extraSection);

        let picked = null;
        const result = await ctx.callGenericPopup(box, ctx.POPUP_TYPE.TEXT, '', {
            okButton: '确定',
            cancelButton: false,
            allowVerticalScrolling: true,
            leftAlign: true,
            onClose: () => {
                const primaryInput = box.querySelector('input[name="charta-primary-world"]:checked');
                picked = {
                    primary: primaryInput ? primaryInput.value : '',
                    extras: Array.from(box.querySelectorAll('input[name="charta-extra-world"]:checked'))
                        .map((input) => input.value),
                };
            },
        });

        if (result !== ctx.POPUP_RESULT.AFFIRMATIVE || !picked) return;

        try {
            await applyCharWorld(character, picked.primary, picked.extras, modules, ctx);
        } catch (error) {
            console.warn(LOG, '保存角色世界书失败', error);
            toast('保存世界书失败。', '角色界面整理', 'error');
        }
    }

    function syncWorldEditorForm(character, primary) {
        if (byId('avatar_url_pole')?.value !== character.avatar) return;

        const worldField = byId('character_world');
        if (worldField) worldField.value = primary;

        const jsonField = byId('character_json_data');
        if (!jsonField?.value) return;

        try {
            const data = JSON.parse(jsonField.value);
            if (!data || typeof data !== 'object') return;
            data.data = data.data || {};
            data.data.extensions = data.data.extensions || {};
            data.data.extensions.world = primary;
            jsonField.value = JSON.stringify(data);
        } catch (error) {
            console.warn(LOG, '更新角色世界书 JSON 失败', error);
        }
    }

    async function applyCharWorld(character, primary, extras, modules, ctx) {
        const index = ctx.characters.indexOf(character);
        const previousPrimary = String(character.data?.extensions?.world || '');

        if (primary !== previousPrimary) {
            if (typeof ctx.writeExtensionField === 'function' && index >= 0) {
                await ctx.writeExtensionField(index, 'world', primary);
            } else {
                const response = await fetch('/api/characters/merge-attributes', {
                    method: 'POST',
                    headers: ctx.getRequestHeaders(),
                    body: JSON.stringify({
                        avatar: character.avatar,
                        data: { extensions: { world: primary } },
                    }),
                });
                if (!response.ok) throw new Error('HTTP ' + response.status);
            }

            if (!character.data) character.data = {};
            if (!character.data.extensions) character.data.extensions = {};
            character.data.extensions.world = primary;
            syncWorldEditorForm(character, primary);
        }

        if (typeof modules.world.charSetAuxWorlds === 'function') {
            modules.world.charSetAuxWorlds(charBaseName(character.avatar), extras);
        }

        const formTargetsCharacter = byId('avatar_url_pole')?.value === character.avatar;
        if (formTargetsCharacter && typeof modules.world.setWorldInfoButtonClass === 'function') {
            modules.world.setWorldInfoButtonClass(undefined, Boolean(primary || extras.length));
        }

        syncAllCharRowStates();
    }

    function installCharOrganizer() {
        if (charOrganizerInstalled) return true;

        const root = charListRoot();
        const drawer = charPanelHost();
        if (!root || !drawer) return false;

        charOrganizerInstalled = true;
        loadNativeCharModules();

        const scheduleDecorate = debounce(() => {
            if (settings.charOrganizerEnabled !== true) return;
            decorateAllCharRows();
        }, 30);

        if (typeof MutationObserver === 'function') {
            charListObserver = new MutationObserver(() => {
                if (settings.charOrganizerEnabled !== true) return;
                scheduleDecorate();
            });
            charListObserver.observe(root, { childList: true });

            charDrawerObserver = new MutationObserver(() => {
                if (drawer.classList.contains('openDrawer')) {
                    if (settings.charOrganizerEnabled === true) {
                        ensureCharHeader();
                        scheduleDecorate();
                    }
                    return;
                }
                const wasPeeking = document.body.classList.contains(CHAR_PEEK_CLASS);
                exitCharPeek();
                // 不要在关闭抽屉时把「预览编辑」留在下次打开的面板里。
                if (wasPeeking) byId('rm_button_characters')?.click();
            });
            charDrawerObserver.observe(drawer, { attributes: true, attributeFilter: ['class'] });
        }

        const ctx = getCtx();
        const events = ctx?.eventTypes;
        const source = ctx?.eventSource;
        if (source?.on && events) {
            const on = (name, handler) => {
                if (events[name]) source.on(events[name], handler);
            };

            on('CHARACTER_PAGE_LOADED', () => {
                if (settings.charOrganizerEnabled !== true) return;
                closeMenus();
                // 原生列表已经 append 完成并发出该事件，此时同步装饰，
                // 浏览器还没绘制；不能走 30ms 防抖，否则筛选后会先看到未装饰的原始行再跳一下。
                decorateAllCharRows();
            });
            const editorOpenedEvent = events.CHARACTER_EDITOR_OPENED;
            if (editorOpenedEvent) {
                const onEditorOpened = () => {
                    // 关闭后不再插入角色编辑页专属元素，也不拦截原生编辑页。
                    if (settings.charOrganizerEnabled !== true) return;

                    // 普通点行 / 原生编辑入口：补上原生编辑模式隐藏的角色名。
                    if (switchingCharCount <= 0) {
                        showCharEditorName(byId('character_name_pole')?.value || '');
                        return;
                    }
                    // 只在“⇄ 切换角色”期间拦截。
                    // 同步切回列表：此时仍在 getChat() 的同一个任务里，浏览器还没绘制编辑页，不会闪现。
                    byId('rm_button_characters')?.click();

                    // select_rm_characters() 内部会让列表从 opacity:0 淡入 125ms，切角色时会看到列表闪一下。
                    // 这里在同一任务里直接让列表可见；之后的原生菜单切换会重新覆盖这两个内联样式。
                    const list = byId('rm_characters_block');
                    if (list) {
                        list.style.opacity = '1';
                        list.style.transition = 'none';
                    }
                };
                // 确保这个拦截先于其它可能 await 的监听器执行，避免它们让出任务后编辑页被绘制。
                if (typeof source.makeFirst === 'function') source.makeFirst(editorOpenedEvent, onEditorOpened);
                else source.on(editorOpenedEvent, onEditorOpened);
            }
            on('CHAT_CHANGED', () => {
                if (settings.charOrganizerEnabled !== true) {
                    exitCharPeek();
                    return;
                }
                exitCharPeek();
                syncAllCharRowStates();
            });
            on('CHARACTER_EDITED', (event) => {
                if (settings.charOrganizerEnabled !== true) return;
                // 预览编辑期间不碰列表；退出预览时本来就会重印一次。
                if (document.body.classList.contains(CHAR_PEEK_CLASS)) return;

                const ctxNow = getCtx();
                const editedId = event?.detail?.id;
                if (editedId !== undefined && editedId !== null) {
                    // 只更新被编辑的那一行，不再整页重印列表。
                    updateCharRowContent(editedId, ctxNow);
                } else {
                    syncAllCharRowStates(ctxNow);
                }
                // 被编辑的角色可能不在当前页 / 当前筛选结果里，顶部卡片单独同步一次。
                syncCharCurrentCard(ctxNow);
            });
            on('CHARACTER_DELETED', () => {
                if (settings.charOrganizerEnabled !== true) return;
                scheduleDecorate();
            });
            on('CHARACTER_RENAMED', () => {
                if (settings.charOrganizerEnabled !== true) return;
                scheduleDecorate();
            });
            on('CHARACTER_DUPLICATED', () => {
                if (settings.charOrganizerEnabled !== true) return;
                scheduleDecorate();
            });
        }

        [
            'rm_button_back',
            'rm_button_characters',
            'rm_button_create',
            'rm_button_group_chats',
            'rm_button_selected_ch',
        ].forEach((id) => byId(id)?.addEventListener('click', () => exitCharPeek()));

        // 从聊天界面点右侧「角色管理」抽屉图标时，原生会恢复上一次的菜单（可能是角色编辑页）。
        // 在抽屉打开前先把菜单切回角色列表，保证进入的是 Character Organizer 首页，且不会闪一下编辑页。
        document.addEventListener('click', (event) => {
            if (settings.charOrganizerEnabled !== true) return;
            if (!event.isTrusted) return;

            const target = event.target;
            if (!(target instanceof Element)) return;
            if (!target.closest('#unimportantYes, #rightNavDrawerIcon')) return;

            const panel = charPanelHost();
            if (!panel || panel.classList.contains('openDrawer')) return;
            byId('rm_button_characters')?.click();
        }, true);

        // 原生「管理聊天文件」是覆盖层，右上角 × 不在角色管理抽屉里。
        // 原生抽屉的自动关闭监听挂在 <html> 的 mousedown / touchstart 上，会在 × 的 click
        // 之前先把角色管理抽屉关掉。这里只挡住这个关闭按钮的按下事件；原生 × 的关闭流程
        // 照常执行，覆盖层消失后仍停留在打开的角色管理列表。
        const chatManagerCross = byId('select_chat_cross');
        if (chatManagerCross && chatManagerCross.dataset.chartaKeepDrawer !== '1') {
            chatManagerCross.dataset.chartaKeepDrawer = '1';
            const keepCharDrawer = (event) => {
                if (settings.charOrganizerEnabled !== true) return;
                const panel = charPanelHost();
                if (!panel || !panel.classList.contains('openDrawer')) return;
                event.stopPropagation();
            };
            chatManagerCross.addEventListener('mousedown', keepCharDrawer);
            chatManagerCross.addEventListener('touchstart', keepCharDrawer, { passive: true });
        }

        decorateAllCharRows();
        return true;
    }

    function applyCharOrganizer() {
        if (settings.charOrganizerEnabled !== true) {
            const wasPeeking = document.body.classList.contains(CHAR_PEEK_CLASS);
            cancelPendingCharSwitch();
            document.body.classList.remove(CHAR_ON_CLASS);
            document.body.classList.remove(CHAR_SWITCHING_CLASS);
            document.body.classList.remove(CHAR_SWITCH_LOADING_CLASS);
            const listBlock = byId('rm_characters_block');
            if (listBlock) {
                listBlock.style.removeProperty('opacity');
                listBlock.style.removeProperty('transition');
            }
            removeCharHeader();
            removeCharCurrentCard();
            removeCharQuickControls();
            clearAllCharRowDecorations();
            resetAllCharTagLimits();
            exitCharPeek();
            closeMenus();
            // 如果正好停在只读预览编辑里，关掉功能时回到列表，避免留下指向非当前角色的原生编辑页。
            if (wasPeeking) byId('rm_button_characters')?.click();
            return;
        }

        if (!installCharOrganizer()) {
            console.warn(LOG, '未找到原生角色管理面板锚点，暂时无法启用角色界面整理');
            return;
        }

        document.body.classList.add(CHAR_ON_CLASS);
        ensureCharHeader();
        ensureCharQuickControls();
        loadNativeCharModules();
        decorateAllCharRows();
    }

    /* ==================================================
       8. 启动
       ================================================== */

    let eventsBound = false;

    function bindEvents() {
        if (eventsBound) return;
        eventsBound = true;
        const ctx = getCtx();
        const events = ctx?.eventTypes;
        const source = ctx?.eventSource;

        if (source?.on && events) {
            const on = (name, handler) => {
                if (events[name]) source.on(events[name], handler);
            };

            on('PERSONA_CHANGED', (avatarId) => {
                setCurrent(avatarId);
                repaint(0);
            });
            on('PERSONA_CREATED', () => reload(200));
            on('PERSONA_RENAMED', () => reload(200));
            on('PERSONA_DELETED', () => reload(200));
            on('PERSONA_UPDATED', () => repaint(200));
            on('CHARACTER_RENAMED', (oldAvatar, newAvatar) => {
                const migrated = migrateCharacterConnections(oldAvatar, newAvatar);

                if (migrated) {
                    // 等原生 getCharacters() 把角色列表换成新文件名后再做一次清理。
                    connectionSweepBlockedUntil = Date.now() + 5000;
                    window.setTimeout(() => {
                        connectionSweepBlockedUntil = 0;
                        reload(0);
                    }, 5000);
                }

                reload(150);
            });
            on('CHARACTER_DELETED', () => reload(400));
            on('CHARACTER_EDITED', () => repaint(200));
            on('GROUP_UPDATED', () => reload(200));
            on('CHAT_CHANGED', () => repaint(200));
            on('SETTINGS_LOADED', () => {
                loadSettings();
                syncSettingsPanel();
                applyUserOrganizer();
                applyCharOrganizer();
                applyKeyboardHelper();
            });
            on('APP_READY', () => {
                applyUserOrganizer();
                applyCharOrganizer();
                applyKeyboardHelper();
            });
        }

        const button = byId('persona-management-button');
        button?.addEventListener('click', (event) => {
            if (event.target.closest('#PersonaManagement')) return;
            window.setTimeout(() => {
                if (!panel()?.classList.contains('openDrawer')) {
                    closeSettingsPanel({ restoreFocus: false });
                    return;
                }
                if (settings.userOrganizerEnabled !== true) return;
                setView('list');
                reload(60);
            }, 0);
        });

        // 换头像会打开系统相册；相册开着时暂停一切列表重绘，避免移动端浏览器把相册关掉。
        document.addEventListener('click', (event) => {
            const target = event.target;
            if (!(target instanceof Element)) return;
            if (target.closest('#persona_set_image_button, #avatar_upload_file, #user_avatar_block .avatar_upload')) {
                pauseRefreshForPicker(5000);
            }
        }, true);

        document.addEventListener('click', (event) => {
            if (!openMenuNode) return;
            if (event.target.closest('.charta-menu')) return;
            if (event.target.closest('.charta-more')) return;
            closeMenus();
        });

        // 收起菜单：点外部 / 真滑动 / Esc。
        // 不能监听全局 scroll，也不能见 touchmove 就关——轻点时的 1-2px 抖动
        // 会把菜单关掉，点击就落到下面的卡片上了。
        let menuTouchStart = null;

        document.addEventListener('touchstart', (event) => {
            const touch = event.touches?.[0];
            menuTouchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
        }, { passive: true, capture: true });

        document.addEventListener('touchmove', (event) => {
            if (!openMenuNode || !menuTouchStart) return;
            const touch = event.touches?.[0];
            if (!touch) return;
            const dx = Math.abs(touch.clientX - menuTouchStart.x);
            const dy = Math.abs(touch.clientY - menuTouchStart.y);
            if (dx > 10 || dy > 10) {
                closeMenus();
                menuTouchStart = null;
            }
        }, { passive: true, capture: true });

        document.addEventListener('wheel', (event) => {
            if (!openMenuNode) return;
            if (event.target instanceof Element && event.target.closest('.charta-menu')) return;
            closeMenus();
        }, { passive: true });

        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            closeMenus();
            closeSettingsPanel();
        });

        window.addEventListener('resize', () => syncNarrowClass());

        if (typeof narrowMedia.addEventListener === 'function') {
            narrowMedia.addEventListener('change', () => {
                closeMenus();
                syncNarrowClass();
            });
        }
    }

    function applySortValue() {
        const sort = byId('persona_sort_order');
        if (sort && sort.value !== settings.sort) sort.value = settings.sort;
    }

    function teardownUserOrganizer() {
        document.body.classList.remove('charta-user-on');
        byId('charta-list-root')?.remove();
        byId('charta-back')?.remove();
        byId('charta-pager')?.remove();

        // 把原生文档「?」放回标题里，再移除版本号那一排
        const meta = panel()?.querySelector('.charta-meta');
        if (meta) {
            const help = meta.querySelector('.charta-ver-help');
            const heading = panel()?.querySelector('.flex-container h3');
            if (help && heading) {
                help.classList.remove('charta-ver-help');
                heading.appendChild(help);
            }
            meta.remove();
        }
        panel()?.querySelector('.charta-ver')?.remove();

        const block = byId('persona-management-block');
        block?.querySelector('.persona_management_left_column')?.style.removeProperty('display');
        block?.querySelector('.persona_management_right_column')?.style.removeProperty('display');
        const title = titleNode();
        if (title && userTitleOriginal) title.textContent = userTitleOriginal;

        if (nativeListObserver) {
            nativeListObserver.disconnect();
            nativeListObserver = null;
        }
    }

    function applyUserOrganizer() {
        const block = byId('persona-management-block');
        const left = block?.querySelector('.persona_management_left_column');
        const right = block?.querySelector('.persona_management_right_column');
        const nativeList = byId('user_avatar_block');

        if (!block || !left || !right || !nativeList) {
            console.warn(LOG, '未找到原生用户设定面板锚点，跳过用户设定接管');
            document.body.classList.remove('charta-user-on');
            teardownUserOrganizer();
            return false;
        }

        if (settings.userOrganizerEnabled !== true) {
            // 设置入口/设置面板不跟用户界面整理一起隐藏，否则关掉后无法再打开。
            installSettingsEntry();
            teardownUserOrganizer();
            return true;
        }

        if (!bound) {
            injectChrome(left, right);
            watchNativePersonaEditor();
            watchNativeAvatarList();
            takeoverControls();
            syncNarrowClass();
            setView('list');
            applySortValue();
            bound = true;
            console.log(LOG + ' v' + VERSION + ' 已接管用户设定面板');
        } else {
            // 之前关过：注入节点已被移除，重新装回即可；监听器仍在，不重复绑定。
            injectChrome(left, right);
            watchNativeAvatarList();
            setView('list');
            applySortValue();
        }

        document.body.classList.add('charta-on');
        document.body.classList.add('charta-user-on');
        reload(60);
        return true;
    }

    let keyboardGuardModule = null;

    function applyKeyboardHelper() {
        keyboardGuardModule?.setEnabled?.(settings.keyboardHelperEnabled === true);
    }

    function boot() {
        const ctx = getCtx();
        if (!ctx || typeof ctx.saveSettingsDebounced !== 'function') return false;

        loadSettings();
        // charta-on 是扩展公共作用域；用户界面是否接管由 charta-user-on 单独控制。
        document.body.classList.add('charta-on');
        syncNarrowClass();
        bindEvents();
        applyUserOrganizer();
        applyCharOrganizer();
        applyKeyboardHelper();
        return true;
    }

    function init() {
        let attempts = 0;

        const tick = () => {
            attempts += 1;
            if (boot()) return;
            if (attempts >= 60) {
                console.warn(LOG, '等待酒馆上下文超时，已停止');
                return;
            }
            setTimeout(tick, 250);
        };

        tick();
    }

    if (globalThis.__stChartaLoaded) return;
    globalThis.__stChartaLoaded = true;

    // 移动端键盘辅助：独立于 boot()/bindEvents()，不依赖 Charta DOM。
    // 只处理 CHAT_LOADED 后原生对 #send_textarea 的自动聚焦。
    import('./keyboard-guard.js')
        .then((module) => {
            keyboardGuardModule = module;
            module.install();
            module.setEnabled?.(settings.keyboardHelperEnabled === true);
        })
        .catch((error) => console.warn(LOG, '键盘辅助模块加载失败', error));

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
