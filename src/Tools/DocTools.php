<?php

declare(strict_types=1);

namespace LocAI\Tools;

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
            // Раздел, начинающийся на этой строке, иначе самый вложенный, который её содержит
            $found = null;
            foreach ($sections as $s) {
                if ($s['start'] === $line) {
                    $found = $s;
                    break;
                }
                if ($s['start'] <= $line && $line <= $s['end']) {
                    $found = $s;
                }
            }
            if ($found === null) {
                throw new ToolFailure("Строка {$line} не попадает ни в один раздел {$path} (строк: " . count($lines) . ')');
            }
        } elseif ($heading !== null && trim($heading) !== '') {
            $found = self::byHeading($sections, $heading, $path);
        } else {
            throw new ToolFailure('Укажи heading (текст заголовка) или line (номер строки из doc_outline)');
        }

        $text = implode("\n", array_slice($lines, $found['start'] - 1, $found['end'] - $found['start'] + 1));
        return "{$path} L{$found['start']}-{$found['end']}:\n" . rtrim($text);
    }

    private static function byHeading(array $sections, string $heading, string $path): array
    {
        $norm = static fn (string $s): string => mb_strtolower(trim(preg_replace('/\s+/u', ' ', ltrim($s, "# \t")) ?? $s));
        $want = $norm($heading);

        $exact = array_values(array_filter($sections, static fn ($s) => $norm($s['title']) === $want));
        if (count($exact) >= 1) {
            return $exact[0];
        }
        $partial = array_values(array_filter($sections, static fn ($s) => str_contains($norm($s['title']), $want)));
        if (count($partial) === 1) {
            return $partial[0];
        }
        $list = static fn (array $ss): string => implode('; ', array_map(
            static fn ($s) => "L{$s['start']} {$s['title']}",
            array_slice($ss, 0, 30),
        ));
        if ($partial !== []) {
            throw new ToolFailure("Подходит несколько разделов — уточни heading или укажи line: " . $list($partial));
        }
        throw new ToolFailure("Раздела «{$heading}» в {$path} нет. Разделы: " . $list($sections));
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
        $content = mb_scrub((string) file_get_contents($full), 'UTF-8');
        $lines = explode("\n", str_replace("\r\n", "\n", $content));

        $sections = [];
        $fence = null;
        foreach ($lines as $i => $l) {
            if (preg_match('/^\s{0,3}(```|~~~)/', $l, $m)) {
                $fence = $fence === null ? $m[1] : ($fence === $m[1] ? null : $fence);
                continue;
            }
            if ($fence === null && preg_match('/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u', $l, $m)) {
                $sections[] = ['level' => strlen($m[1]), 'title' => $m[2], 'start' => $i + 1, 'end' => count($lines), 'chars' => 0];
            }
        }
        // Конец раздела — строка перед следующим заголовком того же или более высокого уровня
        foreach ($sections as $k => $s) {
            for ($j = $k + 1; $j < count($sections); $j++) {
                if ($sections[$j]['level'] <= $s['level']) {
                    $sections[$k]['end'] = $sections[$j]['start'] - 1;
                    break;
                }
            }
            $slice = array_slice($lines, $s['start'] - 1, $sections[$k]['end'] - $s['start'] + 1);
            $sections[$k]['chars'] = mb_strlen(implode("\n", $slice));
        }
        return [$lines, $sections];
    }

    private static function size(int $chars): string
    {
        return $chars >= 1000 ? round($chars / 1000, 1) . 'K симв.' : $chars . ' симв.';
    }
}
