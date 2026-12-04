// @ts-check
/**
 * node cli/locai.js pandoc check — готов ли pandoc_convert там, где pandoc реально вызывается
 * (как src/Cli/PandocCommand.php).
 *
 * Режим docker (по умолчанию): есть ли docker, собран ли образ песочницы, версии pandoc и PDF-движка
 * внутри образа. Режим host: pandoc и движок в PATH хоста. Плюс стили и итоговые форматы — то же, что
 * видит модель. Без pandoc (или образа) инструмент модели не предлагается.
 */
export class PandocCommand {
    /**
     * @param {import('../lib/tools/pandoc-tools.js').PandocTools} pandoc
     * @param {{write(s: string): unknown}} [out]
     */
    constructor(pandoc, out = process.stdout) {
        this.pandoc = pandoc;
        this.out = out;
    }

    /** @param {string[]} args */
    async run(args) {
        const w = (/** @type {string} */ s) => this.out.write(s + '\n');
        if ((args[0] ?? 'check') !== 'check') {
            w('node cli/locai.js pandoc check');
            return 1;
        }

        const c = await this.pandoc.check();
        const docker = c.mode === 'docker';
        w('режим: ' + (docker
            ? `docker — одноразовый контейнер из образа ${c.image} (проект только на чтение, без сети)`
            : 'host — pandoc из PATH хоста'));
        if (docker) {
            w('docker: ' + (c.docker ?? 'НЕ НАЙДЕН'));
        }
        w('pandoc: ' + (c.pandoc ?? (docker ? 'НЕТ (образ не собран?)' : `НЕ НАЙДЕН (${c.bin})`)));
        w('движок PDF: ' + (c.engine === '' ? '(по умолчанию у pandoc)' : c.engine) + ' — ' + (c.engine_version ?? 'НЕ НАЙДЕН'));
        w('стили: ' + (c.css ?? '(не заданы)') + ' — ' + (c.css_ok ? 'читаются' : 'нет файла (оформление по умолчанию)'));
        w('форматы: ' + (c.formats.length === 0 ? '—' : c.formats.join(', ')));
        w(`лимиты: до ${c.max_files} файлов за вызов, ${c.timeout} с на конвертацию`);

        if (c.pandoc === null) {
            w('\nИнструмент pandoc_convert модели не предлагается. ' + (docker
                ? (c.docker === null
                    ? 'Нужен Docker (или pandoc_mode = host в storage/config.json).'
                    : 'Собери образ: node cli/locai.js sandbox build (make sandbox-build).')
                : 'Установка на хосте: sudo apt install pandoc weasyprint (или pandoc_mode = docker).'));
            return 1;
        }
        if (c.engine !== '' && c.engine_version === null) {
            w(`\nPDF сейчас недоступен: движок «${c.engine}» не найден` + (docker ? ' в образе' : '') + '. '
                + (docker ? 'Пересобери образ (node cli/locai.js sandbox build) ' : 'Поставь его (sudo apt install weasyprint) ')
                + 'или оставь pandoc_pdf_engine пустым — тогда pandoc возьмёт свой движок по умолчанию; либо конвертируй в html.');
        }
        return 0;
    }
}
