<?php

declare(strict_types=1);

namespace LocAI\Tools;

use LocAI\Support\Markdown;

/**
 * Чтение документации по частям: doc.outline — оглавление .md-файла, doc.section — один раздел.
 *
 * Зачем: README/MEMORY/спецификации на десятки килобайт модель читала целиком, и они оставались
 * в контексте. Теперь она смотрит оглавление (несколько сотен символов) и берёт только нужный раздел.
 *
 * Путь приходит уже проверенным ToolRunner (параметр типа path: внутри корня, существует).
 * Заголовки внутри блоков кода (``` / ~~~) не считаются заголовками.
 */
final class DocTools
{
    private const HINT = 'Справочные .md-файлы (README, MEMORY, JOURNAL, документацию) не читай целиком: '
        . 'сначала doc_outline — оглавление с номерами строк и размерами разделов, затем doc_section — '
        . 'только нужный раздел.';

    /** Больше этого файлы не разбираем (это уже не документация) */
    private const MAX_FILE_BYTES = 5_242_880;

    public function __construct(private string $root)
    {
    }

    public function register(ToolRunner $runner): void
    {
        $runner->addHandler('doc.outline', fn (array $v) => $this->outline((string) $v['path']), self::HINT);
        $runner->addHandler('doc.section', fn (array $v) => $this->section(
            (string) $v['path'],
            isset($v['heading']) ? (string) $v['heading'] : null,
            isset($v['line']) ? (int) $v['line'] : null,
        ), self::HINT);
    }

    private function outline(string $path): string
    {
        [$lines, $sections] = $this->parse($path);
        $total = count($lines);
        if ($sections === []) {
            return "{$path}: {$total} строк, заголовков нет — читай по частям через search, head_file, tail_file.";
        }
        $out = [sprintf(
            '%s: %d строк, %d разделов. Раздел целиком (с подразделами) — doc_section(path, heading) или doc_section(path, line).',
            $path, $total, count($sections),
        )];
        foreach ($sections as $s) {
            $out[] = sprintf(
                '%sL%d-%d %s %s (%s)',
                str_repeat('  ', $s['level'] - 1), $s['start'], $s['end'],
                str_repeat('#', $s['level']), $s['title'], self::size($s['chars']),
            );
        }
        return implode("\n", $out);
    }

    private function section(string $path, ?string $heading, ?int $line): string
    {
        [$lines, $sections] = $this->parse($path);
        if ($sections === []) {
            throw new ToolFailure("В {$path} нет заголовков — читай через search, head_file, tail_file");
        }

        if ($line !== null) {
            $found = Markdown::atLine($sections, $line);
            if ($found === null) {
                throw new ToolFailure("Строка {$line} не попадает ни в один раздел {$path} (строк: " . count($lines) . ')');
            }
        } elseif ($heading !== null && trim($heading) !== '') {
            $found = Markdown::find($sections, $heading, $path);
        } else {
            throw new ToolFailure('Укажи heading (текст заголовка) или line (номер строки из doc_outline)');
        }

        $text = implode("\n", array_slice($lines, $found['start'] - 1, $found['end'] - $found['start'] + 1));
        return "{$path} L{$found['start']}-{$found['end']}:\n" . rtrim($text);
    }

    /**
     * @return array{0: string[], 1: array<int, array{level: int, title: string, start: int, end: int, chars: int}>}
     */
    private function parse(string $path): array
    {
        $full = $this->root . '/' . $path;
        if (!is_file($full)) {
            throw new ToolFailure("{$path} — не файл");
        }
        if ((int) filesize($full) > self::MAX_FILE_BYTES) {
            throw new ToolFailure("{$path} слишком большой для разбора — используй search");
        }
        $lines = Markdown::lines((string) file_get_contents($full));
        return [$lines, Markdown::sections($lines)];
    }

    private static function size(int $chars): string
    {
        return $chars >= 1000 ? round($chars / 1000, 1) . 'K симв.' : $chars . ' симв.';
    }
}
