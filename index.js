/**
 * ST Text Doctor — санитар последнего ответа.
 *
 * Что делает:
 *  1) Ловит в сообщении персонажа технический мусор (служебные токены, mojibake,
 *     невидимки, полноширинные символы) и молча правит его — до сохранения в историю,
 *     чтобы мусор не уходил в контекст модели.
 *  2) Подсвечивает спорное — иероглифы и латинские слова внутри русской речи —
 *     и даёт по клику: Перевести / Удалить / Оставить (в список исключений).
 *  3) Умеет прогнать флаги через отдельный connection profile и вклеить перевод.
 *
 * Технические зоны (код, html-теги, {{макросы}}, [IMG:…], ссылки, слэш-команды)
 * не трогаются вообще — это делает cleaner.js.
 */

import { extension_settings, getContext } from '../../../extensions.js';
import { saveChatDebounced, saveChat, saveSettingsDebounced, updateMessageBlock, generateQuietPrompt } from '../../../../script.js';
import { ConnectionManagerRequestService } from '../../shared.js';
import { analyze, findHighlights, removeFlagged, HIT_LABELS, FLAG_LABELS } from './cleaner.js';

const MODULE_NAME = 'st-text-doctor';
const EXT_VERSION = '0.3.0';
const LOG_LIMIT = 20;
const IGNORE_LIMIT = 300;

const defaultSettings = Object.freeze({
    enabled: true,
    autoFix: true,
    highlightLatin: true,
    highlightExotic: true,
    autoModel: false,
    profileId: '',
    targetLang: 'русский',
    modelMaxTokens: 800,
    quickButton: 'inline',
    ignoreWords: [],
    log: [],
});

const QUICK_MODES = ['inline', 'float', 'off'];

/* ------------------------------------------------------------------ */
/* Настройки                                                           */
/* ------------------------------------------------------------------ */

function getSettings() {
    if (!extension_settings[MODULE_NAME] || typeof extension_settings[MODULE_NAME] !== 'object') {
        extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    const settings = extension_settings[MODULE_NAME];
    for (const key of Object.keys(defaultSettings)) {
        if (settings[key] === undefined) settings[key] = structuredClone(defaultSettings[key]);
    }
    if (!Array.isArray(settings.ignoreWords)) settings.ignoreWords = [];
    if (!Array.isArray(settings.log)) settings.log = [];
    if (!QUICK_MODES.includes(settings.quickButton)) settings.quickButton = defaultSettings.quickButton;
    return settings;
}

function persist() {
    try {
        saveSettingsDebounced();
    } catch (err) {
        console.warn('ST Text Doctor: не удалось сохранить настройки', err);
    }
}

function pushLog(entry) {
    const settings = getSettings();
    settings.log.unshift({ t: Date.now(), ...entry });
    settings.log = settings.log.slice(0, LOG_LIMIT);
    renderLog();
}

/* ------------------------------------------------------------------ */
/* Модель                                                              */
/* ------------------------------------------------------------------ */

function extractText(response) {
    if (!response) return '';
    if (typeof response === 'string') return response;
    return String(response.content ?? '').trim();
}

async function askModel(systemPrompt, userPrompt, maxTokens) {
    const settings = getSettings();
    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    if (settings.profileId) {
        const response = await ConnectionManagerRequestService.sendRequest(
            settings.profileId,
            messages,
            maxTokens,
            { stream: false, extractData: true, includePreset: true, includeInstruct: true },
        );
        return extractText(response);
    }

    // Запасной путь: текущее подключение чата, тихая генерация.
    const flat = `${systemPrompt}\n\n${userPrompt}`;
    const text = await generateQuietPrompt(flat, false, false, null, null, maxTokens);
    return String(text ?? '').trim();
}

function unwrapAnswer(raw) {
    let text = String(raw ?? '').trim();
    text = text.replace(/^```[a-z]*\s*/i, '').replace(/```$/i, '').trim();
    // модель любит обрамлять ответ кавычками
    const quoted = text.match(/^[«"']([\s\S]*)[»"']$/);
    if (quoted) text = quoted[1].trim();
    return text;
}

const TRANSLATE_SYSTEM = `Ты переводчик внутри ролевой игры. Тебе дают фрагмент чужого текста, попавший в русский ответ персонажа.
Верни ТОЛЬКО перевод на целевой язык, без кавычек, пояснений и markdown.
Сохрани смысл, стиль и регистр. Если это имя собственное или термин без перевода — верни его как есть.
Если фрагмент уже на целевом языке — верни его без изменений.`;

const MESSAGE_SYSTEM = `Ты — редактор художественного текста в ролевой игре. Тебе дают JSON-объект с фрагментами ответа персонажа.
Во фрагментах могут быть вставки на других языках (китайский, английский, корейский и т.п.), битые символы, склеенные или обрезанные слова.
Перепиши каждый фрагмент нормальным целевым языком: чужие слова переведи по смыслу, склеенные слова раздели пробелами, мусор убери.
Сохрани смысл, стиль, имена, разметку и длину. Ничего не добавляй от себя.
Верни строго JSON-объект с теми же ключами: {"1": "готовый фрагмент", "2": "..."}. Без markdown и пояснений.`;

const TRANSLATE_HINTS = {
    'latin-word': 'Фрагмент — отдельное слово или имя латиницей. Верни перевод или исправленное написание.',
    'mixed-script': 'Фрагмент — слово со смесью латиницы и кириллицы (артефакт генерации). Верни только исправленное слово на целевом языке.',
    'broken-token': 'Фрагмент — слово с лишними цифрами, символами или разделителями (артефакт). Верни только исправленное слово или несколько слов через пробел.',
    'glued-word': 'Фрагмент — несколько слипшихся слов. Раздели их пробелами, не меняя смысл и порядок.',
    'foreign-script': 'Фрагмент — вставка на другой письменности. Верни только перевод.',
};

/** @returns {{[key: string]: string}|null} */
function parseJsonObject(raw) {
    const text = unwrapAnswer(raw);
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/** Перевод одного слова/фрагмента. */
async function translateFragment(fragment, kind) {
    const settings = getSettings();
    const system = `${TRANSLATE_SYSTEM}\nЦелевой язык: ${settings.targetLang}.`;
    const hint = TRANSLATE_HINTS[kind] || TRANSLATE_HINTS['foreign-script'];
    const raw = await askModel(system, `${hint}\nФрагмент: ${fragment}`, Math.min(settings.modelMaxTokens, 300));
    return unwrapAnswer(raw);
}

/** Прогон флагов сообщения через модель и вклейка результата. */
async function fixFragmentsWithModel(mesId, result) {
    const fragments = result.fragments || [];
    if (!fragments.length) return 0;

    const settings = getSettings();
    const payload = {};
    fragments.forEach((fragment, index) => { payload[String(index + 1)] = fragment; });

    const system = `${MESSAGE_SYSTEM}\nЦелевой язык: ${settings.targetLang}.`;
    const raw = await askModel(system, JSON.stringify(payload), settings.modelMaxTokens);
    const parsed = parseJsonObject(raw);
    if (!parsed) throw new Error('модель вернула не JSON');

    const ctx = getContext();
    const message = ctx.chat?.[mesId];
    if (!message) return 0;

    let text = String(message.mes ?? '');
    let changed = 0;

    for (const [key, value] of Object.entries(parsed)) {
        const index = Number(key) - 1;
        const source = fragments[index];
        const fixed = unwrapAnswer(value);
        if (!source || !fixed) continue;
        if (fixed === source) continue;
        if (fixed.includes('<|') || fixed.length > source.length * 4 + 80) continue;
        if (!text.includes(source)) continue;
        text = text.replace(source, fixed);
        changed++;
    }

    if (changed) {
        message.mes = text;
        await commitMessage(mesId);
    }
    return changed;
}

/* ------------------------------------------------------------------ */
/* Работа с сообщением                                                 */
/* ------------------------------------------------------------------ */

async function commitMessage(mesId) {
    const ctx = getContext();
    const message = ctx.chat?.[mesId];
    if (!message) return;
    try {
        await saveChat({ mesId });
    } catch (err) {
        console.warn('ST Text Doctor: saveChat не сработал, отложенное сохранение', err);
        saveChatDebounced();
    }
    updateMessageBlock(mesId, message);
    setTimeout(() => {
        highlightRendered(mesId);
        renderBar(mesId);
    }, 40);
}

function analyzeOptions() {
    const settings = getSettings();
    return {
        flagLatin: settings.highlightLatin,
        stripExotic: false,
        ignore: settings.ignoreWords,
    };
}

/**
 * Основной проход по сообщению.
 * @param {number} mesId
 * @param {{manual?: boolean}} [options]
 */
async function processMessage(mesId, options = {}) {
    const settings = getSettings();
    const manual = !!options.manual;
    if (!settings.enabled && !manual) return null;
    const ctx = getContext();
    const message = ctx.chat?.[mesId];
    if (!message || message.is_user || message.is_system) return null;

    const original = String(message.mes ?? '');
    if (!original.trim()) return null;

    const onOptions = { ...analyzeOptions(), flagLatin: settings.highlightLatin || manual };
    const result = analyze(original, onOptions);

    message.extra = message.extra || {};
    const previous = message.extra[MODULE_NAME] || {};

    let fixedNow = 0;
    const doAutoFix = settings.autoFix || manual;
    if (doAutoFix && result.changed) {
        message.mes = result.text;
        fixedNow = result.hits.reduce((sum, hit) => sum + hit.count, 0);
    }

    const flags = result.flags;
    message.extra[MODULE_NAME] = {
        ...previous,
        fixed: (previous.fixed || 0) + fixedNow,
        flags,
        hits: result.hits,
        processed: Date.now(),
        hidden: false,
    };

    if (fixedNow) {
        await commitMessage(mesId);
        pushLog({
            id: mesId,
            kind: 'auto',
            what: result.hits.map((hit) => `${HIT_LABELS[hit.id] || hit.id} ×${hit.count}`).join(', '),
        });
    } else {
        setTimeout(() => {
            highlightRendered(mesId);
            renderBar(mesId);
        }, 40);
    }

    if (flags.length && settings.autoModel && result.fragments.length) {
        try {
            const changed = await fixFragmentsWithModel(mesId, result);
            if (changed) {
                message.extra[MODULE_NAME].flags = [];
                pushLog({ id: mesId, kind: 'model', what: `фрагментов переписано: ${changed}` });
                await commitMessage(mesId);
            }
        } catch (err) {
            console.warn('ST Text Doctor: модель не справилась', err);
        }
    }

    if (manual && flags.length) {
        pushLog({
            id: mesId,
            kind: 'check',
            what: formatFlags(flags),
        });
    }

    highlightRendered(mesId);
    renderBar(mesId);

    return { flags, fixed: fixedNow, hits: result.hits };
}

/* ------------------------------------------------------------------ */
/* Подсветка                                                           */
/* ------------------------------------------------------------------ */

const HIGHLIGHT_CLASS = 'std-hl';

const HIGHLIGHT_TITLES = {
    'latin-word': 'Латинское слово в русском тексте',
    'foreign-script': 'Чужая письменность',
    'mixed-script': 'Смешанные буквы в одном слове',
    'broken-token': 'Битое слово: лишние цифры или символы',
    'glued-word': 'Слипшиеся слова',
};

function formatFlags(flags) {
    return flags.map((flag) => {
        const label = FLAG_LABELS[flag.id] || flag.id;
        const sample = flag.sample ? ` (${flag.sample})` : '';
        return `${label} ×${flag.count}${sample}`;
    }).join(', ');
}

function mesElement(mesId) {
    // В ST 1.12.x у сообщения нет id="messageN" — только атрибут mesid.
    return document.querySelector(`#chat .mes[mesid="${mesId}"]`);
}

function mesRoot(mesId) {
    return mesElement(mesId)?.querySelector('.mes_text') ?? null;
}

function collectTextNodes(root) {
    const nodes = [];
    if (!root) return nodes;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            const value = node.nodeValue;
            if (!value || !value.trim()) return NodeFilter.FILTER_REJECT;
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            if (parent.closest('code, pre, script, style, .std-hl, .std-bar')) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
        },
    });
    while (walker.nextNode()) nodes.push(walker.currentNode);
    return nodes;
}

function wrapFirstOccurrence(root, word, kind) {
    for (const node of collectTextNodes(root)) {
        const value = node.nodeValue;
        const index = value.indexOf(word);
        if (index === -1) continue;

        const span = document.createElement('span');
        span.className = `${HIGHLIGHT_CLASS} std-hl-${kind}`;
        span.textContent = word;
        span.dataset.stdWord = word;
        span.dataset.stdKind = kind;
        span.title = HIGHLIGHT_TITLES[kind] || 'Подозрительный фрагмент';

        const fragment = document.createDocumentFragment();
        if (index > 0) fragment.appendChild(document.createTextNode(value.slice(0, index)));
        fragment.appendChild(span);
        const tail = value.slice(index + word.length);
        if (tail) fragment.appendChild(document.createTextNode(tail));

        node.replaceWith(fragment);
        return true;
    }
    return false;
}

function clearHighlights(mesId) {
    const root = mesRoot(mesId);
    if (!root) return;
    for (const span of root.querySelectorAll(`.${HIGHLIGHT_CLASS}`)) {
        span.replaceWith(document.createTextNode(span.textContent));
    }
    root.normalize();
}

/**
 * Подсвечивает спорные места в отрендеренном сообщении.
 * @param {number} mesId
 */
function highlightRendered(mesId) {
    const settings = getSettings();
    if (!settings.enabled) return;
    const ctx = getContext();
    const message = ctx.chat?.[mesId];
    const root = mesRoot(mesId);
    if (!message || !root) return;

    clearHighlights(mesId);

    const meta = message.extra?.[MODULE_NAME];
    if (meta?.hidden) return;

    const marks = findHighlights(String(message.mes ?? ''), {
        flagLatin: settings.highlightLatin,
        ignore: settings.ignoreWords,
    }).filter((mark) => (mark.kind === 'foreign-script' ? settings.highlightExotic : true));

    for (const mark of marks) {
        let guard = 0;
        while (wrapFirstOccurrence(root, mark.text, mark.kind) && guard++ < 12) {
            // оборачиваем все вхождения
        }
    }
}

/* ------------------------------------------------------------------ */
/* Плашка под сообщением                                               */
/* ------------------------------------------------------------------ */

function renderBar(mesId) {
    const message = getContext().chat?.[mesId];
    const block = mesElement(mesId)?.querySelector('.mes_block');
    if (!message || !block) return;

    const meta = message.extra?.[MODULE_NAME];
    const existing = block.querySelector('.std-bar');
    if (existing) existing.remove();
    if (!meta || meta.hidden) return;

    const flags = (meta.flags || []).filter((flag) => flag.count > 0);
    const fixed = meta.fixed || 0;
    if (!flags.length && !fixed) return;

    const bar = document.createElement('div');
    bar.className = 'std-bar';

    const label = document.createElement('span');
    label.className = 'std-bar-label';
    const parts = [];
    if (flags.length) {
        parts.push(`спорное: ${formatFlags(flags)}`);
    }
    if (fixed) parts.push(`починено молча: ${fixed}`);
    label.textContent = `Текст-доктор — ${parts.join('; ')}`;
    bar.appendChild(label);

    if (flags.length) {
        bar.appendChild(makeBarButton('Перевести', () => runModelFix(mesId)));
        bar.appendChild(makeBarButton('Вычистить', () => runLocalStrip(mesId)));
    }
    bar.appendChild(makeBarButton('Скрыть', () => {
        if (message.extra?.[MODULE_NAME]) message.extra[MODULE_NAME].hidden = true;
        clearHighlights(mesId);
        bar.remove();
        persist();
    }));

    block.appendChild(bar);
}

function makeBarButton(text, onClick) {
    const button = document.createElement('button');
    button.className = 'std-bar-btn';
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        Promise.resolve(onClick()).catch((err) => {
            console.warn('ST Text Doctor:', err);
            toastr?.error?.(`Текст-доктор: ${err.message}`);
        });
    });
    return button;
}

async function runModelFix(mesId) {
    const message = getContext().chat?.[mesId];
    if (!message) return;
    const result = analyze(String(message.mes ?? ''), analyzeOptions());
    if (!result.fragments.length) {
        toastr?.info?.('Переводить нечего');
        return;
    }
    const changed = await fixFragmentsWithModel(mesId, result);
    if (message.extra?.[MODULE_NAME]) message.extra[MODULE_NAME].flags = [];
    pushLog({ id: mesId, kind: 'model', what: `фрагментов переписано: ${changed}` });
    await commitMessage(mesId);
}

async function runLocalStrip(mesId) {
    const message = getContext().chat?.[mesId];
    if (!message) return;
    const cleaned = removeFlagged(String(message.mes ?? ''));
    if (cleaned === message.mes) return;
    message.mes = cleaned;
    if (message.extra?.[MODULE_NAME]) message.extra[MODULE_NAME].flags = [];
    pushLog({ id: mesId, kind: 'strip', what: 'чужие вставки вырезаны' });
    await commitMessage(mesId);
}

/* ------------------------------------------------------------------ */
/* Попап по клику на слово                                             */
/* ------------------------------------------------------------------ */

let popup = null;

function closePopup() {
    if (popup) {
        popup.remove();
        popup = null;
    }
}

function openPopup(span, event) {
    closePopup();
    const mesId = Number(span.closest('.mes')?.getAttribute('mesid'));
    if (!Number.isFinite(mesId)) return;

    const word = span.dataset.stdWord || span.textContent;
    const kind = span.dataset.stdKind || 'latin-word';

    popup = document.createElement('div');
    popup.className = 'std-popup';

    const head = document.createElement('div');
    head.className = 'std-popup-head';
    head.textContent = word.length > 40 ? `${word.slice(0, 40)}…` : word;
    popup.appendChild(head);

    const actions = [
        ['Перевести', async () => {
            const settings = getSettings();
            const translated = await translateFragment(word, kind);
            if (!translated) throw new Error('модель вернула пусто');
            await replaceInMessage(mesId, word, translated);
            pushLog({ id: mesId, kind: 'translate', what: `${word} → ${translated.slice(0, 40)}` });
        }],
        ['Удалить', async () => {
            await replaceInMessage(mesId, word, '', { tidy: true });
            pushLog({ id: mesId, kind: 'delete', what: word.slice(0, 40) });
        }],
        ['Оставить', () => {
            const settings = getSettings();
            const key = word.toLowerCase();
            if (!settings.ignoreWords.includes(key)) {
                settings.ignoreWords.push(key);
                settings.ignoreWords = settings.ignoreWords.slice(-IGNORE_LIMIT);
            }
            persist();
            closePopup();
            clearHighlights(mesId);
            highlightRendered(mesId);
        }],
    ];

    for (const [label, handler] of actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'std-popup-btn';
        button.textContent = label;
        button.addEventListener('click', async (clickEvent) => {
            clickEvent.preventDefault();
            clickEvent.stopPropagation();
            button.disabled = true;
            try {
                await handler();
                closePopup();
            } catch (err) {
                console.warn('ST Text Doctor:', err);
                toastr?.error?.(`Текст-доктор: ${err.message || err}`);
                button.disabled = false;
            }
        });
        popup.appendChild(button);
    }

    document.body.appendChild(popup);
    const rect = span.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    let left = rect.left + window.scrollX;
    let top = rect.bottom + window.scrollY + 6;
    if (left + popupRect.width > window.innerWidth - 12) left = window.innerWidth - popupRect.width - 12;
    if (top + popupRect.height > window.innerHeight + window.scrollY) {
        top = rect.top + window.scrollY - popupRect.height - 6;
    }
    popup.style.left = `${Math.max(8, left)}px`;
    popup.style.top = `${Math.max(8, top)}px`;

    if (event) event.preventDefault();
}

/**
 * Заменить фрагмент в тексте сообщения.
 * @param {number} mesId
 * @param {string} from
 * @param {string} to
 * @param {{tidy?: boolean}} [options]
 */
async function replaceInMessage(mesId, from, to, options = {}) {
    const message = getContext().chat?.[mesId];
    if (!message) return;
    let text = String(message.mes ?? '');
    if (!text.includes(from)) return;
    text = text.split(from).join(to);
    if (options.tidy) {
        text = text
            .replace(/([ \t]){2,}/g, ' ')
            .replace(/[ \t]+([,.!?;:])/g, '$1')
            .replace(/([(\[«])[ \t]+/g, '$1');
    }
    message.mes = text;
    if (message.extra?.[MODULE_NAME]) message.extra[MODULE_NAME].flags = [];
    await commitMessage(mesId);
}

/* ------------------------------------------------------------------ */
/* Настройки: панель                                                   */
/* ------------------------------------------------------------------ */

function renderLog() {
    const box = document.getElementById('std_log');
    if (!box) return;
    const settings = getSettings();
    if (!settings.log.length) {
        box.textContent = 'Пока пусто';
        return;
    }
    box.innerHTML = '';
    for (const entry of settings.log.slice(0, 10)) {
        const line = document.createElement('div');
        line.className = 'std-log-line';
        const time = new Date(entry.t).toLocaleTimeString();
        line.textContent = `${time} · #${entry.id} · ${entry.kind} · ${entry.what || ''}`;
        box.appendChild(line);
    }
}

function fillProfiles() {
    const select = document.getElementById('std_profile');
    if (!select) return;
    const settings = getSettings();
    select.innerHTML = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '— текущее подключение чата —';
    select.appendChild(none);

    try {
        for (const profile of ConnectionManagerRequestService.getSupportedProfiles()) {
            const option = document.createElement('option');
            option.value = profile.id;
            option.textContent = profile.name;
            select.appendChild(option);
        }
    } catch (err) {
        console.warn('ST Text Doctor: profiles', err);
    }
    select.value = settings.profileId || '';
}

function bindUi() {
    const settings = getSettings();
    renderLog();
    fillProfiles();

    const bindCheck = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.checked = !!settings[key];
        el.addEventListener('change', () => {
            settings[key] = el.checked;
            persist();
        });
    };

    bindCheck('std_enabled', 'enabled');
    bindCheck('std_autofix', 'autoFix');
    bindCheck('std_latin', 'highlightLatin');
    bindCheck('std_exotic', 'highlightExotic');
    bindCheck('std_automodel', 'autoModel');

    const profile = document.getElementById('std_profile');
    profile?.addEventListener('change', () => {
        settings.profileId = profile.value;
        persist();
    });

    const lang = document.getElementById('std_lang');
    if (lang) {
        lang.value = settings.targetLang;
        lang.addEventListener('input', () => {
            settings.targetLang = String(lang.value || '').trim() || 'русский';
            persist();
        });
    }

    const tokens = document.getElementById('std_maxtokens');
    if (tokens) {
        tokens.value = String(settings.modelMaxTokens);
        tokens.addEventListener('input', () => {
            settings.modelMaxTokens = Math.max(120, Math.min(4000, Number(tokens.value) || 800));
            persist();
        });
    }

    const ignore = document.getElementById('std_ignore');
    if (ignore) {
        ignore.value = settings.ignoreWords.join(', ');
        ignore.addEventListener('change', () => {
            settings.ignoreWords = String(ignore.value || '')
                .split(',')
                .map((word) => word.trim().toLowerCase())
                .filter(Boolean)
                .slice(-IGNORE_LIMIT);
            persist();
        });
    }

    document.getElementById('std_run_last')?.addEventListener('click', () => {
        void runLastManual();
    });

    document.getElementById('std_run_recent')?.addEventListener('click', () => {
        void runRecentManual(5);
    });

    const quick = document.getElementById('std_quick');
    if (quick) {
        quick.value = settings.quickButton;
        quick.addEventListener('change', () => {
            settings.quickButton = QUICK_MODES.includes(quick.value) ? quick.value : 'inline';
            persist();
            applyQuickButton();
        });
    }

    document.getElementById('std_test_run')?.addEventListener('click', () => {
        const input = document.getElementById('std_test_input');
        const output = document.getElementById('std_test_out');
        if (!input || !output) return;
        const result = analyze(String(input.value || ''), analyzeOptions());
        const marks = findHighlights(result.text, { flagLatin: settings.highlightLatin, ignore: settings.ignoreWords });
        const lines = [];
        if (result.hits.length) {
            lines.push(`Почищено: ${result.hits.map((hit) => `${HIT_LABELS[hit.id] || hit.id} ×${hit.count}`).join(', ')}`);
        }
        if (marks.length) {
            lines.push(`Подсветка: ${marks.map((mark) => mark.text).join(', ')}`);
        }
        if (!lines.length) lines.push('Чисто, придраться не к чему.');
        lines.push('', result.text);
        output.textContent = lines.join('\n');
    });

    document.getElementById('std_clear_log')?.addEventListener('click', () => {
        settings.log = [];
        persist();
        renderLog();
    });
}

/* ------------------------------------------------------------------ */
/* Кнопка «проверить последний ответ»                                  */
/* ------------------------------------------------------------------ */

/**
 * Ручная проверка последнего ответа персонажа с человеческим отчётом.
 */
async function runLastManual() {
    try {
        const ctx = getContext();
        const id = findLastCharacterMessage(ctx.chat || []);
        if (id < 0) {
            toastr?.info?.('Нет ответа персонажа для проверки', 'Текст-доктор');
            return;
        }
        const summary = await processMessage(id, { manual: true });
        if (!summary) return;

        const parts = [];
        if (summary.hits.length) {
            parts.push('почищено: ' + summary.hits.map((hit) => `${HIT_LABELS[hit.id] || hit.id} ×${hit.count}`).join(', '));
        }
        if (summary.flags.length) {
            parts.push('найдено: ' + formatFlags(summary.flags));
        }
        if (!parts.length) parts.push('Чисто, придраться не к чему.');
        toastr?.info?.(parts.join('; '), 'Текст-доктор');

        mesElement(id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } catch (err) {
        console.warn('ST Text Doctor:', err);
        toastr?.error?.(`Текст-доктор: ${err.message || err}`, 'Текст-доктор');
    }
}

/** Ручная проверка конкретного сообщения (кнопка в его шапке). */
async function runMessageManual(mesId) {
    try {
        const summary = await processMessage(mesId, { manual: true });
        if (!summary) {
            toastr?.info?.('Это сообщение проверять не нужно', 'Текст-доктор');
            return;
        }
        const parts = [];
        if (summary.hits.length) {
            parts.push('почищено: ' + summary.hits.map((hit) => `${HIT_LABELS[hit.id] || hit.id} ×${hit.count}`).join(', '));
        }
        if (summary.flags.length) parts.push('найдено: ' + formatFlags(summary.flags));
        if (!parts.length) parts.push('Чисто, придраться не к чему.');
        toastr?.info?.(parts.join('; '), `Текст-доктор · #${mesId}`);
        mesElement(mesId)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } catch (err) {
        console.warn('ST Text Doctor:', err);
        toastr?.error?.(`Текст-доктор: ${err.message || err}`, 'Текст-доктор');
    }
}

/** Проверка нескольких последних ответов персонажа. */
async function runRecentManual(limit = 5) {
    try {
        const chat = getContext().chat || [];
        let checked = 0;
        let fixedTotal = 0;
        const found = [];
        const samples = [];
        for (let id = chat.length - 1; id >= 0 && checked < limit; id--) {
            const message = chat[id];
            if (!message || message.is_user || message.is_system) continue;
            if (!String(message.mes ?? '').trim()) continue;
            checked++;
            const summary = await processMessage(id, { manual: true });
            if (!summary) continue;
            fixedTotal += summary.fixed || 0;
            found.push(...summary.flags);
            for (const flag of summary.flags) {
                if (flag.sample) samples.push(flag.sample);
            }
        }
        if (!checked) {
            toastr?.info?.('Нет ответов персонажа для проверки', 'Текст-доктор');
            return;
        }
        const parts = [`проверено ответов: ${checked}`];
        if (found.length) parts.push('найдено: ' + formatFlags(found));
        if (samples.length) parts.push('слова: ' + [...new Set(samples)].slice(0, 8).join(', '));
        if (fixedTotal) parts.push(`починено молча: ${fixedTotal}`);
        if (!found.length && !fixedTotal) parts.push('чисто');
        toastr?.info?.(parts.join('; '), 'Текст-доктор');
    } catch (err) {
        console.warn('ST Text Doctor:', err);
        toastr?.error?.(`Текст-доктор: ${err.message || err}`, 'Текст-доктор');
    }
}

/* ------------------------------------------------------------------ */
/* Кнопка проверки у каждого сообщения                                 */
/* ------------------------------------------------------------------ */

const MES_CHECK_CLASS = 'std_mes_check';

function ensureMessageButtons() {
    const chat = document.getElementById('chat');
    if (!chat) return;
    for (const mes of chat.querySelectorAll('.mes')) {
        if (mes.querySelector(`.${MES_CHECK_CLASS}`)) continue;
        if (mes.getAttribute('is_user') === 'true' || mes.getAttribute('is_system') === 'true') continue;
        const buttons = mes.querySelector('.mes_buttons');
        if (!buttons) continue;
        const button = document.createElement('div');
        button.className = `mes_button ${MES_CHECK_CLASS} fa-solid fa-user-doctor`;
        button.title = 'Текст-доктор: проверить это сообщение';
        button.setAttribute('role', 'button');
        button.setAttribute('tabindex', '0');
        const extra = buttons.querySelector('.extraMesButtons');
        if (extra) buttons.insertBefore(button, extra);
        else buttons.appendChild(button);
    }
}

/**
 * Кнопка у кнопки отправки или плавающая — зависит от настройки quickButton.
 */
function applyQuickButton() {
    const settings = getSettings();
    const mode = QUICK_MODES.includes(settings.quickButton) ? settings.quickButton : 'inline';

    document.getElementById('std-quick-btn')?.remove();
    document.getElementById('std-float-btn')?.remove();
    if (mode === 'off') return;

    const button = document.createElement('div');
    button.className = 'std-quick-btn interactable';
    button.title = 'Текст-доктор: проверить последний ответ';
    button.setAttribute('role', 'button');
    button.setAttribute('tabindex', '0');
    button.innerHTML = '<i class="fa-solid fa-user-doctor"></i>';
    button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void runLastManual();
    });
    button.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            void runLastManual();
        }
    });

    if (mode === 'inline') {
        button.id = 'std-quick-btn';
        const right = document.getElementById('rightSendForm');
        if (right) {
            right.insertBefore(button, right.querySelector('#send_but') || null);
            return;
        }
    }

    button.id = 'std-float-btn';
    document.body.appendChild(button);
}

function findLastCharacterMessage(chat) {
    for (let i = chat.length - 1; i >= 0; i--) {
        if (!chat[i]?.is_user && !chat[i]?.is_system) return i;
    }
    return -1;
}

/* ------------------------------------------------------------------ */
/* Клики и события                                                     */
/* ------------------------------------------------------------------ */

document.addEventListener('click', (event) => {
    const checkButton = event.target.closest?.(`.${MES_CHECK_CLASS}`);
    if (checkButton) {
        event.preventDefault();
        event.stopPropagation();
        const mesId = Number(checkButton.closest('.mes')?.getAttribute('mesid'));
        if (Number.isFinite(mesId)) void runMessageManual(mesId);
        return;
    }
    const span = event.target.closest?.(`.${HIGHLIGHT_CLASS}`);
    if (span) {
        event.preventDefault();
        event.stopPropagation();
        openPopup(span, event);
        return;
    }
    if (popup && !event.target.closest?.('.std-popup')) closePopup();
}, true);

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePopup();
});

jQuery(async function () {
    try {
        const html = await getContext().renderExtensionTemplateAsync('third-party/st-text-doctor', 'settings');
        jQuery('#extensions_settings2').append(html);
        bindUi();
        applyQuickButton();

        const ctx = getContext();
        ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, (mesId) => {
            processMessage(mesId).catch((err) => console.warn('ST Text Doctor: processMessage', err));
        });
        ctx.eventSource.on(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, (mesId) => {
            setTimeout(() => {
                highlightRendered(mesId);
                renderBar(mesId);
                ensureMessageButtons();
            }, 40);
        });
        ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
            closePopup();
            setTimeout(ensureMessageButtons, 150);
        });
        ensureMessageButtons();

        console.log(`[ST Text Doctor] v${EXT_VERSION} загружен`);
    } catch (err) {
        console.error('ST Text Doctor: не загрузился', err);
    }
});

// Отладка из консоли
window.STTextDoctor = { analyze, findHighlights, removeFlagged, processMessage, getSettings, highlightRendered, renderBar, runRecentManual };
