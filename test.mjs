/**
 * Тесты чистой логики ST Text Doctor. Запуск: node test.mjs
 */
import { analyze, cleanAuto, findHighlights, removeFlagged, splitSegments, mixedScriptWords } from './cleaner.js';

let failed = 0;
let passed = 0;

function check(name, actual, expected) {
    if (actual === expected) {
        passed++;
        return;
    }
    failed++;
    console.log(`FAIL: ${name}\n  ожидалось: ${JSON.stringify(expected)}\n  получено : ${JSON.stringify(actual)}`);
}

function checkTrue(name, value) {
    check(name, !!value, true);
}

/* 1. Защищённые зоны не трогаются */
{
    const text = 'Привет, <div class="x"> мир </div> и {{char}} тоже，';
    const segs = splitSegments(text);
    const out = analyze(text).text;
    checkTrue('html-тег сохранён', out.includes('<div class="x">'));
    checkTrue('макрос сохранён', out.includes('{{char}}'));
    checkTrue('fullwidth починен', out.includes('тоже,'));
    checkTrue('сегментов больше одного', segs.length > 3);
}

{
    const text = 'код: ```js\nconst a = "，";\n```\nконец，';
    const out = analyze(text).text;
    checkTrue('код во фенсе не тронут', out.includes('const a = "，";'));
    checkTrue('проза почищена', out.includes('конец,'));
}

{
    const text = 'текст `a\uFF0Cb` хвост';
    const out = analyze(text).text;
    checkTrue('инлайн-код не тронут', out.includes('a\uFF0Cb'));
}

{
    const text = 'смотри [IMG:https://a.b/c\uFF0C.png] и всё';
    const out = analyze(text).text;
    checkTrue('IMG-тег не тронут', out.includes('[IMG:https://a.b/c\uFF0C.png]'));
}

{
    const text = '/sys промпт с ，символом\nдальше проза，';
    const out = analyze(text).text;
    checkTrue('слэш-команда не тронута', out.includes('/sys промпт с ，символом'));
    checkTrue('строка после команды почищена', out.includes('дальше проза,'));
}

/* 2. Служебные токены */
{
    const out = analyze('Он вздохнул.<|im_end|> И отвернулся.').text;
    check('служебный токен вырезан', out.replace(/\s+/g, ' ').trim(), 'Он вздохнул. И отвернулся.');
}

{
    const out = analyze('текст</s>').text;
    check('</s> вырезан', out.trim(), 'текст');
}

{
    const out = analyze('Привет\u2581мир').text;
    check('sentencepiece-маркер заменён пробелом', out, 'Привет мир');
}

{
    const out = cleanAuto('метка\u2581').text;
    check('маркер и хвостовой пробел', out, 'метка');
}

/* 3. Невидимки */
{
    const out = analyze('При\u200Bвет\uFEFF мир').text;
    check('невидимки вырезаны', out, 'Привет мир');
}

/* 4. Mojibake */
{
    const out = analyze('РџСЂРёРІРµС‚').text;
    check('двойная кодировка cp1251 починена', out, 'Привет');
}

{
    const out = analyze('Ð\u009fÑ\u0080Ð¸Ð²ÐµÑ\u0082').text;
    check('mojibake utf8-as-latin1 починен', out, 'Привет');
}

{
    const out = analyze('он сказал â€œприветâ€\u009D и ушёл').text;
    check('кавычки cp1252 починены', out, 'он сказал "привет" и ушёл');
}

{
    const out = analyze('битый \uFFFDкод').text;
    check('символ-заменитель вырезан', out, 'битый код');
}

/* 5. Fullwidth */
{
    const out = analyze('Он устал\uFF01\uFF1F').text;
    check('полноширинные знаки', out, 'Он устал!?');
}

{
    const out = analyze('Он сказал\uFF1A \u300Cиди сюда\u300D').text;
    check('китайские кавычки', out, 'Он сказал: «иди сюда»');
}

/* 6. Escape */
{
    const out = analyze('слово \\u041f\\u0440\\u0438\\u0432\\u0435\\u0442 конец').text;
    check('\\uXXXX раскодирован', out, 'слово Привет конец');
}

/* 7. Префикс и пунктуация */
{
    const out = analyze('assistant: Он молчал.').text;
    check('префикс роли срезан', out, 'Он молчал.');
}

{
    const out = analyze('Он закричал!!!!!!').text;
    check('мусорная пунктуация схлопнута', out, 'Он закричал!!!');
}

{
    const out = analyze('Он ждал...').text;
    check('многоточие не тронуто', out, 'Он ждал...');
}

/* 8. Иероглифы: флаг, а не удаление */
{
    const res = analyze('Она улыбнулась и сказала: 你好的 мир.');
    check('иероглифы не удалены по умолчанию', res.text.includes('你好'), true);
    checkTrue('есть флаг foreign-script', res.flags.some((f) => f.id === 'foreign-script'));
    checkTrue('есть фрагмент для модели', res.fragments.length > 0);
    check('фрагмент — это предложение', res.fragments[0].includes('你好'), true);
}

{
    const res = analyze('Она улыбнулась и сказала: 你好, мир.', { stripExotic: true });
    check('локальное удаление иероглифов', res.text.replace(/\s+/g, ' ').trim(), 'Она улыбнулась и сказала: , мир.');
}

/* 9. Текст целиком на китайском — не удаляем, а переводим */
{
    const cn = '今天天气很好。我们一起去散步吧。他很高兴地笑了。';
    const res = analyze(cn, { stripExotic: true });
    checkTrue('китайский текст не срезан', res.text.includes('今天天气'));
    checkTrue('помечен как exoticHeavy', res.exoticHeavy);
    checkTrue('фрагмент = весь текст', res.fragments.length === 1);
}

/* 10. Латинские вставки — только по флагу */
{
    const text = 'Она тихо произнесла, что сегодня будет дождь, и посмотрела в окно на серые тучи.';
    const off = analyze(text, { flagLatin: false });
    check('без флага латиницы нет', off.flags.length, 0);
    const on = analyze(text + ' She smiled softly.', { flagLatin: true });
    checkTrue('с флагом латиница найдена', on.flags.some((f) => f.id === 'latin-word'));
}

/* 11. Идемпотентность */
{
    const text = 'Он устал\uFF01 <|im_end|> РџСЂРёРІРµС‚ {{char}} 你好';
    const first = analyze(text).text;
    const second = analyze(first).text;
    check('второй прогон ничего не меняет', second, first);
}

/* 12. removeFlagged */
{
    const text = 'Он сказал {{char}} hello 你好 и ушёл.';
    const out = removeFlagged(text);
    check('иероглифы вырезаны, макрос цел', out.replace(/\s+/g, ' ').trim(), 'Он сказал {{char}} hello и ушёл.');
}

/* 13. Пустой и безопасный вход */
{
    check('пустая строка', analyze('').text, '');
    check('только пробелы', analyze('   ').text, '   ');
    check('null', analyze(null).text, '');
}

/* 14. Обычный чистый текст не должен меняться */
{
    const text = '— *Он отвёл взгляд.* — Не сейчас, Зайка.\n\nОна кивнула и вышла из комнаты.';
    const res = analyze(text);
    check('чистый текст не изменён', res.text, text);
    check('хитов нет', res.hits.length, 0);
    check('флагов нет', res.flags.length, 0);
}

/* 15. Хиты собираются с человеческими id */
{
    const res = analyze('текст<|im_end|>и\u200Bещё\uFF0C');
    const ids = res.hits.map((h) => h.id).sort();
    checkTrue('хиты: control-token', ids.includes('control-token'));
    checkTrue('хиты: invisible', ids.includes('invisible'));
    checkTrue('хиты: fullwidth', ids.includes('fullwidth'));
}

/* 16. Подсветка: латинское слово внутри русской фразы */
{
    const text = 'Про constellation... созвездия, — он выговорил слово по слогам, гордясь, что вспомнил.';
    const marks = findHighlights(text, { flagLatin: true });
    check('найдено одно слово', marks.length, 1);
    check('это constellation', marks[0].text, 'constellation');
    check('тип — латиница', marks[0].kind, 'latin-word');
}

{
    const text = 'Она улыбнулась и тихо сказала 你好, а потом отвернулась.';
    const marks = findHighlights(text, { flagLatin: true });
    checkTrue('иероглифы в подсветке', marks.some((m) => m.kind === 'foreign-script' && m.text === '你好'));
}

{
    const text = 'Про constellation и снова constellation.';
    const marks = findHighlights(text, { flagLatin: true, ignore: ['constellation'] });
    check('игнор-слово не подсвечивается', marks.length, 0);
}

{
    // нарочная английская речь — не артефакт
    const text = 'She smiled softly and said nothing at all, looking at the window.';
    const marks = findHighlights(text, { flagLatin: true });
    check('английский текст не подсвечивается', marks.length, 0);
}

{
    const text = 'Он долго молчал, глядя в тёмное окно, и наконец тихо выговорил constellation. А в коде `constellation` ничего похожего не было.';
    const marks = findHighlights(text, { flagLatin: true });
    check('в инлайн-коде не подсвечиваем', marks.length, 1);
}

/* 17. Пустой результат модели не ломает флаги */
{
    const res = analyze('сообщение без мусора вообще, обычный русский текст.');
    check('фрагментов нет', res.fragments.length, 0);
}

/* 18. Арабица и presentation forms (случай «Грей») */
{
    const text = 'Он посмотрел на Г\uFEDF\uFEE0ея и улыбнулся.';
    const res = analyze(text);
    checkTrue('арабские presentation forms найдены', res.flags.some((f) => f.id === 'foreign-script'));
    const marks = findHighlights(text, { flagLatin: true });
    checkTrue('подсветка ловит presentation forms', marks.some((m) => m.kind === 'foreign-script'));
    const stripped = removeFlagged(text);
    checkTrue('удаляются локально', !/[\uFEDF\uFEE0]/.test(stripped));
}

{
    const text = 'Он взял чашку \u0671\u0644\u0642\u064E\u0647\u0648\u0629\u064E и ушёл.';
    const marks = findHighlights(text, { flagLatin: true });
    checkTrue('арабское слово с огласовками', marks.some((m) => m.kind === 'foreign-script'));
}

{
    const text = 'Она сказала: Г\u0304рей, подожди.';
    const marks = findHighlights(text, { flagLatin: true });
    checkTrue('комбинируемый знак пойман вместе со всем словом', marks.some((m) => m.text === 'Г\u0304рей' && m.kind === 'foreign-script'));
}

{
    const marks = findHighlights('Глава \u0661\u0662, начало.', {});
    check('арабско-индийские цифры — чужие', marks.length, 1);
}

{
    const marks = findHighlights('Она улыбнулась 😊 и подмигнула 👋🏽.', { flagLatin: true });
    check('эмодзи не считаются чужими', marks.length, 0);
}

{
    const marks = findHighlights('Она улыбнулась и сказала «привет» — всё хорошо… 100%!', { flagLatin: true });
    check('обычная пунктуация не считается чухой', marks.length, 0);
}

/* 19. Смешанная латиница и кириллица в одном слове */
{
    const text = '— Записываю в историю гильдии. Леви, запиши! «Диана поцеловала_Onацу в уг...» а, ладно.';
    check('смешанное слово распознано', JSON.stringify(mixedScriptWords(text)), JSON.stringify(['Onацу']));
    const res = analyze(text, { flagLatin: true });
    const flag = res.flags.find((f) => f.id === 'mixed-script');
    checkTrue('есть флаг mixed-script', flag);
    check('смешанное слово посчитано', flag?.count, 1);
    check('сэмпл содержит слово целиком', flag?.sample, 'поцеловала_Onацу');
    const marks = findHighlights(text, { flagLatin: true });
    check('подсвечено всё слово с поцеловала_Onацу', marks.some((m) => m.text === 'поцеловала_Onацу' && m.kind === 'mixed-script'), true);
    checkTrue('фрагмент для модели содержит Onацу', res.fragments.some((f) => f.includes('Onацу')));
}

{
    // смешанное слово — артефакт даже при выключенной подсветке латиницы
    const res = analyze('Обычный текст с именем Onацу.', { flagLatin: false });
    checkTrue('mixed-script флагуется без flagLatin', res.flags.some((f) => f.id === 'mixed-script'));
}

{
    const text = 'Обычный текст с коротким словом OK и именем Onацу, но `Onацу` в коде трогать нельзя.';
    const res = analyze(text, { flagLatin: true });
    checkTrue('короткое латинское слово OK найдено', res.flags.find((f) => f.id === 'latin-word')?.sample.includes('OK'));
    checkTrue('Onацу в инлайн-коде не флагуется отдельно', !res.fragments.some((f) => f.includes('`Onацу`')));
}

{
    const text = 'Английский текст mixedСлово тоже должен ловиться, даже если вокруг всё на английском.';
    const res = analyze(text + ' The quick brown fox jumps over the lazy dog and keeps running.', { flagLatin: true });
    checkTrue('смешанное слово ловится без условия про русский текст', res.flags.some((f) => f.id === 'mixed-script'));
}

/* 20. Слово целиком: хвосты, цифры, разделители, слипшиеся слова */
{
    const text = 'Она прошептала Нацу長, потом Нацу2 и Нацу|, а потом поцеловала_Нацу.';
    const res = analyze(text, { flagLatin: true });
    checkTrue('флаг broken-token есть', res.flags.some((f) => f.id === 'broken-token'));
    const marks = findHighlights(text, { flagLatin: true });
    for (const word of ['Нацу長', 'Нацу2', 'Нацу|', 'поцеловала_Нацу']) {
        check(`подсвечено всё слово ${word}`, marks.some((m) => m.text === word), true);
    }
    check('у Нацу長 тип foreign-script', marks.find((m) => m.text === 'Нацу長')?.kind, 'foreign-script');
    check('у Нацу2 тип broken-token', marks.find((m) => m.text === 'Нацу2')?.kind, 'broken-token');
    check('у Нацу| тип broken-token', marks.find((m) => m.text === 'Нацу|')?.kind, 'broken-token');
    check('у поцеловала_Нацу тип broken-token', marks.find((m) => m.text === 'поцеловала_Нацу')?.kind, 'broken-token');
    checkTrue('фрагмент для модели содержит всё слово', res.fragments.some((f) => f.includes('Нацу長')));
}

{
    const text = 'Она вздохнула и поцеловалаДиана, а НацуУлыбнулся в ответ.';
    const res = analyze(text, { flagLatin: true });
    checkTrue('флаг glued-word есть', res.flags.some((f) => f.id === 'glued-word'));
    const marks = findHighlights(text, { flagLatin: true });
    check('подсвечено поцеловалаДиана', marks.some((m) => m.text === 'поцеловалаДиана' && m.kind === 'glued-word'), true);
    check('подсвечено НацуУлыбнулся', marks.some((m) => m.text === 'НацуУлыбнулся' && m.kind === 'glued-word'), true);
}

{
    const text = 'ЕвроСоюз и Санкт-Петербург — это кто-то из **важных** людей, ~~нарочно~~ и _красиво_.';
    const res = analyze(text, { flagLatin: true });
    check('нормальные слова и markdown не флагуются', res.flags.length, 0);
    check('нормальные слова не подсвечиваются', findHighlights(text, { flagLatin: true }).length, 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
