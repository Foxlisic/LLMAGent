<?php

declare(strict_types=1);

namespace LocAI\Agent;

/**
 * Архив сообщений сеанса: каждое сообщение истории получает постоянный номер #N и хранится
 * в исходном виде — до сжатия (ContextCompactor) и сворачивания (ChatFolder).
 *
 * Из контекста модели сообщение может исчезнуть, но по номеру его всегда можно достать
 * (read_chat_message) или найти (search_chat). Архив живёт в памяти процесса.
 */
final class ChatArchive
{
    /** @var array<int, array> номер => исходное сообщение */
    private array $messages = [];
    private int $next = 1;

    /** Добавить сообщение, вернуть его номер */
    public function add(array $message): int
    {
        $id = $this->next++;
        $this->messages[$id] = $message;
        return $id;
    }

    public function get(int $id): ?array
    {
        return $this->messages[$id] ?? null;
    }

    /** Убрать сообщения с номерами >= $fromId (откат неудачного вопроса) */
    public function truncate(int $fromId): void
    {
        foreach (array_keys($this->messages) as $id) {
            if ($id >= $fromId) {
                unset($this->messages[$id]);
            }
        }
        $this->next = min($this->next, $fromId);
    }

    public function clear(): void
    {
        $this->messages = [];
        $this->next = 1;
    }

    public function count(): int
    {
        return count($this->messages);
    }

    /** Имя инструмента по id вызова (для подписей результатов) */
    public function toolName(string $callId): ?string
    {
        foreach ($this->messages as $m) {
            foreach ($m['tool_calls'] ?? [] as $c) {
                if ((string) ($c['id'] ?? '') === $callId) {
                    return (string) ($c['function']['name'] ?? '');
                }
            }
        }
        return null;
    }

    /** Сообщение целиком как текст: роль, вызовы инструментов, содержимое */
    public function render(int $id): ?string
    {
        $m = $this->get($id);
        if ($m === null) {
            return null;
        }
        $role = (string) ($m['role'] ?? '?');
        if ($role === 'tool') {
            $name = $this->toolName((string) ($m['tool_call_id'] ?? '')) ?? '?';
            return "#{$id} результат {$name}:\n" . (string) ($m['content'] ?? '');
        }
        $out = "#{$id} {$role}:";
        $content = (string) ($m['content'] ?? '');
        if ($content !== '') {
            $out .= "\n" . $content;
        }
        foreach ($m['tool_calls'] ?? [] as $c) {
            $out .= "\n→ " . ($c['function']['name'] ?? '?') . ' ' . ($c['function']['arguments'] ?? '');
        }
        return $out;
    }

    /**
     * Поиск подстроки (без учёта регистра) по всем сообщениям.
     * @return array<int, string> номер => фрагмент вокруг совпадения
     */
    public function search(string $query, int $limit = 15): array
    {
        $query = trim($query);
        if ($query === '') {
            return [];
        }
        $hits = [];
        foreach (array_keys($this->messages) as $id) {
            $text = (string) $this->render($id);
            $pos = mb_stripos($text, $query);
            if ($pos === false) {
                continue;
            }
            $start = max(0, $pos - 70);
            $snippet = preg_replace('/\s+/u', ' ', mb_substr($text, $start, 180)) ?? '';
            $hits[$id] = ($start > 0 ? '…' : '') . trim($snippet) . '…';
            if (count($hits) >= $limit) {
                break;
            }
        }
        return $hits;
    }
}
