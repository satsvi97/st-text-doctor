/**
 * ST Text Doctor — чистая логика чистки текста.
 *
 * Здесь нет ни DOM, ни API SillyTavern, поэтому файл тестируется в голом node.
 *
 * Идея: текст режется на «зоны». Защищённые зоны (код, html-теги, макросы, ссылки,
 * слэш-команды) возвращаются байт-в-байт. Чистится только живая проза.
 *
 * Внутри прозы два уровня:
 *   auto — стопроцентный мусор (служебные токены, mojibake, невидимки, fullwidth),
 *          правится молча;
 *   flag — спорное (иероглифы, чужие слова, битые фрагменты), отдаётся на решение
 *          человеку или модели.
 */

/* ------------------------------------------------------------------ */
/* Защищённые зоны                                                     */
/* ------------------------------------------------------------------ */

const PROTECTED_SOURCES = [
    /```[\s\S]*?```/,                 // блок кода
    /~~~[\s\S]*?~~~/,                 // блок кода (tilde)
    /`[^`\n]+`/,                      // инлайн-код
    /<!--[\s\S]*?-->/,                // html-комментарий
    // html-тег, кроме <s> и </s>: это служебные токены некоторых моделей
    /<(?!\/?s(?:\s|>))\/?[A-Za-z][A-Za-z0-9:-]*(?:\s(?:[^<>"'`]|"[^"]*"|'[^']*')*)?\/?>/,
    /\{\{[\s\S]*?\}\}/,               // макрос {{char}}
    /!\[[^\]\n]*\]\([^)\n]*\)/,       // картинка markdown
    /\[[^\]\n]*\]\([^)\n]*\)/,        // ссылка markdown
    /\[IMG:[^\]\n]*\]/i,              // инлайн-картинка ST
    /\[(?:BR|HR)\]/i,                 // разрыв строки ST
    /\b(?:https?|ftp):\/\/[^\s<>"'`]+/i,
    /^[ \t]*\/[a-z][\w-]*(?:[ \t][^\n]{0,200})?$/m, // слэш-команда на отдельной строке
];

const COMBINED = new RegExp(PROTECTED_SOURCES.map((r) => r.source).join('|'), 'gim');

/**
 * Режет текст на зоны: защищённые и обычные.
 * @param {string} text
 * @returns {{text: string, protect: boolean}[]}
 */
export function splitSegments(text) {
    const source = String(text ?? '');
    const segments = [];
    let last = 0;

    for (const match of source.matchAll(COMBINED)) {
        const start = match.index;
        const end = start + match[0].length;

        if (start > last) {
            segments.push({ text: source.slice(last, start), protect: false });
        }
        segments.push({ text: match[0], protect: true });
        last = end;
    }

    if (last < source.length) {
        segments.push({ text: source.slice(last), protect: false });
    }

    return segments;
}

/* ------------------------------------------------------------------ */
/* Наборы символов                                                     */
/* ------------------------------------------------------------------ */

const INVISIBLE = /[\u200B-\u200F\u2060-\u2064\u202A-\u202E\u2066-\u2069\uFEFF\u00AD\u180E]/g;
const CONTROL_RES = [
    /<\|[^|<>]{0,40}\|>/g,            // <|im_end|>, <|endoftext|>, <|begin_of_box|>
    /<\/?s>/g,
    /\[INST\]|\[\/INST\]/g,
    /<<?\/?SYS>>?/g,
    /\\u2581/g,                       // sentencepiece-маркер в виде escape
];
const ESCAPE_RE = /\\u([0-9a-fA-F]{4})/g;
const FFFD = /\uFFFD/g;

// Символы, которые GLM и родня подсовывают в русский текст.
// Не фиксированные диапазоны, а правило: чужая буква — любая, что не латиница,
// не кириллица и не ASCII-цифра. Так ловятся и арабица, и её presentation forms
// (U+FB50–FEFF), и комбинируемые знаки, и арабско-индийские цифры.
const ALLOWED_LATIN_OR_CYR = /[\u0000-\u007F\u00C0-\u024F\u0400-\u052F]/;
const LETTER_MARK_NUMBER = /[\p{L}\p{M}\p{N}]/u;
const VARIATION_SELECTOR = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;

/**
 * «Чужая» буква: буква/знак/цифра вне латиницы и кириллицы.
 * @param {string} ch один кодпоинт
 */
export function isExoticChar(ch) {
    if (!ch) return false;
    if (ALLOWED_LATIN_OR_CYR.test(ch)) return false;
    if (VARIATION_SELECTOR.test(ch)) return false;
    return LETTER_MARK_NUMBER.test(ch);
}

/**
 * @param {string} text
 * @returns {{text: string, start: number, end: number}[]}
 */
export function exoticRuns(text) {
    const source = String(text ?? '');
    const runs = [];
    let start = -1;
    let end = -1;
    let index = 0;
    for (const ch of source) {
        if (isExoticChar(ch)) {
            if (start === -1) start = index;
            end = index + ch.length;
        } else if (start !== -1) {
            runs.push({ text: source.slice(start, end), start, end });
            start = -1;
        }
        index += ch.length;
    }
    if (start !== -1) runs.push({ text: source.slice(start, end), start, end });
    return runs;
}

/**
 * @param {string} text
 * @param {string} [replacement]
 * @returns {string}
 */
export function stripExotic(text, replacement = '') {
    const source = String(text ?? '');
    const runs = exoticRuns(source);
    if (!runs.length) return source;
    let out = '';
    let last = 0;
    for (const run of runs) {
        out += source.slice(last, run.start) + replacement;
        last = run.end;
    }
    return out + source.slice(last);
}

/**
 * @param {string} text
 * @returns {number}
 */
export function countExotic(text) {
    let count = 0;
    for (const ch of String(text ?? '')) {
        if (isExoticChar(ch)) count++;
    }
    return count;
}

const CYR = /[\u0400-\u04FF]/g;
const LATIN = /[A-Za-z]/g;

const WORD_TOKEN_RE = /[\p{L}\p{M}]+/gu;
const HAS_LATIN_SCRIPT = /\p{Script=Latin}/u;
const HAS_CYRILLIC_SCRIPT = /\p{Script=Cyrillic}/u;
const LATIN_WORD_RE = /\b[A-Za-z][A-Za-z'-]{1,}\b/g;

/**
 * Слова со смешанной латиницей и кириллицей внутри одного слова: «Onацу», «пРивет».
 * Это всегда технический артефакт, даже если латинская часть короткая.
 * @param {string} text
 * @returns {string[]}
 */
export function mixedScriptWords(text) {
    const source = String(text ?? '');
    const out = [];
    for (const match of source.matchAll(WORD_TOKEN_RE)) {
        const word = match[0];
        if (HAS_LATIN_SCRIPT.test(word) && HAS_CYRILLIC_SCRIPT.test(word)) out.push(word);
    }
    return out;
}

function stripMixedWords(text, mixed) {
    let out = String(text ?? '');
    for (const word of mixed) out = out.split(word).join(' ');
    return out;
}

const FULLWIDTH_CHARS = {
    '\uFF0C': ',', '\uFF0E': '.', '\uFF01': '!', '\uFF1F': '?', '\uFF1A': ':',
    '\uFF1B': ';', '\uFF08': '(', '\uFF09': ')', '\uFF3B': '[', '\uFF3D': ']',
    '\u3010': '[', '\u3011': ']', '\u300C': '«', '\u300D': '»', '\u300E': '«',
    '\u300F': '»', '\u3001': ',', '\u3002': '.', '\uFF5E': '~', '\uFF03': '#',
    '\uFF05': '%', '\uFF06': '&', '\uFF0A': '*', '\uFF0B': '+', '\uFF0D': '-',
    '\uFF1D': '=', '\uFF0F': '/', '\uFF3C': '\\', '\uFF5C': '|', '\u3000': ' ',
    '\u2018': "'", '\u2019': "'", '\u201C': '"', '\u201D': '"', '\uFF40': '`',
    '\uFF04': '$', '\uFF20': '@', '\uFF5B': '{', '\uFF5D': '}', '\uFF1E': '>',
    '\uFF1C': '<',
};

// Классический mojibake: UTF-8, прочитанный как cp1252
const MOJIBAKE_TABLE = [
    ['â€™', "'"], ['â€˜', "'"], ['â€œ', '"'], ['â€\u009D', '"'], ['â€“', '—'],
    ['â€”', '—'], ['â€¦', '…'], ['â€“', '–'], ['Â ', ' '], ['Â', ''], ['â€‹', ''],
];

const QUOTE_FIX = [
    [/\u00AB\s+/g, '«'], [/\s+\u00BB/g, '»'],
];

const PREFIX_NOISE = /^(?:[ \t]*(?:assistant|assistant:|char|ai|response|answer|ответ|ответ ассистента|ассистент)[ \t]*[:\uFF1A][ \t]*)+/i;

/* ------------------------------------------------------------------ */
/* Вспомогательное                                                     */
/* ------------------------------------------------------------------ */

function bytesToUtf8(bytes) {
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return text.includes('\uFFFD') ? null : text;
    } catch {
        return null;
    }
}

function countOf(text, re) {
    const m = String(text).match(re);
    return m ? m.length : 0;
}

function tidySpaces(text) {
    return text
        .replace(/(?<=[^\s\n])[ \t]{2,}(?=[^\s\n])/g, ' ')
        .replace(/[ \t]+([,.!?;:)\]»])/g, '$1')
        .replace(/([(\[«])[ \t]+/g, '$1');
}

function pushHit(hits, id, count, sample) {
    if (!count) return;
    const existing = hits.find((h) => h.id === id);
    if (existing) {
        existing.count += count;
        if (!existing.sample && sample) existing.sample = sample;
        return;
    }
    hits.push({ id, count, sample: String(sample ?? '').slice(0, 60) });
}

function mergeHits(target, source) {
    for (const hit of source) pushHit(target, hit.id, hit.count, hit.sample);
}

/** UTF-8, прочитанный как latin1 — частый случай полного mojibake. */
function repairLatin1Mojibake(text) {
    if (!/[\u00C0-\u00FF]/.test(text)) return null;
    if (/[^\u0000-\u00FF]/.test(text)) return null;
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    const decoded = bytesToUtf8(bytes);
    if (!decoded) return null;
    const before = countOf(text, CYR);
    const after = countOf(decoded, CYR);
    return after > before ? decoded : null;
}

/**
 * Таблица «символ → байт windows-1251». Нужна для двойной кодировки:
 * UTF-8 прочитали как cp1251 и получили «РџСЂРёРІРµС‚» вместо «Привет».
 */
const CP1251_TO_BYTE = (() => {
    try {
        const decoder = new TextDecoder('windows-1251');
        const map = new Map();
        for (let byte = 0; byte < 256; byte++) {
            const ch = decoder.decode(new Uint8Array([byte]));
            if (ch && ch !== '\uFFFD' && !map.has(ch)) map.set(ch, byte);
        }
        return map;
    } catch {
        return null;
    }
})();

/** Двойная кодировка: UTF-8 → cp1251 → строка из кириллицы (РџСЂРёРІРµС‚). */
function repairCp1251Mojibake(text) {
    if (!CP1251_TO_BYTE) return null;
    // Каждая кириллическая буква UTF-8 начинается с байта D0/D1, то есть с «Р»/«С».
    // В нормальном русском тексте их единицы, в двойной кодировке — почти половина.
    const starters = (text.match(/[\u0420\u0421]/g) || []).length;
    if (starters < text.length * 0.3) return null;

    const bytes = [];
    for (const ch of text) {
        const byte = CP1251_TO_BYTE.get(ch);
        if (byte === undefined) return null;
        bytes.push(byte);
    }

    const decoded = bytesToUtf8(new Uint8Array(bytes));
    if (!decoded || countOf(decoded, CYR) < 3) return null;
    return decoded;
}

/* ------------------------------------------------------------------ */
/* Молчаливая чистка                                                   */
/* ------------------------------------------------------------------ */

/**
 * Правит стопроцентный мусор. Спорное не трогает.
 * @param {string} text
 * @returns {{text: string, hits: {id: string, count: number, sample: string}[]}}
 */
export function cleanAuto(text) {
    const hits = [];
    let out = String(text ?? '');

    // невидимки
    const invisible = out.match(INVISIBLE);
    if (invisible) {
        out = out.replace(INVISIBLE, '');
        pushHit(hits, 'invisible', invisible.length, 'U+200B');
    }

    // служебные токены модели
    for (const re of CONTROL_RES) {
        const found = out.match(re);
        if (found) {
            out = out.replace(re, ' ');
            pushHit(hits, 'control-token', found.length, found[0]);
        }
    }

    // sentencepiece-маркеры
    if (out.includes('\u2581') || out.includes('\u0120')) {
        const n = (out.match(/[\u2581\u0120]/g) || []).length;
        out = out.replace(/\u2581/g, ' ').replace(/\u0120/g, ' ');
        pushHit(hits, 'control-token', n, '\u2581');
    }

    // \uXXXX
    const escapes = out.match(ESCAPE_RE);
    if (escapes) {
        out = out.replace(ESCAPE_RE, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        pushHit(hits, 'escape-sequence', escapes.length, escapes[0]);
    }

    // символ-заменитель
    const broken = out.match(FFFD);
    if (broken) {
        out = out.replace(FFFD, '');
        pushHit(hits, 'broken-codepoint', broken.length, '\uFFFD');
    }

    // mojibake: сначала таблица, потом попытка полного декодирования зоны
    for (const [from, to] of MOJIBAKE_TABLE) {
        if (out.includes(from)) {
            out = out.split(from).join(to);
            pushHit(hits, 'mojibake', 1, from);
        }
    }
    const latinRepaired = repairLatin1Mojibake(out);
    if (latinRepaired) {
        pushHit(hits, 'mojibake', 1, 'utf8-as-latin1');
        out = latinRepaired;
    } else {
        const cpRepaired = repairCp1251Mojibake(out);
        if (cpRepaired) {
            pushHit(hits, 'mojibake', 1, 'utf8-as-cp1251');
            out = cpRepaired;
        }
    }

    // fullwidth / китайская пунктуация
    let fullwidthCount = 0;
    out = out.replace(/[\uFF01-\uFF5E\u3000\u300C-\u300F\u3010\u3011\u3001\u3002\u2018-\u201D]/g, (ch) => {
        const code = ch.charCodeAt(0);
        if (code >= 0xFF01 && code <= 0xFF5E) {
            fullwidthCount++;
            return String.fromCharCode(code - 0xFEE0);
        }
        const mapped = FULLWIDTH_CHARS[ch];
        if (mapped !== undefined) {
            fullwidthCount++;
            return mapped;
        }
        return ch;
    });
    pushHit(hits, 'fullwidth', fullwidthCount, '\uFF0C');

    // кавычки без пробелов
    for (const [re, to] of QUOTE_FIX) out = out.replace(re, to);

    // схлопывание мусорной пунктуации
    const noisy = out.match(/([!?,;:])\1{3,}/g);
    if (noisy) {
        out = out.replace(/([!?,;:])\1{3,}/g, '$1$1$1');
        pushHit(hits, 'punctuation-run', noisy.length, noisy[0]);
    }

    // служебный префикс вроде "assistant:"
    if (PREFIX_NOISE.test(out)) {
        out = out.replace(PREFIX_NOISE, '');
        pushHit(hits, 'role-prefix', 1, 'assistant:');
    }

    if (out !== text) {
        out = tidySpaces(out);
        // маркер ▁ в конце превращается в висячий пробел
        if (!/\s$/.test(text)) out = out.replace(/[ \t]+$/, '');
    }

    return { text: out, hits };
}

/* ------------------------------------------------------------------ */
/* Флаги                                                               */
/* ------------------------------------------------------------------ */

function detectFlags(text, counts, options) {
    const flags = [];
    const ignore = new Set((options.ignore || []).map((w) => String(w).toLowerCase()));
    const runs = exoticRuns(text).map((run) => run.text).filter((run) => !ignore.has(run.toLowerCase()));

    if (runs.length) {
        flags.push({
            id: 'foreign-script',
            count: runs.length,
            sample: runs[0].slice(0, 40),
        });
    }

    if (options.flagLatin) {
        const mixed = mixedScriptWords(text).filter((word) => !ignore.has(word.toLowerCase()));
        let words = [];

        if (counts.cyr >= 20 && counts.latin / Math.max(counts.cyr, 1) < 0.25) {
            const rest = stripMixedWords(text, mixed);
            words = (rest.match(LATIN_WORD_RE) || [])
                .filter((word) => !ignore.has(word.toLowerCase()));
        }

        const samples = [...new Set([...mixed, ...words])];
        if (mixed.length || words.length) {
            flags.push({
                id: 'latin-word',
                count: mixed.length + words.length,
                sample: samples.slice(0, 4).join(', '),
            });
        }
    }

    return flags;
}

function splitSentences(text) {
    return text.split(/(?<=[.!?…\n])\s+/).filter((s) => s.trim().length);
}

/* ------------------------------------------------------------------ */
/* Главный вход                                                        */
/* ------------------------------------------------------------------ */

/**
 * @typedef {Object} AnalyzeOptions
 * @property {boolean} [flagLatin]     помечать латинские слова в русском тексте
 * @property {boolean} [stripExotic]   вырезать иероглифы локально вместо флага
 * @property {number}  [maxFragments]  сколько фрагментов отдавать модели
 * @property {number}  [maxFragmentLen] длина одного фрагмента
 *
 * @typedef {Object} AnalyzeResult
 * @property {string} text             текст после молчаливой чистки
 * @property {boolean} changed
 * @property {{id: string, count: number, sample: string}[]} hits
 * @property {{id: string, count: number, sample: string}[]} flags
 * @property {string[]} fragments       куски, которые стоит отдать модели
 * @property {{cyr: number, exotic: number, latin: number}} counts
 * @property {boolean} exoticHeavy      текст почти целиком не на том языке
 */

/**
 * @param {string} text
 * @param {AnalyzeOptions} [options]
 * @returns {AnalyzeResult}
 */
export function analyze(text, options = {}) {
    const opts = { flagLatin: false, stripExotic: false, ignore: [], maxFragments: 6, maxFragmentLen: 500, ...options };
    const source = String(text ?? '');
    const hits = [];
    const strippedFlags = [];

    const pieces = splitSegments(source).map((seg) => {
        if (seg.protect) return { protect: true, text: seg.text };
        const cleaned = cleanAuto(seg.text);
        mergeHits(hits, cleaned.hits);
        return { protect: false, text: cleaned.text };
    });

    const countAll = () => {
        const joined = pieces.map((p) => p.text).join('');
        return {
            cyr: countOf(joined, CYR),
            exotic: countExotic(joined),
            latin: countOf(joined, LATIN),
        };
    };

    let counts = countAll();
    const exoticHeavy = counts.exotic > 12 && counts.cyr < counts.exotic * 0.5;

    if (opts.stripExotic && !exoticHeavy) {
        for (const piece of pieces) {
            if (piece.protect) continue;
            const runs = exoticRuns(piece.text).map((run) => run.text);
            if (!runs.length) continue;
            const cleaned = cleanAuto(stripExotic(piece.text, ' '));
            piece.text = cleaned.text;
            mergeHits(hits, cleaned.hits);
            pushHit(strippedFlags, 'foreign-script', runs.length, runs[0].slice(0, 40));
        }
        counts = countAll();
    }

    const flags = [...strippedFlags];
    const flaggedPieces = [];

    for (const piece of pieces) {
        if (piece.protect) continue;
        const pieceFlags = detectFlags(piece.text, counts, opts);
        if (!pieceFlags.length) continue;

        mergeHits(flags, pieceFlags);

        if (exoticHeavy) {
            flaggedPieces.push(piece.text);
            continue;
        }

        for (const sentence of splitSentences(piece.text)) {
            if (exoticRuns(sentence).length || pieceFlags.some((f) => f.id === 'latin-word')) {
                flaggedPieces.push(sentence);
            }
        }
    }

    const out = pieces.map((p) => p.text).join('');

    let fragments = [];
    if (!opts.stripExotic || exoticHeavy) {
        const unique = [...new Set(flaggedPieces.map((s) => s.trim()).filter(Boolean))];
        fragments = exoticHeavy
            ? [out.slice(0, 3000)]
            : unique.slice(0, opts.maxFragments).map((s) => s.slice(0, opts.maxFragmentLen));
    }

    return {
        text: out,
        changed: out !== source,
        hits,
        flags: flags.map((f) => ({ ...f })),
        fragments,
        counts,
        exoticHeavy,
    };
}

/**
 * Локальная замена флагов: вырезает чужие письменности и чистит пробелы.
 * @param {string} text
 * @returns {string}
 */
export function removeFlagged(text) {
    const pieces = splitSegments(String(text ?? '')).map((seg) => {
        if (seg.protect) return seg.text;
        return cleanAuto(stripExotic(seg.text, ' ')).text;
    });
    return pieces.join('');
}

/** Человекочитаемая сводка по хитам. */
export const HIT_LABELS = {
    'invisible': 'невидимые символы',
    'control-token': 'служебные токены',
    'escape-sequence': 'escape-последовательности',
    'broken-codepoint': 'битые коды',
    'mojibake': 'mojibake',
    'fullwidth': 'полноширинные символы',
    'punctuation-run': 'мусорная пунктуация',
    'role-prefix': 'служебный префикс',
    'foreign-script': 'чужая письменность',
    'latin-word': 'латинские вставки',
};

export const FLAG_LABELS = {
    'foreign-script': 'иероглифы/чужая письменность',
    'latin-word': 'латинские слова',
};

/* ------------------------------------------------------------------ */
/* Поиск мест для подсветки                                            */
/* ------------------------------------------------------------------ */

/**
 * Находит в тексте то, что стоит подсветить в сообщении: чужие письменности
 * и (по желанию) латинские слова внутри русского текста.
 *
 * Возвращает сами строки, а не смещения: в DOM текст уже отрендерен, и
 * позиции не совпадают с исходным markdown. Строки ищем прямо в текстовых узлах.
 *
 * @param {string} text
 * @param {{flagLatin?: boolean, ignore?: string[], max?: number}} [options]
 * @returns {{text: string, kind: string}[]}
 */
export function findHighlights(text, options = {}) {
    const opts = { flagLatin: false, ignore: [], max: 24, ...options };
    const ignore = new Set(opts.ignore.map((w) => String(w).toLowerCase()));
    const source = String(text ?? '');
    const found = new Map();
    const segments = splitSegments(source).filter((segment) => !segment.protect);
    const prose = segments.map((s) => s.text).join(' ');
    const proseCyr = countOf(prose, CYR);
    const proseLatin = countOf(prose, LATIN);
    // Текст русский, если кириллицы заметно больше латиницы. Иначе это нарочная
    // английская речь, и подсвечивать в ней нечего.
    const proseIsRussian = proseCyr >= 3 && proseLatin / Math.max(proseCyr, 1) <= 0.6;

    const add = (value, kind) => {
        const clean = String(value).trim();
        if (!clean) return;
        if (ignore.has(clean.toLowerCase())) return;
        if (!found.has(clean)) found.set(clean, kind);
    };

    for (const segment of segments) {
        for (const run of exoticRuns(segment.text)) {
            let value = run.text;
            // комбинируемый знак сам по себе невидим — прихватываем букву под ним
            if (/^[\p{M}]+$/u.test(value) && run.start > 0) {
                const base = [...segment.text.slice(0, run.start)].pop() || '';
                value = base + value;
            }
            add(value, 'foreign-script');
        }

        if (!opts.flagLatin) continue;
        const mixed = mixedScriptWords(segment.text);
        for (const word of mixed) add(word, 'latin-word');
        if (!proseIsRussian) continue;
        const rest = stripMixedWords(segment.text, mixed);
        for (const word of rest.match(LATIN_WORD_RE) || []) add(word, 'latin-word');
    }

    return [...found.entries()]
        .map(([value, kind]) => ({ text: value, kind }))
        .sort((a, b) => b.text.length - a.text.length)
        .slice(0, opts.max);
}
