<?php

declare(strict_types=1);

namespace LocAI\Agent;

/**
 * Сворачивание ранних ходов диалога в одно сообщение-сводку.
 *
 * Когда контекст переваливает за долю `at` от лимита, старые ходы (ход = сообщение пользователя
 * и всё до следующего) целиком убираются из истории — партией, пока не останется около `to`.
 * Вместо них в начале истории одно сообщение:
 *   - итог от модели (цель, что сделано, решения, открытые вопросы) — обновляется при каждой партии;
 *   - все заметки note из свёрнутых ходов — дословно;
 *   - ход: по строке на сообщение с номером #N — что было (вопрос, ответ, инструмент и размер результата).
 * Полный текст любого #N остаётся в ChatArchive: read_chat_message / search_chat.
 *
 * Последние `keepTurns` ходов (включая текущий) не сворачиваются никогда, поэтому пара
 * «вызов инструмента — результат» не разрывается. Сворачивание идёт партиями, а не по одному
 * сообщению: сводка стоит в начале истории, и каждое её изменение заставляет сервер заново
 * обработать всё после неё — редкие крупные партии дешевле частых мелких.
 */
final class ChatFolder
{
    public const MARKER = '[Сводка начала диалога';
    private const INDEX_MAX_LINES = 60;
    private const NOTES_MAX_CHARS = 3000;
    private const SUMMARY_MAX_CHARS = 2500;
    private const TRANSCRIPT_MAX_CHARS = 16000;

    private const SUMMARIZE_PROMPT = <<<TXT
        Ты сжимаешь раннюю часть диалога ИИ-агента с пользователем, чтобы агент мог продолжать работу
        без неё. Напиши сводку по-русски, не длиннее 15 строк:
        - цель и задачи пользователя;
        - что сделано: какие файлы прочитаны или изменены и зачем, какие команды запускались, итоги;
        - принятые решения и выясненные факты (конкретно: имена, пути, значения);
        - что осталось открытым.
        Ссылайся на номера сообщений #N, где искать подробности. Не пересказывай содержимое файлов,
        не выдумывай того, чего нет в тексте. Если дана предыдущая сводка — объедини её с новыми
        сообщениями в одну сводку.
        TXT;

    private string $summary = '';
    /** @var string[] */
    private array $index = [];
    /** @var string[] */
    private array $notes = [];
    private int $firstId = 0;
    private int $lastId = 0;
    private int $droppedLines = 0;

    public function __construct(
        private float $at = 0.6,
        private float $to = 0.3,
        private int $keepTurns = 2,
        private bool $useLlm = true,
    ) {
        $this->keepTurns = max(1, $keepTurns);
        $this->to = min($this->to, $this->at);
    }

    public function at(): float
    {
        return $this->at;
    }

    public function to(): float
    {
        return $this->to;
    }

    public function keepTurns(): int
    {
        return $this->keepTurns;
    }

    public function useLlm(): bool
    {
        return $this->useLlm;
    }

    public function hasSummary(): bool
    {
        return $this->lastId > 0;
    }

    public function reset(): void
    {
        $this->summary = '';
        $this->index = [];
        $this->notes = [];
        $this->firstId = 0;
        $this->lastId = 0;
        $this->droppedLines = 0;
    }

    /**
     * Начала ходов: индексы сообщений пользователя в истории.
     * @return int[]
     */
    public static function turnStarts(array $history): array
    {
        $starts = [];
        foreach ($history as $i => $m) {
            if (($m['role'] ?? '') === 'user') {
                $starts[] = $i;
            }
        }
        return $starts;
    }

    /**
     * Принять свёрнутую партию: обновить ход, заметки и итог.
     * $summarize(string $prompt): string — вызов модели; null — итог не обновлять (только ход и заметки).
     *
     * @param array<int, array> $batch сообщения истории (в контексте — возможно, уже сжатые)
     * @param int[] $ids их номера в архиве
     * @return string|null ошибка при обращении к модели за итогом (ход и заметки всё равно обновлены)
     */
    public function absorb(array $batch, array $ids, ChatArchive $archive, ?callable $summarize): ?string
    {
        if ($batch === []) {
            return null;
        }
        $this->firstId = $this->firstId ?: (int) $ids[0];
        $this->lastId = (int) end($ids);

        $calls = [];
        foreach ($ids as $id) {
            foreach ($archive->get($id)['tool_calls'] ?? [] as $c) {
                $calls[(string) ($c['id'] ?? '')] = [
                    (string) ($c['function']['name'] ?? '?'),
                    (string) ($c['function']['arguments'] ?? ''),
                ];
            }
        }

        $transcript = [];
        foreach ($ids as $id) {
            $m = $archive->get($id) ?? [];
            $role = (string) ($m['role'] ?? '');
            $content = (string) ($m['content'] ?? '');

            if ($role === 'user') {
                $this->index[] = "#{$id} user: «" . self::oneLine($content, 140) . '»';
                $transcript[] = "#{$id} Пользователь: " . self::cut($content, 1000);
            } elseif ($role === 'assistant') {
                if (trim($content) !== '') {
                    $this->index[] = "#{$id} ответ: «" . self::oneLine($content, 140) . '»';
                    $transcript[] = "#{$id} Агент: " . self::cut($content, 1000);
                }
                foreach ($m['tool_calls'] ?? [] as $c) {
                    $name = (string) ($c['function']['name'] ?? '');
                    $args = (string) ($c['function']['arguments'] ?? '');
                    if ($name === 'note') {
                        $text = (string) (json_decode($args, true)['text'] ?? $args);
                        $this->notes[] = "#{$id} " . self::oneLine($text, 600);
                        $transcript[] = "#{$id} Агент записал заметку: " . self::cut($text, 600);
                    } else {
                        $transcript[] = "#{$id} Агент вызвал {$name} " . self::cut($args, 300);
                    }
                }
            } elseif ($role === 'tool') {
                [$name, $args] = $calls[(string) ($m['tool_call_id'] ?? '')] ?? ['?', ''];
                if ($name === 'note') {
                    continue; // заметка уже в списке заметок
                }
                $result = str_starts_with($content, 'Ошибка:')
                    ? 'ошибка: ' . self::oneLine(substr($content, strlen('Ошибка:')), 100)
                    : mb_strlen($content) . ' симв.';
                $this->index[] = "#{$id} {$name} " . self::oneLine($args, 90) . " → {$result}";
                $transcript[] = "#{$id} Результат {$name}: " . self::cut($content, 300);
            }
        }

        // Ограничения: старые строки хода и заметки уходят первыми (их всё равно найдёт search_chat)
        if (count($this->index) > self::INDEX_MAX_LINES) {
            $this->droppedLines += count($this->index) - self::INDEX_MAX_LINES;
            $this->index = array_slice($this->index, -self::INDEX_MAX_LINES);
        }
        while ($this->notes !== [] && mb_strlen(implode("\n", $this->notes)) > self::NOTES_MAX_CHARS) {
            array_shift($this->notes);
        }

        if ($summarize === null) {
            return null;
        }
        $text = implode("\n", $transcript);
        if (mb_strlen($text) > self::TRANSCRIPT_MAX_CHARS) {
            $text = '…' . mb_substr($text, -self::TRANSCRIPT_MAX_CHARS);
        }
        $prompt = self::SUMMARIZE_PROMPT . "\n\n"
            . ($this->summary !== '' ? "Предыдущая сводка:\n{$this->summary}\n\n" : '')
            . "Новые сообщения:\n{$text}";
        try {
            $summary = trim((string) $summarize($prompt));
        } catch (\Throwable $e) {
            return $e->getMessage();
        }
        if ($summary !== '') {
            $this->summary = mb_strlen($summary) > self::SUMMARY_MAX_CHARS
                ? mb_substr($summary, 0, self::SUMMARY_MAX_CHARS) . '…'
                : $summary;
        }
        return null;
    }

    /** Сообщение-сводка для начала истории или null, если сворачивать ещё не приходилось */
    public function message(): ?array
    {
        if (!$this->hasSummary()) {
            return null;
        }
        $parts = [
            self::MARKER . ": сообщения #{$this->firstId}–#{$this->lastId} убраны из контекста. "
            . 'Полный текст любого — read_chat_message(id), поиск по ним — search_chat(query).]',
        ];
        $parts[] = "Итог:\n" . ($this->summary !== '' ? $this->summary : '(итог не составлен — см. ход ниже)');
        if ($this->notes !== []) {
            $parts[] = "Заметки (note):\n- " . implode("\n- ", $this->notes);
        }
        $index = $this->index;
        if ($this->droppedLines > 0) {
            array_unshift($index, "… ещё {$this->droppedLines} ранних строк — ищи через search_chat");
        }
        $parts[] = "Ход (#номер — что было):\n" . implode("\n", $index);
        return ['role' => 'user', 'content' => implode("\n\n", $parts)];
    }

    private static function oneLine(string $s, int $max): string
    {
        $s = trim(preg_replace('/\s+/u', ' ', $s) ?? $s);
        return mb_strlen($s) > $max ? mb_substr($s, 0, $max) . '…' : $s;
    }

    private static function cut(string $s, int $max): string
    {
        $s = trim($s);
        return mb_strlen($s) > $max ? mb_substr($s, 0, $max) . '…' : $s;
    }
}
