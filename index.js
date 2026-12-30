/**
 * ST Text Doctor вЂ” СЃР°РЅРёС‚Р°СЂ РїРѕСЃР»РµРґРЅРµРіРѕ РѕС‚РІРµС‚Р°.
 *
 * Р§С‚Рѕ РґРµР»Р°РµС‚:
 *  1) Р›РѕРІРёС‚ РІ СЃРѕРѕР±С‰РµРЅРёРё РїРµСЂСЃРѕРЅР°Р¶Р° С‚РµС…РЅРёС‡РµСЃРєРёР№ РјСѓСЃРѕСЂ (СЃР»СѓР¶РµР±РЅС‹Рµ С‚РѕРєРµРЅС‹, mojibake,
 *     РЅРµРІРёРґРёРјРєРё, РїРѕР»РЅРѕС€РёСЂРёРЅРЅС‹Рµ СЃРёРјРІРѕР»С‹) Рё РјРѕР»С‡Р° РїСЂР°РІРёС‚ РµРіРѕ вЂ” РґРѕ СЃРѕС…СЂР°РЅРµРЅРёСЏ РІ РёСЃС‚РѕСЂРёСЋ,
 *     С‡С‚РѕР±С‹ РјСѓСЃРѕСЂ РЅРµ СѓС…РѕРґРёР» РІ РєРѕРЅС‚РµРєСЃС‚ РјРѕРґРµР»Рё.
 *  2) РџРѕРґСЃРІРµС‡РёРІР°РµС‚ СЃРїРѕСЂРЅРѕРµ вЂ” РёРµСЂРѕРіР»РёС„С‹ Рё Р»Р°С‚РёРЅСЃРєРёРµ СЃР»РѕРІР° РІРЅСѓС‚СЂРё СЂСѓСЃСЃРєРѕР№ СЂРµС‡Рё вЂ”
 *     Рё РґР°С‘С‚ РїРѕ РєР»РёРєСѓ: РџРµСЂРµРІРµСЃС‚Рё / РЈРґР°Р»РёС‚СЊ / РћСЃС‚Р°РІРёС‚СЊ (РІ СЃРїРёСЃРѕРє РёСЃРєР»СЋС‡РµРЅРёР№).
 *  3) РЈРјРµРµС‚ РїСЂРѕРіРЅР°С‚СЊ С„Р»Р°РіРё С‡РµСЂРµР· РѕС‚РґРµР»СЊРЅС‹Р№ connection profile Рё РІРєР»РµРёС‚СЊ РїРµСЂРµРІРѕРґ.
 *
 * РўРµС…РЅРёС‡РµСЃРєРёРµ Р·РѕРЅС‹ (РєРѕРґ, html-С‚РµРіРё, {{РјР°РєСЂРѕСЃС‹}}, [IMG:вЂ¦], СЃСЃС‹Р»РєРё, СЃР»СЌС€-РєРѕРјР°РЅРґС‹)
 * РЅРµ С‚СЂРѕРіР°СЋС‚СЃСЏ РІРѕРѕР±С‰Рµ вЂ” СЌС‚Рѕ РґРµР»Р°РµС‚ cleaner.js.
 */

import { extension_settings, getContext } from '../../../extensions.js';
import { saveChatDebounced, saveChat, saveSettingsDebounced, updateMessageBlock, generateQuietPrompt } from '../../../../script.js';
import { ConnectionManagerRequestService } from '../../shared.js';
import { analyze, findHighlights, removeFlagged, HIT_LABELS, FLAG_LABELS } from './cleaner.js';

const MODULE_NAME = 'st-text-doctor';
const EXT_VERSION = '0.2.1';
const LOG_LIMIT = 20;
const IGNORE_LIMIT = 300;

const defaultSettings = Object.freeze({
    enabled: true,
    autoFix: true,
    highlightLatin: true,
    highlightExotic: true,
    autoModel: false,
    profileId: '',
    targetLang: 'СЂСѓСЃСЃРєРёР№',
    modelMaxTokens: 800,
    quickButton: 'inline',
    ignoreWords: [],
    log: [],
});

const QUICK_MODES = ['inline', 'float', 'off'];

/* ------------------------------------------------------------------ */
/* РќР°СЃС‚СЂРѕР№РєРё                                                           */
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
        console.warn('ST Text Doctor: РЅРµ СѓРґР°Р»РѕСЃСЊ СЃРѕС…СЂР°РЅРёС‚СЊ РЅР°СЃС‚СЂРѕР№РєРё', err);
    }
}

function pushLog(entry) {
    const settings = getSettings();
    settings.log.unshift({ t: Date.now(), ...entry });
    settings.log = settings.log.slice(0, LOG_LIMIT);
    renderLog();
}

/* ------------------------------------------------------------------ */
/* РњРѕРґРµР»СЊ                                                              */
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

    // Р—Р°РїР°СЃРЅРѕР№ РїСѓС‚СЊ: С‚РµРєСѓС‰РµРµ РїРѕРґРєР»СЋС‡РµРЅРёРµ С‡Р°С‚Р°, С‚РёС…Р°СЏ РіРµРЅРµСЂР°С†РёСЏ.
    const flat = `${systemPrompt}\n\n${userPrompt}`;
    const text = await generateQuietPrompt(flat, false, false, null, null, maxTokens);
    return String(text ?? '').trim();
}

function unwrapAnswer(raw) {
    let text = String(raw ?? '').trim();
    text = text.replace(/^```[a-z]*\s*/i, '').replace(/```$/i, '').trim();
    // РјРѕРґРµР»СЊ Р»СЋР±РёС‚ РѕР±СЂР°РјР»СЏС‚СЊ РѕС‚РІРµС‚ РєР°РІС‹С‡РєР°РјРё
    const quoted = text.match(/^[В«"']([\s\S]*)[В»"']$/);
    if (quoted) text = quoted[1].trim();
    return text;
}

const TRANSLATE_SYSTEM = `РўС‹ РїРµСЂРµРІРѕРґС‡РёРє РІРЅСѓС‚СЂРё СЂРѕР»РµРІРѕР№ РёРіСЂС‹. РўРµР±Рµ РґР°СЋС‚ С„СЂР°РіРјРµРЅС‚ С‡СѓР¶РѕРіРѕ С‚РµРєСЃС‚Р°, РїРѕРїР°РІС€РёР№ РІ СЂСѓСЃСЃРєРёР№ РѕС‚РІРµС‚ РїРµСЂСЃРѕРЅР°Р¶Р°.
Р’РµСЂРЅРё РўРћР›Р¬РљРћ РїРµСЂРµРІРѕРґ РЅР° С†РµР»РµРІРѕР№ СЏР·С‹Рє, Р±РµР· РєР°РІС‹С‡РµРє, РїРѕСЏСЃРЅРµРЅРёР№ Рё markdown.
РЎРѕС…СЂР°РЅРё СЃРјС‹СЃР», СЃС‚РёР»СЊ Рё СЂРµРіРёСЃС‚СЂ. Р•СЃР»Рё СЌС‚Рѕ РёРјСЏ СЃРѕР±СЃС‚РІРµРЅРЅРѕРµ РёР»Рё С‚РµСЂРјРёРЅ Р±РµР· РїРµСЂРµРІРѕРґР° вЂ” РІРµСЂРЅРё РµРіРѕ РєР°Рє РµСЃС‚СЊ.
Р•СЃР»Рё С„СЂР°РіРјРµРЅС‚ СѓР¶Рµ РЅР° С†РµР»РµРІРѕРј СЏР·С‹РєРµ вЂ” РІРµСЂРЅРё РµРіРѕ Р±РµР· РёР·РјРµРЅРµРЅРёР№.`;

const MESSAGE_SYSTEM = `РўС‹ вЂ” СЂРµРґР°РєС‚РѕСЂ С…СѓРґРѕР¶РµСЃС‚РІРµРЅРЅРѕРіРѕ С‚РµРєСЃС‚Р° РІ СЂРѕР»РµРІРѕР№ РёРіСЂРµ. РўРµР±Рµ РґР°СЋС‚ JSON-РѕР±СЉРµРєС‚ СЃ С„СЂР°РіРјРµРЅС‚Р°РјРё РѕС‚РІРµС‚Р° РїРµСЂСЃРѕРЅР°Р¶Р°.
Р’Рѕ С„СЂР°РіРјРµРЅС‚Р°С… РјРѕРіСѓС‚ Р±С‹С‚СЊ РІСЃС‚Р°РІРєРё РЅР° РґСЂСѓРіРёС… СЏР·С‹РєР°С… (РєРёС‚Р°Р№СЃРєРёР№, Р°РЅРіР»РёР№СЃРєРёР№, РєРѕСЂРµР№СЃРєРёР№ Рё С‚.Рї.), Р±РёС‚С‹Рµ СЃРёРјРІРѕР»С‹ Рё РјСѓСЃРѕСЂ.
РџРµСЂРµРїРёС€Рё РєР°Р¶РґС‹Р№ С„СЂР°РіРјРµРЅС‚ РЅРѕСЂРјР°Р»СЊРЅС‹Рј С†РµР»РµРІС‹Рј СЏР·С‹РєРѕРј: С‡СѓР¶РёРµ СЃР»РѕРІР° РїРµСЂРµРІРµРґРё РїРѕ СЃРјС‹СЃР»Сѓ, РјСѓСЃРѕСЂ СѓР±РµСЂРё.
РЎРѕС…СЂР°РЅРё СЃРјС‹СЃР», СЃС‚РёР»СЊ, РёРјРµРЅР°, СЂР°Р·РјРµС‚РєСѓ Рё РґР»РёРЅСѓ. РќРёС‡РµРіРѕ РЅРµ РґРѕР±Р°РІР»СЏР№ РѕС‚ СЃРµР±СЏ.
Р’РµСЂРЅРё СЃС‚СЂРѕРіРѕ JSON-РѕР±СЉРµРєС‚ СЃ С‚РµРјРё Р¶Рµ РєР»СЋС‡Р°РјРё: {"1": "РіРѕС‚РѕРІС‹Р№ С„СЂР°РіРјРµРЅС‚", "2": "..."}. Р‘РµР· markdown Рё РїРѕСЏСЃРЅРµРЅРёР№.`;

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

/** РџРµСЂРµРІРѕРґ РѕРґРЅРѕРіРѕ СЃР»РѕРІР°/С„СЂР°РіРјРµРЅС‚Р°. */
async function translateFragment(fragment, kind) {
    const settings = getSettings();
    const system = `${TRANSLATE_SYSTEM}\nР¦РµР»РµРІРѕР№ СЏР·С‹Рє: ${settings.targetLang}.`;
    const hint = kind === 'latin-word'
        ? `Р¤СЂР°РіРјРµРЅС‚ вЂ” РѕС‚РґРµР»СЊРЅРѕРµ СЃР»РѕРІРѕ РёР»Рё РёРјСЏ РёР· Р»Р°С‚РёРЅРёС†С‹.`
        : `Р¤СЂР°РіРјРµРЅС‚ вЂ” РІСЃС‚Р°РІРєР° РЅР° РґСЂСѓРіРѕР№ РїРёСЃСЊРјРµРЅРЅРѕСЃС‚Рё.`;
    const raw = await askModel(system, `${hint}\nР¤СЂР°РіРјРµРЅС‚: ${fragment}`, Math.min(settings.modelMaxTokens, 300));
    return unwrapAnswer(raw);
}

/** РџСЂРѕРіРѕРЅ С„Р»Р°РіРѕРІ СЃРѕРѕР±С‰РµРЅРёСЏ С‡РµСЂРµР· РјРѕРґРµР»СЊ Рё РІРєР»РµР№РєР° СЂРµР·СѓР»СЊС‚Р°С‚Р°. */
async function fixFragmentsWithModel(mesId, result) {
    const fragments = result.fragments || [];
    if (!fragments.length) return 0;

    const settings = getSettings();
    const payload = {};
    fragments.forEach((fragment, index) => { payload[String(index + 1)] = fragment; });

    const system = `${MESSAGE_SYSTEM}\nР¦РµР»РµРІРѕР№ СЏР·С‹Рє: ${settings.targetLang}.`;
    const raw = await askModel(system, JSON.stringify(payload), settings.modelMaxTokens);
    const parsed = parseJsonObject(raw);
    if (!parsed) throw new Error('РјРѕРґРµР»СЊ РІРµСЂРЅСѓР»Р° РЅРµ JSON');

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
/* Р Р°Р±РѕС‚Р° СЃ СЃРѕРѕР±С‰РµРЅРёРµРј                                                 */
/* ------------------------------------------------------------------ */

async function commitMessage(mesId) {
    const ctx = getContext();
    const message = ctx.chat?.[mesId];
    if (!message) return;
    try {
        await saveChat({ mesId });
    } catch (err) {
        console.warn('ST Text Doctor: saveChat РЅРµ СЃСЂР°Р±РѕС‚Р°Р», РѕС‚Р»РѕР¶РµРЅРЅРѕРµ СЃРѕС…СЂР°РЅРµРЅРёРµ', err);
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
 * РћСЃРЅРѕРІРЅРѕР№ РїСЂРѕС…РѕРґ РїРѕ СЃРѕРѕР±С‰РµРЅРёСЋ.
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
            what: result.hits.map((hit) => `${HIT_LABELS[hit.id] || hit.id} Г—${hit.count}`).join(', '),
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
                pushLog({ id: mesId, kind: 'model', what: `С„СЂР°РіРјРµРЅС‚РѕРІ РїРµСЂРµРїРёСЃР°РЅРѕ: ${changed}` });
                await commitMessage(mesId);
            }
        } catch (err) {
            console.warn('ST Text Doctor: РјРѕРґРµР»СЊ РЅРµ СЃРїСЂР°РІРёР»Р°СЃСЊ', err);
        }
    }

    if (manual && flags.length) {
        pushLog({
            id: mesId,
            kind: 'check',
            what: flags.map((flag) => `${FLAG_LABELS[flag.id] || flag.id} Г—${flag.count}`).join(', '),
        });
    }

    highlightRendered(mesId);
    renderBar(mesId);

    return { flags, fixed: fixedNow, hits: result.hits };
}

/* ------------------------------------------------------------------ */
/* РџРѕРґСЃРІРµС‚РєР°                                                           */
/* ------------------------------------------------------------------ */

const HIGHLIGHT_CLASS = 'std-hl';

function mesElement(mesId) {
    // Р’ ST 1.12.x Сѓ СЃРѕРѕР±С‰РµРЅРёСЏ РЅРµС‚ id="messageN" вЂ” С‚РѕР»СЊРєРѕ Р°С‚СЂРёР±СѓС‚ mesid.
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
        span.title = kind === 'latin-word' ? 'Р›Р°С‚РёРЅСЃРєРѕРµ СЃР»РѕРІРѕ РІ СЂСѓСЃСЃРєРѕРј С‚РµРєСЃС‚Рµ' : 'Р§СѓР¶Р°СЏ РїРёСЃСЊРјРµРЅРЅРѕСЃС‚СЊ';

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
 * РџРѕРґСЃРІРµС‡РёРІР°РµС‚ СЃРїРѕСЂРЅС‹Рµ РјРµСЃС‚Р° РІ РѕС‚СЂРµРЅРґРµСЂРµРЅРЅРѕРј СЃРѕРѕР±С‰РµРЅРёРё.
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
            // РѕР±РѕСЂР°С‡РёРІР°РµРј РІСЃРµ РІС…РѕР¶РґРµРЅРёСЏ
        }
    }
}

/* ------------------------------------------------------------------ */
/* РџР»Р°С€РєР° РїРѕРґ СЃРѕРѕР±С‰РµРЅРёРµРј                                               */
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
        parts.push(`СЃРїРѕСЂРЅРѕРµ: ${flags.map((flag) => `${FLAG_LABELS[flag.id] || flag.id} Г—${flag.count}`).join(', ')}`);
    }
    if (fixed) parts.push(`РїРѕС‡РёРЅРµРЅРѕ РјРѕР»С‡Р°: ${fixed}`);
    label.textContent = `РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ вЂ” ${parts.join('; ')}`;
    bar.appendChild(label);

    if (flags.length) {
        bar.appendChild(makeBarButton('РџРµСЂРµРІРµСЃС‚Рё', () => runModelFix(mesId)));
        bar.appendChild(makeBarButton('Р’С‹С‡РёСЃС‚РёС‚СЊ', () => runLocalStrip(mesId)));
    }
    bar.appendChild(makeBarButton('РЎРєСЂС‹С‚СЊ', () => {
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
            toastr?.error?.(`РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ: ${err.message}`);
        });
    });
    return button;
}

async function runModelFix(mesId) {
    const message = getContext().chat?.[mesId];
    if (!message) return;
    const result = analyze(String(message.mes ?? ''), analyzeOptions());
    if (!result.fragments.length) {
        toastr?.info?.('РџРµСЂРµРІРѕРґРёС‚СЊ РЅРµС‡РµРіРѕ');
        return;
    }
    const changed = await fixFragmentsWithModel(mesId, result);
    if (message.extra?.[MODULE_NAME]) message.extra[MODULE_NAME].flags = [];
    pushLog({ id: mesId, kind: 'model', what: `С„СЂР°РіРјРµРЅС‚РѕРІ РїРµСЂРµРїРёСЃР°РЅРѕ: ${changed}` });
    await commitMessage(mesId);
}

async function runLocalStrip(mesId) {
    const message = getContext().chat?.[mesId];
    if (!message) return;
    const cleaned = removeFlagged(String(message.mes ?? ''));
    if (cleaned === message.mes) return;
    message.mes = cleaned;
    if (message.extra?.[MODULE_NAME]) message.extra[MODULE_NAME].flags = [];
    pushLog({ id: mesId, kind: 'strip', what: 'С‡СѓР¶РёРµ РІСЃС‚Р°РІРєРё РІС‹СЂРµР·Р°РЅС‹' });
    await commitMessage(mesId);
}

/* ------------------------------------------------------------------ */
/* РџРѕРїР°Рї РїРѕ РєР»РёРєСѓ РЅР° СЃР»РѕРІРѕ                                             */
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
    head.textContent = word.length > 40 ? `${word.slice(0, 40)}вЂ¦` : word;
    popup.appendChild(head);

    const actions = [
        ['РџРµСЂРµРІРµСЃС‚Рё', async () => {
            const settings = getSettings();
            const translated = await translateFragment(word, kind);
            if (!translated) throw new Error('РјРѕРґРµР»СЊ РІРµСЂРЅСѓР»Р° РїСѓСЃС‚Рѕ');
            await replaceInMessage(mesId, word, translated);
            pushLog({ id: mesId, kind: 'translate', what: `${word} в†’ ${translated.slice(0, 40)}` });
        }],
        ['РЈРґР°Р»РёС‚СЊ', async () => {
            await replaceInMessage(mesId, word, '', { tidy: true });
            pushLog({ id: mesId, kind: 'delete', what: word.slice(0, 40) });
        }],
        ['РћСЃС‚Р°РІРёС‚СЊ', () => {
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
                toastr?.error?.(`РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ: ${err.message || err}`);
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
 * Р—Р°РјРµРЅРёС‚СЊ С„СЂР°РіРјРµРЅС‚ РІ С‚РµРєСЃС‚Рµ СЃРѕРѕР±С‰РµРЅРёСЏ.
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
            .replace(/([(\[В«])[ \t]+/g, '$1');
    }
    message.mes = text;
    if (message.extra?.[MODULE_NAME]) message.extra[MODULE_NAME].flags = [];
    await commitMessage(mesId);
}

/* ------------------------------------------------------------------ */
/* РќР°СЃС‚СЂРѕР№РєРё: РїР°РЅРµР»СЊ                                                   */
/* ------------------------------------------------------------------ */

function renderLog() {
    const box = document.getElementById('std_log');
    if (!box) return;
    const settings = getSettings();
    if (!settings.log.length) {
        box.textContent = 'РџРѕРєР° РїСѓСЃС‚Рѕ';
        return;
    }
    box.innerHTML = '';
    for (const entry of settings.log.slice(0, 10)) {
        const line = document.createElement('div');
        line.className = 'std-log-line';
        const time = new Date(entry.t).toLocaleTimeString();
        line.textContent = `${time} В· #${entry.id} В· ${entry.kind} В· ${entry.what || ''}`;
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
    none.textContent = 'вЂ” С‚РµРєСѓС‰РµРµ РїРѕРґРєР»СЋС‡РµРЅРёРµ С‡Р°С‚Р° вЂ”';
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
            settings.targetLang = String(lang.value || '').trim() || 'СЂСѓСЃСЃРєРёР№';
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
            lines.push(`РџРѕС‡РёС‰РµРЅРѕ: ${result.hits.map((hit) => `${HIT_LABELS[hit.id] || hit.id} Г—${hit.count}`).join(', ')}`);
        }
        if (marks.length) {
            lines.push(`РџРѕРґСЃРІРµС‚РєР°: ${marks.map((mark) => mark.text).join(', ')}`);
        }
        if (!lines.length) lines.push('Р§РёСЃС‚Рѕ, РїСЂРёРґСЂР°С‚СЊСЃСЏ РЅРµ Рє С‡РµРјСѓ.');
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
/* РљРЅРѕРїРєР° В«РїСЂРѕРІРµСЂРёС‚СЊ РїРѕСЃР»РµРґРЅРёР№ РѕС‚РІРµС‚В»                                  */
/* ------------------------------------------------------------------ */

/**
 * Р СѓС‡РЅР°СЏ РїСЂРѕРІРµСЂРєР° РїРѕСЃР»РµРґРЅРµРіРѕ РѕС‚РІРµС‚Р° РїРµСЂСЃРѕРЅР°Р¶Р° СЃ С‡РµР»РѕРІРµС‡РµСЃРєРёРј РѕС‚С‡С‘С‚РѕРј.
 */
async function runLastManual() {
    try {
        const ctx = getContext();
        const id = findLastCharacterMessage(ctx.chat || []);
        if (id < 0) {
            toastr?.info?.('РќРµС‚ РѕС‚РІРµС‚Р° РїРµСЂСЃРѕРЅР°Р¶Р° РґР»СЏ РїСЂРѕРІРµСЂРєРё', 'РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ');
            return;
        }
        const summary = await processMessage(id, { manual: true });
        if (!summary) return;

        const parts = [];
        if (summary.hits.length) {
            parts.push('РїРѕС‡РёС‰РµРЅРѕ: ' + summary.hits.map((hit) => `${HIT_LABELS[hit.id] || hit.id} Г—${hit.count}`).join(', '));
        }
        if (summary.flags.length) {
            parts.push('РЅР°Р№РґРµРЅРѕ: ' + summary.flags.map((flag) => `${FLAG_LABELS[flag.id] || flag.id} Г—${flag.count}`).join(', '));
        }
        if (!parts.length) parts.push('Р§РёСЃС‚Рѕ, РїСЂРёРґСЂР°С‚СЊСЃСЏ РЅРµ Рє С‡РµРјСѓ.');
        toastr?.info?.(parts.join('; '), 'РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ');

        mesElement(id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } catch (err) {
        console.warn('ST Text Doctor:', err);
        toastr?.error?.(`РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ: ${err.message || err}`, 'РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ');
    }
}

/**
 * РљРЅРѕРїРєР° Сѓ РєРЅРѕРїРєРё РѕС‚РїСЂР°РІРєРё РёР»Рё РїР»Р°РІР°СЋС‰Р°СЏ вЂ” Р·Р°РІРёСЃРёС‚ РѕС‚ РЅР°СЃС‚СЂРѕР№РєРё quickButton.
 */
function applyQuickButton() {
    const settings = getSettings();
    const mode = QUICK_MODES.includes(settings.quickButton) ? settings.quickButton : 'inline';

    document.getElementById('std-quick-btn')?.remove();
    document.getElementById('std-float-btn')?.remove();
    if (mode === 'off') return;

    const button = document.createElement('div');
    button.className = 'std-quick-btn interactable';
    button.title = 'РўРµРєСЃС‚-РґРѕРєС‚РѕСЂ: РїСЂРѕРІРµСЂРёС‚СЊ РїРѕСЃР»РµРґРЅРёР№ РѕС‚РІРµС‚';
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
/* РљР»РёРєРё Рё СЃРѕР±С‹С‚РёСЏ                                                     */
/* ------------------------------------------------------------------ */

document.addEventListener('click', (event) => {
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
            }, 40);
        });
        ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
            closePopup();
        });

        console.log(`[ST Text Doctor] v${EXT_VERSION} Р·Р°РіСЂСѓР¶РµРЅ`);
    } catch (err) {
        console.error('ST Text Doctor: РЅРµ Р·Р°РіСЂСѓР·РёР»СЃСЏ', err);
    }
});

// РћС‚Р»Р°РґРєР° РёР· РєРѕРЅСЃРѕР»Рё
window.STTextDoctor = { analyze, findHighlights, removeFlagged, processMessage, getSettings, highlightRendered, renderBar };
