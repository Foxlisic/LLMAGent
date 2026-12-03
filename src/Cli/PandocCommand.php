<?php

declare(strict_types=1);

namespace LocAI\Cli;

use LocAI\Tools\PandocTools;

/**
 * php bin/chat.php pandoc check   — готов ли инструмент к работе там, где pandoc реально вызывается
 *
 * Режим docker (по умолчанию): есть ли docker, собран ли образ песочницы, версии pandoc и PDF-движка
 * внутри образа. Режим host: pandoc и движок в PATH хоста. Плюс стили и итоговые форматы — то же, что
 * видит модель. Без pandoc (или образа) инструмент модели не предлагается.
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
        $docker = $c['mode'] === 'docker';
        echo 'режим: ', $docker
            ? "docker — одноразовый контейнер из образа {$c['image']} (проект только на чтение, без сети)"
            : 'host — pandoc из PATH хоста', PHP_EOL;
        if ($docker) {
            echo 'docker: ', $c['docker'] ?? 'НЕ НАЙДЕН', PHP_EOL;
        }
        echo 'pandoc: ', $c['pandoc'] ?? ($docker ? 'НЕТ (образ не собран?)' : 'НЕ НАЙДЕН (' . $c['bin'] . ')'), PHP_EOL;
        echo 'движок PDF: ', $c['engine'] === '' ? '(по умолчанию у pandoc)' : $c['engine'],
             ' — ', $c['engine_version'] ?? 'НЕ НАЙДЕН', PHP_EOL;
        echo 'стили: ', $c['css'] ?? '(не заданы)',
             ' — ', $c['css_ok'] ? 'читаются' : 'нет файла (оформление по умолчанию)', PHP_EOL;
        echo 'форматы: ', $c['formats'] === [] ? '—' : implode(', ', $c['formats']), PHP_EOL;
        echo 'лимиты: до ', $c['max_files'], ' файлов за вызов, ', $c['timeout'], ' с на конвертацию', PHP_EOL;

        if ($c['pandoc'] === null) {
            echo PHP_EOL, 'Инструмент pandoc_convert модели не предлагается. ', $docker
                ? ($c['docker'] === null
                    ? 'Нужен Docker (или pandoc.mode = host в config.php).'
                    : "Собери образ: make sandbox-build (php bin/chat.php sandbox build).")
                : 'Установка на хосте: sudo apt install pandoc weasyprint (или pandoc.mode = docker).', PHP_EOL;
            return 1;
        }
        if ($c['engine'] !== '' && $c['engine_version'] === null) {
            echo PHP_EOL,
                "PDF сейчас недоступен: движок «{$c['engine']}» не найден", $docker ? ' в образе' : '', '. ',
                $docker ? 'Пересобери образ (make sandbox-build) ' : 'Поставь его (sudo apt install weasyprint) ',
                'или оставь pdf_engine пустым — тогда pandoc возьмёт свой движок по умолчанию; либо конвертируй в html.',
                PHP_EOL;
        }
        return 0;
    }
}
