// @ts-nocheck
/* ==================================================
   ST-Charta — 移动端键盘辅助（MVP）
   --------------------------------------------------
   处理三条已确认路径：
     1) getChat() 在 CHAT_LOADED 后约 200ms 自动聚焦 #send_textarea
     2) displayPastChats() 在聊天管理界面打开后约 200ms 自动聚焦 #select_chat_search
     3) 点击续写后，输入栏焦点保持逻辑把焦点还给 #send_textarea

   目标：触摸设备上，用户没有主动操作输入框时，取消这次自动焦点。
   不拦截全局 focus/focusin，不修改输入值/选区/属性，不处理其他来源。
   ================================================== */

const LOG = '[ST-Charta:keyboard-guard]';
const INSTALLED = Symbol.for('st-charta.keyboard-guard.installed');

let isEnabled = true;
let disarmActive = null;

/**
 * 用户设置里的「键盘辅助」开关。关闭时取消当前观察窗口；
 * 监听器保留但全部短路，重新打开后下一次 CHAT_LOADED 继续工作。
 * @param {boolean} value
 */
export function setEnabled(value) {
    isEnabled = value === true;
    if (!isEnabled) disarmActive?.();
}

const OBSERVE_MS = 1200;
const SEND_TEXTAREA = '#send_textarea';
const FOCUS_KEEPING = '#send_but, #option_regenerate, #option_continue, #mes_continue, #mes_impersonate';

const SEARCH_POPUP = '#select_chat_popup';
const SEARCH_INPUT = '#select_chat_search';
const SEARCH_INTENT_MS = 1000;

/**
 * 只在“主输入方式是触摸、且没有 hover”的设备启用。
 * 触摸屏笔记本（同时有鼠标）保持桌面行为。
 * @returns {boolean}
 */
function isTouchDevice() {
    return navigator.maxTouchPoints > 0
        || (typeof window.matchMedia === 'function'
            && window.matchMedia('(pointer: coarse)').matches);
}

/**
 * @param {unknown} element
 * @returns {boolean}
 */
function isEditable(element) {
    if (!(element instanceof Element)) return false;
    if (element.isContentEditable) return true;
    return element.tagName === 'INPUT'
        || element.tagName === 'TEXTAREA'
        || element.tagName === 'SELECT';
}

/**
 * 当前焦点是不是“用户正在输入”的文本控件。
 * 不能直接用 isEditable：它把 <select> 也算进去。切换 API 连接配置后焦点常留在
 * 连接配置下拉上，这时酒馆仍会重新加载聊天并自动聚焦 #send_textarea；若因为
 * 下拉有焦点就跳过挂载，键盘辅助根本不会生效。
 * @param {unknown} element
 * @returns {boolean}
 */
function isTextEntry(element) {
    if (!(element instanceof Element)) return false;
    if (element.isContentEditable) return true;
    return element.tagName === 'INPUT' || element.tagName === 'TEXTAREA';
}

export function install() {
    if (globalThis[INSTALLED]) return;
    globalThis[INSTALLED] = true;

    if (!isTouchDevice()) {
        console.debug(LOG, '非触摸设备，跳过安装');
        return;
    }

    /**
     * 当前观察窗口。同一时间只允许一个，避免连续 CHAT_LOADED 叠加监听。
     * @type {{ token: number, timer: number, element: HTMLElement, clickHandler: (event: MouseEvent) => void, focusHandler: () => void, userIntent: boolean } | null}
     */
    let active = null;
    let generation = 0;

    /** 在本次任务末尾执行（早于定时器 / 布局 / 绘制），用来抢在输入法弹起之前 blur。 */
    function runMicrotask(fn) {
        if (typeof queueMicrotask === 'function') {
            queueMicrotask(fn);
            return;
        }
        Promise.resolve().then(fn);
    }

    let searchGuardBound = false;
    let searchBindAttempts = 0;
    let searchIntentAt = 0;
    let searchBlurTimer = 0;

    function markIntent() {
        if (active) active.userIntent = true;
    }

    function disarm() {
        if (!active) return;
        window.clearTimeout(active.timer);
        active.element.removeEventListener('click', active.clickHandler, true);
        active.element.removeEventListener('focus', active.focusHandler, true);
        active = null;
    }

    disarmActive = disarm;

    function arm() {
        if (!isEnabled) return;
        disarm();

        const textarea = document.querySelector(SEND_TEXTAREA);
        if (!(textarea instanceof HTMLElement)) return;

        // 原生逻辑在 activeElement 已是文本输入框时会直接返回。
        // 这里同样跳过，避免把用户已有的焦点误判成自动焦点。
        // 但 <select> 不算：切换 API 连接配置后焦点还在下拉上，酒馆仍会重载聊天并
        // 自动聚焦 #send_textarea，此时必须继续挂载，否则键盘会再次弹起。
        if (isTextEntry(document.activeElement)) return;

        const token = ++generation;
        // 只有“脚本 click 紧接着的 focus”才允许拦截；用户点击会先被标记为 userIntent。
        let scriptFocus = false;

        /**
         * 原生 trigger('click').trigger('focus') 是同步链：focus 事件在 click 之后立刻触发。
         * 在 focus 事件里同步 blur，能赶在输入法把键盘弹出来之前把焦点还回去。
         *
         * 注意：这里绝对不能 disarm。部分移动端浏览器会忽略 focus 事件里发起的 blur，
         * 一旦这里 disarm，下面的同任务兜底和宏任务兜底就都不再执行，键盘会一直留着。
         */
        const focusHandler = () => {
            if (!active || active.token !== token) return;
            if (active.userIntent || !scriptFocus) return;
            if (document.activeElement === textarea) textarea.blur();
        };

        const clickHandler = (event) => {
            console.log('[KeyboardGuard] click captured:', event.isTrusted);
            if (!active || active.token !== token) return;

            // 真实用户点击是 trusted；原生 .trigger('click') 是脚本事件。
            // 只有明确 isTrusted === false 才继续；不支持该属性的环境一律不处理。
            if (event.isTrusted !== false) {
                markIntent();
                return;
            }

            if (active.userIntent) return;

            scriptFocus = true;

            // 兜底 1：同一任务末尾再确认一次（早于定时器 / 布局 / 绘制）。
            // focus 事件里的同步 blur 若被浏览器忽略，这里会补上。
            runMicrotask(() => {
                if (!active || active.token !== token) return;
                if (active.userIntent) return;
                if (document.visibilityState !== 'visible') return;
                if (document.querySelector('dialog[open]')) return;
                if (document.activeElement === textarea) textarea.blur();
                if (document.activeElement !== textarea) disarm();
            });

            // 兜底 2：再留一个旧版行为的宏任务兜底，保证任何情况下都不会把键盘留在屏幕上。
            window.setTimeout(() => {
                if (!active || active.token !== token) return;
                if (active.userIntent) return;
                if (document.visibilityState !== 'visible') return;
                if (document.querySelector('dialog[open]')) return;
                if (document.activeElement === textarea) textarea.blur();
                disarm();
            }, 0);
        };

        active = {
            token,
            timer: window.setTimeout(disarm, OBSERVE_MS),
            element: textarea,
            clickHandler,
            focusHandler,
            userIntent: false,
        };

        // 只监听目标元素本身，不监听 document 的 focus/focusin。
        textarea.addEventListener('click', clickHandler, true);
        textarea.addEventListener('focus', focusHandler, true);
    }

    /**
     * 聊天管理弹窗内的搜索框：只记录“用户主动碰过搜索框”的证据。
     * 监听挂在弹窗容器上，输入框即使后续被替换也能继续收到事件。
     * @param {Event} event
     */
    function onSearchPointerDown(event) {
        if (!isEnabled) return;
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (!target.closest(SEARCH_INPUT)) return;

        searchIntentAt = Date.now();

        if (searchBlurTimer) {
            window.clearTimeout(searchBlurTimer);
            searchBlurTimer = 0;
        }
    }

    /**
     * 只处理 #select_chat_search 上由脚本触发的 click。
     * 真实用户点击（isTrusted !== false）一律放行，不 blur。
     * @param {MouseEvent} event
     */
    function onSearchClick(event) {
        if (!isEnabled) return;
        const target = event.target;
        if (!(target instanceof Element)) return;

        const search = target.closest(SEARCH_INPUT);
        if (!search) return;

        // 真实用户点击，或环境不支持 isTrusted：记录意图，绝不 blur。
        if (event.isTrusted !== false) {
            searchIntentAt = Date.now();
            return;
        }

        // 原生 .trigger('click') 是脚本事件。
        // 如果搜索框已经被用户聚焦，不要抢走焦点。
        if (document.activeElement === search) return;

        if (searchBlurTimer) {
            window.clearTimeout(searchBlurTimer);
            searchBlurTimer = 0;
        }

        // 等 trigger('click').trigger('focus').trigger('select') 同步链走完。
        searchBlurTimer = window.setTimeout(() => {
            searchBlurTimer = 0;

            if (Date.now() - searchIntentAt < SEARCH_INTENT_MS) return;
            if (document.visibilityState !== 'visible') return;
            if (document.querySelector('dialog[open]')) return;
            if (document.activeElement !== search) return;

            search.blur();
        }, 0);
    }

    /**
     * 把监听挂到稳定的弹窗容器上，而不是搜索框本身。
     * 容器尚未出现时做有限次重试，避免留下永久 observer/timer。
     */
    function bindSearchGuard() {
        if (searchGuardBound) return;

        const container = document.querySelector(SEARCH_POPUP);
        if (container) {
            searchGuardBound = true;
            container.addEventListener('click', onSearchClick, true);
            container.addEventListener('pointerdown', onSearchPointerDown, { capture: true, passive: true });
            container.addEventListener('touchstart', onSearchPointerDown, { capture: true, passive: true });
            return;
        }

        searchBindAttempts += 1;
        if (searchBindAttempts >= 40) return;
        window.setTimeout(bindSearchGuard, 250);
    }

    // ---------- 续写按钮的聚焦抑制 ----------
    // 酒馆的 INPUT BAR FOCUS-KEEPING LOGIC：点击发送 / 续写 / 重 roll / 扮演后，
    // 如果输入框曾被聚焦过（S_TAPreviouslyFocused），会把焦点还给 #send_textarea。
    // 手机上这会让已经收起的键盘再次弹起。这里只处理「续写」，且只在触摸设备生效。
    const CONTINUE_SELECTOR = '#option_continue, #mes_continue';
    const CONTINUE_FOCUS_WINDOW_MS = 800;

    let continueClickAt = 0;
    let textareaTapAfterContinue = false;
    let continueGuardBound = false;
    let continueBindAttempts = 0;

    function noteContinuePointer(event) {
        if (!isEnabled) return;
        const target = event.target;
        if (!(target instanceof Element)) return;

        if (target.closest(SEND_TEXTAREA)) {
            // 续写之后用户自己碰了输入框：这次聚焦是用户意图
            if (continueClickAt && performance.now() - continueClickAt <= CONTINUE_FOCUS_WINDOW_MS) {
                textareaTapAfterContinue = true;
            }
            return;
        }
        if (target.closest(CONTINUE_SELECTOR)) {
            continueClickAt = performance.now();
            textareaTapAfterContinue = false;
        }
    }

    function bindContinueGuard() {
        if (continueGuardBound) return;

        const textarea = document.querySelector(SEND_TEXTAREA);
        if (!(textarea instanceof HTMLElement)) {
            continueBindAttempts += 1;
            if (continueBindAttempts < 40) window.setTimeout(bindContinueGuard, 250);
            return;
        }

        continueGuardBound = true;

        document.addEventListener('pointerdown', noteContinuePointer, { capture: true, passive: true });
        document.addEventListener('touchstart', noteContinuePointer, { capture: true, passive: true });
        // 键盘快捷键 / 脚本触发的续写（如 Alt+Enter、按钮转发）不走 pointerdown，这里补一份
        document.addEventListener('click', noteContinuePointer, true);

        const shouldSuppress = () => {
            if (!isEnabled) return false;
            if (document.activeElement !== textarea) return false;
            if (!continueClickAt) return false;
            if (performance.now() - continueClickAt > CONTINUE_FOCUS_WINDOW_MS) return false;
            // 用户在续写之后自己点过输入框：放行
            if (textareaTapAfterContinue) return false;
            if (document.visibilityState !== 'visible') return false;
            if (document.querySelector('dialog[open]')) return false;
            return true;
        };

        textarea.addEventListener('focus', () => {
            if (!shouldSuppress()) return;
            // 同步 blur + 两层兜底：和聊天加载那条路径一样，避免键盘已经弹起后才收起来
            textarea.blur();
            runMicrotask(() => {
                if (shouldSuppress()) textarea.blur();
            });
            window.setTimeout(() => {
                if (shouldSuppress()) textarea.blur();
            }, 0);
        }, true);
    }

    // 只记录“用户主动输入”的证据；不 preventDefault，不改变焦点。
    const pointerIntent = (event) => {
        if (!isEnabled || !active) return;
        const target = event.target;
        if (!(target instanceof Element)) return;

        if (isEditable(target) || target.closest(FOCUS_KEEPING)) {
            markIntent();
        }
    };

    // 键盘/输入法说明用户正在操作，直接取消本次抑制。
    const typingIntent = () => {
        if (isEnabled && active) markIntent();
    };

    document.addEventListener('pointerdown', pointerIntent, true);
    document.addEventListener('touchstart', pointerIntent, { capture: true, passive: true });
    document.addEventListener('keydown', typingIntent, true);
    document.addEventListener('beforeinput', typingIntent, true);
    document.addEventListener('compositionstart', typingIntent, true);

    bindSearchGuard();
    bindContinueGuard();

    let attempts = 0;
    const connect = () => {
        const ctx = globalThis.SillyTavern?.getContext?.();
        const source = ctx?.eventSource;
        const chatLoaded = ctx?.eventTypes?.CHAT_LOADED;

        if (source?.on && chatLoaded) {
            source.on(chatLoaded, arm);
            console.debug(LOG, '已安装');
            return;
        }

        attempts += 1;
        if (attempts >= 60) {
            console.warn(LOG, '等待酒馆事件上下文超时，未安装');
            return;
        }

        window.setTimeout(connect, 250);
    };

    connect();
}
