<?php

declare(strict_types=1);

namespace LocAI\Agent;

/**
 * Память проекта — MEMORY.md: самодокументация (карта файлов, константы, инварианты). Очередь задач — ISSUE.md.
 *
 * Читается при старте агента и дописывается к системному промпту, чтобы контекст не терялся
 * после перезапуска: модель сразу знает проект и не тратит шаги на его обход.
 *
 * Блок постоянен между запросами и идёт сразу после базового промпта — начало контекста
 * по-прежнему первое, переиспользование его сервером (REUSED у Strata) не рвётся.
 * Размер ограничен, чтобы память не съела окно модели: лишнее обрезается по границе строки,
 * и модель видит пометку, что остальное — в файле.
 *
 * Журнал изменений — отдельный файл JOURNAL.md (в корне, в память не попадает): история правок
 * растёт со временем, а память должна оставаться актуальным состоянием проекта. Модель читает
 * JOURNAL.md инструментами, когда ей нужна история.
 */
final class ProjectMemory
{
    /** Файл памяти в корне проекта (имя можно сменить в config.php) */
    public const FILE = 'MEMORY.md';

    /** Сколько байт памяти добавляем к системному промпту (0 — память не подгружать) */
    public const MAX_BYTES = 32768;

    /** Грубая оценка токенов: символов на токен (как в BaseAgent) */
    private const CHARS_PER_TOKEN = 3.0;

    private const HEADER = 'Память проекта (файл MEMORY.md в корне) — контекст о проекте: карта файлов, '
        . 'ключевые константы, инварианты безопасности. Учитывай её в ответах и в правках. '
        . 'Не в памяти (читай doc_outline/doc_section по необходимости): README.md — руководство, '
        . 'INTERNALS.md — все константы и детали песочницы, ISSUE.md — открытые задачи, JOURNAL.md — история. '
        . 'Перед работой над кодом проекта (правка, улучшение, поиск ошибки) открой раздел «Open» в ISSUE.md '
        . '(doc_outline → doc_section): нет ли там уже этой задачи или связанной проблемы, учти её; '
        . 'сделал пункт — убери его из «Open» и запиши в JOURNAL.md.';

    private const FOOTER = 'После правок файлов проекта: memory_update — строка в JOURNAL.md (что сделано и как проверено), '
        . 'найденные проблемы и идеи — в ISSUE.md, MEMORY.md — только если изменились карта, константы или инварианты. '
        . 'Код возвращай в проект через sandbox_export.';

    private function __construct(
        /** путь к файлу в проекте */
        public readonly string $path,
        /** текст, который уходит в системный промпт (возможно, обрезанный) */
        public readonly string $text,
        /** размер файла в байтах (до обрезки) */
        public readonly int $bytes,
        public readonly bool $truncated,
    ) {
    }

    /**
     * Прочитать память проекта из корня.
     * null — файла нет, имя недопустимо, файл пустой, недоступен или лимит выставлен в 0.
     *
     * @param string      $root     корень проекта (там же, где работают инструменты)
     * @param string      $filename имя файла памяти, только имя без пути
     * @param int|null    $maxBytes лимит текста в байтах (config.php: memory_max_bytes)
     */
    public static function load(string $root, string $filename = self::FILE, ?int $maxBytes = null): ?self
    {
        if ($root === '' || str_contains($filename, '/') || str_contains($filename, '\\')
            || str_contains($filename, '..') || trim($filename) === '') {
            return null;
        }
        $limit = max(0, $maxBytes ?? self::MAX_BYTES);
        if ($limit === 0) {
            return null;
        }

        $path = rtrim($root, '/\\') . '/' . $filename;
        if (!is_file($path) || !is_readable($path)) {
            return null;
        }
        $full = @file_get_contents($path);
        if (!is_string($full) || trim($full) === '') {
            return null;
        }

        $bytes = strlen($full);
        $truncated = $bytes > $limit;
        $text = $full;
        if ($truncated) {
            // mb_strcut: режет по байтам, не ломая многобайтовые символы
            $cut = mb_strcut($full, 0, $limit, 'UTF-8');
            $nl = strrpos($cut, "\n");
            if ($nl !== false) {
                $cut = substr($cut, 0, $nl); // по границе строки
            }
            $text = rtrim($cut) . "\n\n[Память обрезана по лимиту " . self::human($limit)
                . "; остальное — в файле {$filename}: читай его инструментами.]";
        }

        return new self($path, $text, $bytes, $truncated);
    }

    /** Дописать память к системному промпту (постоянный блок, идёт сразу за базовым промптом) */
    public function appendTo(string $system): string
    {
        $block = $system === '' ? self::HEADER : $system . "\n\n" . self::HEADER;
        return $block . "\n\n" . $this->text . "\n\n" . self::FOOTER;
    }

    /** Одна строка для консоли: что загружено и сколько это стоит в контексте */
    public function describe(): string
    {
        $tokens = (int) ceil(mb_strlen($this->text, 'UTF-8') / self::CHARS_PER_TOKEN);
        $line = "{$this->path} — {$this->bytes} Б, ~{$tokens} токенов в системном промпте";
        return $this->truncated ? $line . ' (обрезано по лимиту)' : $line;
    }

    private static function human(int $bytes): string
    {
        return $bytes >= 1024 ? round($bytes / 1024, 1) . ' КБ' : $bytes . ' Б';
    }
}
