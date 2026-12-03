<?php

declare(strict_types=1);

namespace LocAI\Support;

use LocAI\Tools\ToolFailure;

/**
 * Разделы .md-файла: заголовки вне блоков кода (``` / ~~~), границы раздела, поиск по заголовку.
 * Общий разбор для doc_outline/doc_section (чтение) и memory_update (правка).
 */
final class Markdown
{
    /** @return string[] строки без \r */
    public static function lines(string $content): array
    {
        return explode("\n", str_replace("\r\n", "\n", mb_scrub($content, 'UTF-8')));
    }

    /**
     * Разделы: start/end — номера строк с 1, end — строка перед следующим заголовком того же
     * или более высокого уровня (раздел включает подразделы).
     * @param string[] $lines
     * @return array<int, array{level: int, title: string, start: int, end: int, chars: int}>
     */
    public static function sections(array $lines): array
    {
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
        return $sections;
    }

    /**
     * Раздел по тексту заголовка: точное совпадение (без #, регистра и лишних пробелов),
     * иначе единственное частичное. Несколько или ни одного — ToolFailure со списком разделов.
     * @param array<int, array{level: int, title: string, start: int, end: int, chars: int}> $sections
     * @return array{level: int, title: string, start: int, end: int, chars: int}
     */
    public static function find(array $sections, string $heading, string $path): array
    {
        $want = self::norm($heading);
        foreach ($sections as $s) {
            if (self::norm($s['title']) === $want) {
                return $s;
            }
        }
        $partial = array_values(array_filter($sections, static fn ($s) => str_contains(self::norm($s['title']), $want)));
        if (count($partial) === 1) {
            return $partial[0];
        }
        $list = static fn (array $ss): string => implode('; ', array_map(
            static fn ($s) => "L{$s['start']} {$s['title']}",
            array_slice($ss, 0, 30),
        ));
        if ($partial !== []) {
            throw new ToolFailure('Подходит несколько разделов — уточни heading или укажи line: ' . $list($partial));
        }
        throw new ToolFailure("Раздела «{$heading}» в {$path} нет. Разделы: " . ($sections === [] ? 'нет заголовков' : $list($sections)));
    }

    /** Раздел, начинающийся на строке, иначе самый вложенный, который её содержит */
    public static function atLine(array $sections, int $line): ?array
    {
        $found = null;
        foreach ($sections as $s) {
            if ($s['start'] === $line) {
                return $s;
            }
            if ($s['start'] <= $line && $line <= $s['end']) {
                $found = $s;
            }
        }
        return $found;
    }

    public static function norm(string $s): string
    {
        return mb_strtolower(trim(preg_replace('/\s+/u', ' ', ltrim($s, "# \t")) ?? $s));
    }
}
