<?php

declare(strict_types=1);

namespace LocAI\Agent;

use LocAI\Llm\Client;
use LocAI\Llm\Response;
use LocAI\Tools\ToolRunner;

/**
 * Основа для агентов: системный промпт + история диалога поверх Client
 * и цикл вызова инструментов (модель просит инструмент → выполняем → отдаём результат → снова модель).
 *
 * Системный промпт и список инструментов идут первыми и не меняются между запросами —
 * так Strata может повторно использовать уже обработанное начало контекста (столбец REUSED).
 */
abstract class BaseAgent
{
    /** Сколько токенов оставлять свободными, когда решаем, звать ли ещё инструменты */
    private const TOOL_RESERVE_TOKENS = 2000;

    private const TOOLS_HINT = <<<TXT

        У тебя есть инструменты. Пути к файлам проекта — относительно корня проекта.
        Если инструмент вернул ошибку (например, файл слишком большой), не повторяй тот же вызов —
        выбери другой подходящий инструмент из доступных. Если результат обрезан — сузь запрос.
        Когда данных достаточно — отвечай, не вызывая инструменты.
        Не пересказывай в ответе содержимое файлов целиком: созданные и изменённые файлы уже лежат на месте.
        В ответе кратко перечисли, какие файлы и что в них изменено.
        TXT;

    private const ARCHIVE_HINT = 'У сообщений диалога есть постоянные номера #N (они видны в сводке начала диалога '
        . 'и в пометках «Убрано из контекста»). Полный текст убранного сообщения — read_chat_message(id), '
        . 'поиск по всем сообщениям сеанса — search_chat(query). Доставай только то, что нужно сейчас.';

    /** Сколько символов сообщения отдаёт read_chat_message за раз */
    private const READ_CHUNK = 6000;

    private const LIMIT_NOTES = [
        'steps'   => 'Лимит вызовов инструментов на этот вопрос исчерпан, инструменты больше недоступны. '
            . 'Ответь пользователю сейчас по уже собранным данным: что удалось выяснить или сделать, '
            . 'что не получилось и почему.',
        'context' => 'Контекст почти заполнен, инструменты больше недоступны. Ответь пользователю сейчас '
            . 'по уже собранным данным: что удалось выяснить или сделать, что не получилось и почему.',
    ];

    /** @var array<int, array> история без системного промпта (и без сводки свёрнутого начала) */
    protected array $history = [];
    /** @var int[] номера сообщений истории в архиве — параллельно $history */
    protected array $ids = [];
    /** Все сообщения сеанса в исходном виде, с постоянными номерами #N */
    protected ?ChatArchive $archive = null;
    /** Сворачивание ранних ходов в сводку; null — выключено */
    protected ?ChatFolder $folder = null;
    /** @var (callable(string): void)|null сообщения о работе с контекстом (свёрнуто, сводка не удалась) */
    protected $onNotice = null;

    protected ?ToolRunner $tools = null;
    protected int $maxToolSteps = 8;
    protected int $contextTokens = 128000;
    protected float $contextFill = 0.8;
    /** Символов на токен: грубая оценка, уточняется по usage от сервера */
    protected float $charsPerToken = 3.0;
    /** Память проекта (MEMORY.md): постоянный блок в конце системного промпта */
    protected ?ProjectMemory $memory = null;
    /** Результаты инструментов длиннее этого (символов) убираются из истории после просмотра; 0 — не сжимать */
    protected int $compactChars = 2000;
    /** Сколько символов убрано сжатием за последний вопрос (для статистики) */
    protected int $compactedChars = 0;
    /** @var (callable(string, string, string): void)|null */
    protected $onTool = null;

    /**
     * @param array<string, mixed> $options параметры генерации для всех запросов агента
     */
    public function __construct(
        protected Client $client,
        protected array $options = [],
    ) {
    }

    abstract protected function systemPrompt(): string;

    /** Подключить инструменты. $maxSteps — сколько раундов вызовов на один вопрос */
    public function useTools(?ToolRunner $tools, int $maxSteps = 8): static
    {
        $this->tools = $tools;
        $this->maxToolSteps = $maxSteps;
        $this->registerAgentTools();
        return $this;
    }

    /**
     * Сжатие контекста: результаты инструментов длиннее $chars видны модели один шаг,
     * затем заменяются пометкой (ContextCompactor). 0 — не сжимать.
     */
    public function setCompaction(int $chars): static
    {
        $this->compactChars = max(0, $chars);
        $this->registerAgentTools();
        return $this;
    }

    /** Сколько символов контекста освободило сжатие за последний вопрос */
    public function compactedChars(): int
    {
        return $this->compactedChars;
    }

    /**
     * Инструмент note (handler agent.note): модель сохраняет выжимку из прочитанного.
     * Заметка живёт в аргументах её вызова в истории — их сжатие не трогает.
     */
    /**
     * Сворачивание ранних ходов диалога (ChatFolder): когда контекст больше $at от лимита,
     * старые ходы партией заменяются сводкой, пока не останется около $to. $keepTurns последних
     * ходов (с текущим) не сворачиваются. $useLlm — итог сводки пишет модель (один запрос на партию),
     * иначе в сводке только заметки и ход по номерам. $at <= 0 — выключено.
     */
    public function setFolding(float $at, float $to = 0.3, int $keepTurns = 2, bool $useLlm = true): static
    {
        $this->folder = $at > 0 ? new ChatFolder($at, $to, $keepTurns, $useLlm) : null;
        $this->registerAgentTools();
        return $this;
    }

    /** Обработчик сообщений о контексте: ($text) — например «свёрнуто #1–#40» */
    public function onNotice(?callable $callback): static
    {
        $this->onNotice = $callback;
        return $this;
    }

    public function archive(): ChatArchive
    {
        return $this->archive ??= new ChatArchive();
    }

    /**
     * Инструменты самого агента: note (заметка), read_chat_message и search_chat (архив сообщений).
     * Заметка живёт в аргументах её вызова в истории — их сжатие не трогает.
     */
    private function registerAgentTools(): void
    {
        if ($this->tools === null) {
            return;
        }
        $this->tools->addHandler(
            'agent.read_message',
            fn (array $v): string => $this->readMessage((int) ($v['id'] ?? 0), (int) ($v['offset'] ?? 0)),
            self::ARCHIVE_HINT,
        );
        $this->tools->addHandler(
            'agent.search_chat',
            fn (array $v): string => $this->searchChat((string) ($v['query'] ?? '')),
            self::ARCHIVE_HINT,
        );
        $hint = $this->compactChars > 0
            ? "Большие результаты инструментов (длиннее {$this->compactChars} символов) ты видишь только на "
                . 'следующем шаге — потом они убираются из контекста. Поэтому, прочитав документацию или большой '
                . 'файл, сразу сохрани через note только то, что понадобится дальше: конкретные факты, имена, '
                . 'пути, строки, решения — коротко, без пересказа. Остальное отбрось.'
            : 'Важные факты из прочитанного можно сохранить через note — коротко, только нужное дальше.';
        $this->tools->addHandler(
            'agent.note',
            static fn (array $v): string => 'Заметка сохранена (' . mb_strlen((string) ($v['text'] ?? '')) . ' симв.).',
            $hint,
        );
    }

    /** Окно модели и доля, после которой инструменты больше не вызываются */
    public function setContext(int $tokens, float $fill = 0.8): static
    {
        $this->contextTokens = $tokens;
        $this->contextFill = $fill;
        return $this;
    }

    /**
     * Память проекта (ProjectMemory::load()) — дописывается к системному промпту.
     * Блок постоянен между запросами, поэтому начало контекста по-прежнему переиспользуется сервером.
     */
    public function useMemory(?ProjectMemory $memory): static
    {
        $this->memory = $memory;
        return $this;
    }

    /** Обработчик для логов: ($name, $argsJson, $result) после каждого вызова инструмента */
    public function onTool(?callable $callback): static
    {
        $this->onTool = $callback;
        return $this;
    }

    /**
     * Отправить сообщение пользователя и получить итоговый ответ (после всех вызовов инструментов).
     * С $onDelta — потоково (см. Client::stream), без — ответ целиком.
     */
    public function ask(string $text, ?callable $onDelta = null): Response
    {
        $markId = $this->push(['role' => 'user', 'content' => $text]);
        $this->compactedChars = 0;

        try {
            for ($step = 0; ; $step++) {
                // Результаты, которые модель уже видела и на которые ответила, — из контекста
                [$this->history, $removed] = ContextCompactor::compact($this->history, $this->compactChars, $this->ids);
                $this->compactedChars += $removed;
                // Контекст всё равно велик — ранние ходы партией в сводку
                if ($this->folder !== null && $this->contextUsed() > $this->folder->at() * $this->contextLimit()) {
                    $this->fold();
                }

                // Лимит: шагов или контекста. Тогда последний запрос — без инструментов и с объяснением
                $limit = null;
                if ($this->tools !== null && $step > 0) {
                    if ($step >= $this->maxToolSteps) {
                        $limit = 'steps';
                    } elseif ($this->remainingTokens() <= self::TOOL_RESERVE_TOKENS) {
                        $limit = 'context';
                    }
                }
                $withTools = $this->tools !== null && $limit === null;

                $options = $this->options;
                if ($withTools) {
                    $options['tools'] = $this->tools->apiTools();
                }
                $messages = $this->messages();
                if ($limit !== null) {
                    // только для этого запроса, в историю не пишем
                    $messages[] = ['role' => 'user', 'content' => self::LIMIT_NOTES[$limit]];
                }

                $response = $onDelta !== null
                    ? $this->client->stream($messages, $onDelta, $options)
                    : $this->client->chat($messages, $options);
                $this->calibrate($messages, $options, $response);

                if (!$withTools || !$response->hasToolCalls()) {
                    if ($limit !== null) {
                        $response = self::guardLimitAnswer($response, $limit);
                    }
                    // без tool_calls: инструменты не предлагались — значит и выполнять нечего
                    $this->push(['role' => 'assistant', 'content' => $response->content]);
                    return $response;
                }

                $this->push($response->toMessage());
                foreach ($response->toolCalls as $call) {
                    $this->push($this->runTool($call));
                }
            }
        } catch (\Throwable $e) {
            $this->rollback($markId); // неудачный вопрос из истории убираем целиком
            throw $e;
        }
    }

    /** Добавить сообщение в историю и архив; вернуть его номер */
    private function push(array $message): int
    {
        $id = $this->archive()->add($message);
        $this->history[] = $message;
        $this->ids[] = $id;
        return $id;
    }

    /** Убрать из истории и архива всё начиная с сообщения $fromId */
    private function rollback(int $fromId): void
    {
        foreach ($this->ids as $i => $id) {
            if ($id >= $fromId) {
                array_splice($this->history, $i);
                array_splice($this->ids, $i);
                break;
            }
        }
        $this->archive()->truncate($fromId);
    }

    /**
     * Свернуть ранние ходы: партию с начала истории — в сводку (ChatFolder).
     * Сворачиваем по ходу, пока оценка контекста не опустится до $to от лимита; последние ходы не трогаем.
     */
    private function fold(): void
    {
        $starts = ChatFolder::turnStarts($this->history);
        $foldable = count($starts) - $this->folder->keepTurns();
        if ($foldable <= 0) {
            return;
        }
        $target = $this->folder->to() * $this->contextLimit();
        $used = $this->contextUsed();
        $cut = 0;
        for ($t = 1; $t <= $foldable; $t++) {
            $cut = $starts[$t];
            $removed = self::chars(array_slice($this->history, 0, $cut), []) / $this->charsPerToken;
            if ($used - $removed <= $target) {
                break;
            }
        }
        if ($cut <= 0) {
            return;
        }

        $batch = array_slice($this->history, 0, $cut);
        $batchIds = array_slice($this->ids, 0, $cut);
        $summarize = $this->folder->useLlm()
            ? fn (string $prompt): string => $this->client->chat([['role' => 'user', 'content' => $prompt]], $this->options)->content
            : null;
        $error = $this->folder->absorb($batch, $batchIds, $this->archive(), $summarize);

        $this->history = array_slice($this->history, $cut);
        $this->ids = array_slice($this->ids, $cut);
        $this->notice(sprintf(
            'свёрнуто #%d–#%d (%d сообщ.) в сводку; контекст ~%d → ~%d ток.',
            $batchIds[0], end($batchIds), count($batchIds), $used, $this->contextUsed(),
        ));
        if ($error !== null) {
            $this->notice('итог сводки моделью не составлен (' . mb_substr($error, 0, 200) . ') — в сводке только заметки и ход');
        }
    }

    private function readMessage(int $id, int $offset): string
    {
        $text = $this->archive()->render($id);
        if ($text === null) {
            throw new \LocAI\Tools\ToolFailure("Сообщения #{$id} нет. Номера видны в сводке и пометках; поиск — search_chat");
        }
        $total = mb_strlen($text);
        $offset = max(0, $offset);
        $chunk = mb_substr($text, $offset, self::READ_CHUNK);
        $end = $offset + mb_strlen($chunk);
        if ($end < $total) {
            $chunk .= "\n\n[ещё " . ($total - $end) . " симв.: read_chat_message(id={$id}, offset={$end})]";
        }
        return $chunk;
    }

    private function searchChat(string $query): string
    {
        $hits = $this->archive()->search($query);
        if ($hits === []) {
            return "Ничего не найдено по «{$query}» (поиск подстроки без учёта регистра).";
        }
        $lines = [];
        foreach ($hits as $id => $snippet) {
            $lines[] = "#{$id}: {$snippet}";
        }
        return implode("\n", $lines) . "\n\nПолный текст — read_chat_message(id).";
    }

    private function notice(string $text): void
    {
        if ($this->onNotice !== null) {
            ($this->onNotice)($text);
        }
    }

    /**
     * Ответ после исчерпания лимита. Если модель всё равно пытается вызвать инструмент
     * (Qwen пишет его текстом: <tool_call><function=...>), это не ответ — честно сообщаем пользователю.
     */
    private static function guardLimitAnswer(Response $response, string $limit): Response
    {
        $content = $response->content;
        $attempted = $response->hasToolCalls()
            || preg_match('~<tool_call>|<function=~', $content) === 1;
        if (!$attempted) {
            return $response;
        }

        preg_match('~<function=([\w.-]+)~', $content, $m);
        $name = $m[1] ?? ($response->toolCalls[0]['function']['name'] ?? '?');
        $clean = trim((string) preg_replace('~<tool_call>.*?(</tool_call>|$)~s', '', $content));
        $why = $limit === 'steps' ? 'исчерпан лимит вызовов инструментов' : 'контекст почти заполнен';
        $note = "[Модель не дала итоговый ответ: {$why}. Она пыталась вызвать ещё «{$name}».]";

        return new Response(
            content: $clean !== '' ? $clean . "\n\n" . $note : $note,
            reasoning: $response->reasoning,
            finishReason: 'tool_limit',
            toolCalls: [],
            usage: $response->usage,
            seconds: $response->seconds,
        );
    }

    private function runTool(array $call): array
    {
        $name = (string) ($call['function']['name'] ?? '');
        $args = $call['function']['arguments'] ?? '';
        $args = is_string($args) ? $args : json_encode($args, JSON_UNESCAPED_UNICODE);

        $budgetChars = (int) (($this->remainingTokens() - self::TOOL_RESERVE_TOKENS) * $this->charsPerToken);
        $result = $budgetChars > 100
            ? $this->tools->run($name, $args, $budgetChars)
            : 'Контекст почти заполнен — инструменты больше недоступны. Ответь по уже собранным данным.';

        if ($this->onTool !== null) {
            ($this->onTool)($name, $args, $result);
        }
        return ['role' => 'tool', 'tool_call_id' => (string) ($call['id'] ?? ''), 'content' => $result];
    }

    /** Полный список сообщений для API */
    protected function messages(): array
    {
        $system = $this->memory !== null
            ? $this->memory->appendTo($this->systemPrompt())
            : $this->systemPrompt();
        if ($this->tools !== null) {
            $system .= self::TOOLS_HINT;
            $hints = $this->tools->hints();
            if ($hints !== '') {
                $system .= "\n" . $hints;
            }
        }
        $summary = $this->folder?->message();
        return [
            ['role' => 'system', 'content' => $system],
            ...($summary !== null ? [$summary] : []),
            ...$this->history,
        ];
    }

    /** Оценка занятого контекста в токенах (сообщения + описание инструментов) */
    public function contextUsed(): int
    {
        $tools = $this->tools?->apiTools() ?? [];
        return (int) ceil(self::chars($this->messages(), $tools) / $this->charsPerToken);
    }

    public function contextLimit(): int
    {
        return (int) ($this->contextTokens * $this->contextFill);
    }

    private function remainingTokens(): int
    {
        return $this->contextLimit() - $this->contextUsed();
    }

    /** Если сервер прислал usage — уточняем, сколько символов приходится на токен */
    private function calibrate(array $messages, array $options, Response $response): void
    {
        $prompt = (int) ($response->usage['prompt_tokens'] ?? 0);
        if ($prompt > 100) {
            $ratio = self::chars($messages, $options['tools'] ?? []) / $prompt;
            $this->charsPerToken = max(1.5, min(6.0, $ratio));
        }
    }

    private static function chars(array $messages, array $tools): int
    {
        return mb_strlen(json_encode([$messages, $tools], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE));
    }

    public function history(): array
    {
        return $this->history;
    }

    public function reset(): void
    {
        $this->history = [];
        $this->ids = [];
        $this->archive()->clear();
        $this->folder?->reset();
    }
}
