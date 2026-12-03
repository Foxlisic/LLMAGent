<?php

declare(strict_types=1);

namespace LocAI\Cli;

use LocAI\Tools\PandocTools;

/**
 * php bin/chat.php pandoc check   — готов ли инструмент к работе: pandoc на хосте, движок PDF, свои стили
 *
 * Проверяется то же, что видит модель: наличие pandoc и pdf_engine в PATH, читаемость css-файла,
 * список разрешённых форматов. Без pandoc инструмент не предлагается модели вообще.
 */
final class PandocCommand
{
    public function __construct(private PandocTools $pandoc)
    {
    }

    public function run(array $args): int
    {
        if (($args[0] ?? 'check') !== 'check') {
            echo "php bin/chat.php pandoc check\n";
            return 1;
        }

        $c = $this->pandoc->check();
        echo 'pandoc: ', $c['pandoc'] ?? 'НЕ НАЙДЕН (' . $c['bin'] . ')', PHP_EOL;
        echo 'движок PDF: ', $c['engine'] === '' ? '(по умолчанию у pandoc)' : $c['engine'],
             ' — ', $c['engine_version'] ?? 'НЕ НАЙДЕН', PHP_EOL;
        echo 'стили: ', $c['css'] ?? '(не заданы)',
             ' — ', $c['css_ok'] ? 'читаются' : 'нет файла (оформление по умолчанию)', PHP_EOL;
        echo 'форматы: ', $c['formats'] === [] ? '—' : implode(', ', $c['formats']), PHP_EOL;
        echo 'лимиты: до ', $c['max_files'], ' файлов за вызов, ', $c['timeout'], ' с на конвертацию', PHP_EOL;

        if ($c['pandoc'] === null) {
            echo PHP_EOL,
                "Инструмент pandoc_convert модели не предлагается: pandoc должен быть установлен на ХОСТЕ ",
                "(в песочнице его нет и поставить нельзя). Установка: sudo apt install pandoc weasyprint", PHP_EOL;
            return 1;
        }
        if ($c['engine'] !== '' && $c['engine_version'] === null) {
            echo PHP_EOL,
                "PDF сейчас недоступен: движок «{$c['engine']}» не найден. Поставь его ",
                "(sudo apt install weasyprint) или оставь pdf_engine пустым — тогда pandoc возьмёт свой движок ",
                "по умолчанию; либо конвертируй в html.", PHP_EOL;
        }
        return 0;
    }
}

