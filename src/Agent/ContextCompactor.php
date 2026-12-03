<?php

declare(strict_types=1);

namespace LocAI\Agent;

/**
 * Сжатие истории диалога: большие результаты инструментов видны модели один шаг, потом убираются.
 *
 * Модель видит результат инструмента в запросе сразу после вызова. Как только она на него ответила
 * (в истории после результата появилось её сообщение), полный текст больше не нужен: нужное она
 * сохранила заметкой (инструмент note) или использовала. Тогда:
 *  - результат длиннее $maxChars заменяется короткой пометкой: что это было, сколько весило,
 *    первая строка и как перечитать нужное место точечно;
 *  - длинные строковые аргументы её уже выполненных вызовов (содержимое sandbox_put_file, код
 *    sandbox_run) заменяются пометкой — файл уже записан, текст в контексте не нужен.
 * Аргументы note не трогаются никогда: заметки — это и есть то, что модель решила запомнить.
 *
 * Сжатое повторно не сжимается (узнаётся по префиксу), поэтому вызывать можно перед каждым запросом.
 * Последний ответ модели и всё после него не трогается: свежие результаты она ещё не видела.
 */
final class ContextCompactor
{
    public const STUB_PREFIX = '[Убрано из контекста';
    /** Аргументы короче этого не сжимаются: пути, команды, короткие параметры нужны модели для ориентира */
    public const ARG_MAX_CHARS = 300;
    /** Инструменты, чьи аргументы не сжимаются */
    public const KEEP_ARGS = ['note'];

    /**
     * @param array<int, array> $history сообщения без системного промпта
     * @param int[] $ids номера сообщений в архиве (параллельно $history) — для ссылки read_chat_message
     * @return array{0: array<int, array>, 1: int, 2: int} [новая история, убрано символов, сжато элементов]
     */
    public static function compact(array $history, int $maxChars, array $ids = []): array
    {
        if ($maxChars <= 0) {
            return [$history, 0, 0];
        }
        $lastAssistant = null;
        foreach ($history as $i => $m) {
            if (($m['role'] ?? '') === 'assistant') {
                $lastAssistant = $i;
            }
        }
        if ($lastAssistant === null) {
            return [$history, 0, 0];
        }

        // id вызова → [имя инструмента, аргументы] — для понятной пометки
        $calls = [];
        foreach ($history as $m) {
            foreach ($m['tool_calls'] ?? [] as $c) {
                $calls[(string) ($c['id'] ?? '')] = [
                    (string) ($c['function']['name'] ?? '?'),
                    (string) ($c['function']['arguments'] ?? ''),
                ];
            }
        }

        $removed = 0;
        $count = 0;
        foreach ($history as $i => $m) {
            if ($i >= $lastAssistant) {
                break;
            }
            $role = $m['role'] ?? '';

            if ($role === 'tool') {
                $content = (string) ($m['content'] ?? '');
                $len = mb_strlen($content);
                if ($len <= $maxChars || str_starts_with($content, self::STUB_PREFIX)) {
                    continue;
                }
                [$name, $args] = $calls[(string) ($m['tool_call_id'] ?? '')] ?? ['?', ''];
                $stub = self::stub($name, $args, $content, $len, isset($ids[$i]) ? (int) $ids[$i] : null);
                $history[$i]['content'] = $stub;
                $removed += $len - mb_strlen($stub);
                $count++;
                continue;
            }

            if ($role === 'assistant' && !empty($m['tool_calls'])) {
                foreach ($m['tool_calls'] as $k => $c) {
                    $name = (string) ($c['function']['name'] ?? '');
                    $args = $c['function']['arguments'] ?? '';
                    if (in_array($name, self::KEEP_ARGS, true) || !is_string($args) || mb_strlen($args) <= self::ARG_MAX_CHARS) {
                        continue;
                    }
                    $decoded = json_decode($args, true);
                    if (!is_array($decoded)) {
                        continue;
                    }
                    $changed = false;
                    foreach ($decoded as $key => $value) {
                        if (is_string($value) && mb_strlen($value) > self::ARG_MAX_CHARS
                            && !str_starts_with($value, self::STUB_PREFIX)) {
                            $decoded[$key] = self::STUB_PREFIX . ': ' . mb_strlen($value) . ' симв., уже выполнено]';
                            $changed = true;
                        }
                    }
                    if ($changed) {
                        $new = json_encode($decoded, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
                        $history[$i]['tool_calls'][$k]['function']['arguments'] = $new;
                        $removed += mb_strlen($args) - mb_strlen($new);
                        $count++;
                    }
                }
            }
        }
        return [$history, $removed, $count];
    }

    private static function stub(string $name, string $args, string $content, int $len, ?int $id = null): string
    {
        $argsShort = mb_strlen($args) > 160 ? mb_substr($args, 0, 160) . '…' : $args;
        $first = trim((string) strtok($content, "\n"));
        if (mb_strlen($first) > 160) {
            $first = mb_substr($first, 0, 160) . '…';
        }
        $full = $id !== null ? " Полный текст: read_chat_message(id={$id})." : '';
        return self::STUB_PREFIX . ($id !== null ? " #{$id}" : '') . ": результат {$name} {$argsShort} — {$len} симв., ты его уже видел. "
            . "Начало: «{$first}». Нужное из него должно быть в твоих заметках (note); если чего-то не хватает — "
            . "перечитай точечно (doc_section, search, head_file), а не целиком.{$full}]";
    }
}
