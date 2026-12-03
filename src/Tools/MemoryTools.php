<?php

declare(strict_types=1);

namespace LocAI\Tools;

use LocAI\Support\Markdown;

/**
 * memory.update — правка служебных .md проекта по разделам: MEMORY.md (память), ISSUE.md (очередь
 * задач и замечаний), JOURNAL.md (журнал), INTERNALS.md (подробности для правок кода). Список файлов — config.php → memory_edit_files.
 *
 * Это единственное место, где модель пишет в проект напрямую, без песочницы (кроме pandoc_convert):
 *  - только файлы из списка, только в корне проекта, не символьные ссылки;
 *  - правка одного раздела: replace (тело раздела), append (в конец), prepend (сразу после заголовка),
 *    create (новый раздел: в конец файла или перед указанным разделом);
 *  - MEMORY.md не больше memory_max_bytes — память целиком уходит в системный промпт;
 *  - запись через временный файл + rename, права существующего файла сохраняются.
 *
 * Системный промпт в этом сеансе не меняется (иначе сервер пересчитает весь контекст): новая память
 * действует со следующего сеанса, об этом сказано в ответе инструмента.
 */
final class MemoryTools
{
    private const HINT = 'Память проекта (MEMORY.md) — только актуальное и важное для каждой задачи: карта, '
        . 'ключевые лимиты, инварианты. Меняй её memory_update по разделам, коротко; подробности — в INTERNALS.md, '
        . 'найденные проблемы и идеи — в ISSUE.md, запись о сделанном — в JOURNAL.md (тоже memory_update). '
        . 'Сначала doc_outline файла.';

    public const MODES = ['replace', 'append', 'prepend', 'create'];

    /** Лимит для файлов, кроме памяти */
    private const OTHER_MAX_BYTES = 262_144;
    private const CONTENT_MAX_CHARS = 16_000;

    private string $root;
    /** @var string[] */
    private array $files;

    /**
     * @param string[] $files разрешённые имена файлов в корне (первый — память)
     */
    public function __construct(
        string $root,
        array $files = ['MEMORY.md', 'ISSUE.md', 'JOURNAL.md', 'INTERNALS.md'],
        private string $memoryFile = 'MEMORY.md',
        private int $memoryMaxBytes = 32768,
    ) {
        $real = realpath($root);
        if ($real === false || !is_dir($real)) {
            throw new \RuntimeException("Корень проекта не найден: {$root}");
        }
        $this->root = rtrim($real, '/');
        $this->files = array_values(array_filter(
            array_map('strval', $files),
            static fn (string $f): bool => $f !== '' && !preg_match('#[/\\\\\0]|\.\.#', $f),
        ));
    }

    public function register(ToolRunner $runner): void
    {
        if ($this->files === []) {
            return;
        }
        $runner->addHandler('memory.update', fn (array $v) => $this->update($v), self::HINT);
        $runner->describeHandler('memory.update', null, [
            'file' => 'Файл: ' . implode(', ', $this->files) . ' (по умолчанию ' . $this->files[0] . ')',
        ]);
    }

    /** @param array<string, mixed> $v */
    private function update(array $v): string
    {
        $file = trim((string) ($v['file'] ?? '')) ?: $this->files[0];
        if (!in_array($file, $this->files, true)) {
            throw new ToolFailure("Править можно только: " . implode(', ', $this->files) . " (не {$file})");
        }
        $mode = strtolower(trim((string) ($v['mode'] ?? 'replace')));
        if (!in_array($mode, self::MODES, true)) {
            throw new ToolFailure('mode: ' . implode(' | ', self::MODES));
        }
        $content = str_replace("\r\n", "\n", (string) ($v['content'] ?? ''));
        if (mb_strlen($content) > self::CONTENT_MAX_CHARS) {
            throw new ToolFailure('content длиннее ' . self::CONTENT_MAX_CHARS . ' символов — правь по разделам');
        }
        $heading = trim((string) ($v['heading'] ?? ''));
        $line = isset($v['line']) && $v['line'] !== '' ? (int) $v['line'] : null;

        $path = $this->root . '/' . $file;
        if (is_link($path)) {
            throw new ToolFailure("{$file} — символьная ссылка, править её нельзя");
        }
        $exists = is_file($path);
        if (!$exists && file_exists($path)) {
            throw new ToolFailure("{$file} — не файл");
        }
        if (!$exists && $mode !== 'create') {
            throw new ToolFailure("{$file} ещё нет — создай его разделом: mode=create, content начинается с заголовка");
        }

        $before = $exists ? (string) file_get_contents($path) : '';
        $lines = $exists ? Markdown::lines($before) : [];
        $sections = Markdown::sections($lines);
        $new = Markdown::lines(rtrim($content, "\n"));
        if (trim($content) === '' && $mode !== 'replace') {
            throw new ToolFailure('Пустой content — нечего записывать');
        }

        if ($mode === 'create') {
            [$lines, $what] = $this->create($lines, $sections, $new, $heading, $line, $file);
        } else {
            $section = $this->target($sections, $heading, $line, $file);
            [$lines, $what] = $this->edit($lines, $section, $new, $mode);
        }

        $after = rtrim(implode("\n", $lines), "\n") . "\n";
        $limit = $file === $this->memoryFile ? $this->memoryMaxBytes : self::OTHER_MAX_BYTES;
        if ($limit > 0 && strlen($after) > $limit) {
            throw new ToolFailure(sprintf(
                '%s станет %d байт — больше лимита %d. Сократи текст, перенеси подробности в ISSUE.md или README.md.',
                $file, strlen($after), $limit,
            ));
        }
        if ($after === $before) {
            return "{$file}: без изменений ({$what} уже такой).";
        }
        $this->write($path, $after);

        $note = $file === $this->memoryFile
            ? ' Новая память попадёт в системный промпт со следующего сеанса; в этом сеансе продолжай с тем, что знаешь.'
            : '';
        return sprintf('%s: %s (%d → %d байт).%s', $file, $what, strlen($before), strlen($after), $note);
    }

    /** @return array{level: int, title: string, start: int, end: int, chars: int} */
    private function target(array $sections, string $heading, ?int $line, string $file): array
    {
        if ($line !== null) {
            $s = Markdown::atLine($sections, $line);
            if ($s === null) {
                throw new ToolFailure("Строка {$line} не попадает ни в один раздел {$file}");
            }
            return $s;
        }
        if ($heading === '') {
            throw new ToolFailure('Укажи heading (заголовок раздела) или line (строка из doc_outline)');
        }
        return Markdown::find($sections, $heading, $file);
    }

    /**
     * replace / append / prepend внутри раздела. Заголовки уровня раздела и выше в content запрещены —
     * они сломали бы соседние разделы (для нового раздела — create).
     * @return array{0: string[], 1: string}
     */
    private function edit(array $lines, array $s, array $new, string $mode): array
    {
        // модель часто повторяет заголовок раздела в начале content — он уже есть
        if ($new !== [] && preg_match('/^\s{0,3}#{1,6}\s/', $new[0]) && Markdown::norm($new[0]) === Markdown::norm($s['title'])) {
            array_shift($new);
            while ($new !== [] && trim($new[0]) === '') {
                array_shift($new);
            }
        }
        foreach (Markdown::sections($new) as $sub) {
            if ($sub['level'] <= $s['level']) {
                throw new ToolFailure("В content заголовок «{$sub['title']}» уровня {$sub['level']} — не выше подраздела "
                    . "«{$s['title']}» (уровень " . ($s['level'] + 1) . '+). Новый раздел — mode=create.');
            }
        }

        $head = $s['start'];          // индекс строки сразу после заголовка
        $end = $s['end'];             // последняя строка раздела (номер с 1) = индекс следующей строки
        $body = array_slice($lines, $head, $end - $head);
        $tailBlank = 0;               // пустые строки-разделители перед следующим разделом
        for ($i = count($body) - 1; $i >= 0 && trim($body[$i]) === ''; $i--) {
            $tailBlank++;
        }
        $core = array_slice($body, 0, count($body) - $tailBlank);
        $lead = 0;
        while ($lead < count($core) && trim($core[$lead]) === '') {
            $lead++;
        }
        $core = array_slice($core, $lead);

        $core = match ($mode) {
            'replace' => $new,
            'append'  => $core === [] ? $new : [...$core, ...$new],
            'prepend' => $core === [] ? $new : [...$new, ...$core],
        };
        $isLast = $end >= count($lines);
        $body = [''];
        if ($core !== []) {
            $body = ['', ...$core, ''];
        }
        if ($isLast) {
            array_pop($body);
        }
        array_splice($lines, $head, $end - $head, $body);

        $verb = ['replace' => 'раздел заменён', 'append' => 'дописано в конец раздела', 'prepend' => 'дописано в начало раздела'][$mode];
        return [$lines, "«{$s['title']}» — {$verb}"];
    }

    /**
     * Новый раздел: content начинается с заголовка; вставка перед разделом heading/line или в конец файла.
     * @return array{0: string[], 1: string}
     */
    private function create(array $lines, array $sections, array $new, string $heading, ?int $line, string $file): array
    {
        $own = Markdown::sections($new);
        if ($own === [] || $own[0]['start'] !== 1) {
            throw new ToolFailure('mode=create: content должен начинаться с заголовка нового раздела (например «## 10. Название»)');
        }
        foreach ($sections as $s) {
            if ($s['level'] === $own[0]['level'] && Markdown::norm($s['title']) === Markdown::norm($own[0]['title'])) {
                throw new ToolFailure("Раздел «{$s['title']}» уже есть (L{$s['start']}) — правь его mode=replace/append");
            }
        }
        while ($lines !== [] && trim(end($lines)) === '') {
            array_pop($lines);
        }
        if ($heading === '' && $line === null) {
            $lines = $lines === [] ? $new : [...$lines, '', ...$new];
            return [$lines, "новый раздел «{$own[0]['title']}» в конце файла"];
        }
        $before = $this->target($sections, $heading, $line, $file);
        array_splice($lines, $before['start'] - 1, 0, [...$new, '']);
        return [$lines, "новый раздел «{$own[0]['title']}» перед «{$before['title']}»"];
    }

    private function write(string $path, string $text): void
    {
        $tmp = $path . '.locai-' . bin2hex(random_bytes(4)) . '.tmp';
        if (@file_put_contents($tmp, $text) !== strlen($text)) {
            @unlink($tmp);
            throw new ToolFailure('Не удалось записать ' . basename($path));
        }
        if (is_file($path)) {
            @chmod($tmp, fileperms($path) & 0777);
        }
        if (!rename($tmp, $path)) {
            @unlink($tmp);
            throw new ToolFailure('Не удалось сохранить ' . basename($path));
        }
    }
}
