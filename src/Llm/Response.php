<?php

declare(strict_types=1);

namespace LocAI\Llm;

/**
 * Итог одного запроса к /v1/chat/completions (обычного или потокового).
 */
final class Response
{
    /**
     * @param array<int, array{id: ?string, type: string, function: array{name: string, arguments: string}}> $toolCalls
     * @param array<string, int> $usage prompt_tokens / completion_tokens / total_tokens, если сервер их прислал
     */
    public function __construct(
        public readonly string $content,
        public readonly string $reasoning,
        public readonly ?string $finishReason,
        public readonly array $toolCalls = [],
        public readonly array $usage = [],
        public readonly float $seconds = 0.0,
    ) {
    }

    /** Разбор обычного (не потокового) ответа сервера */
    public static function fromCompletion(array $data, float $seconds = 0.0): self
    {
        $choice = $data['choices'][0] ?? null;
        if (!is_array($choice)) {
            throw new LlmException('В ответе сервера нет choices');
        }
        $message = $choice['message'] ?? [];

        return new self(
            content: (string) ($message['content'] ?? ''),
            // reasoning_content — «размышления» thinking-моделей (llama.cpp, vLLM)
            reasoning: (string) ($message['reasoning_content'] ?? $message['reasoning'] ?? ''),
            finishReason: $choice['finish_reason'] ?? null,
            toolCalls: $message['tool_calls'] ?? [],
            usage: $data['usage'] ?? [],
            seconds: $seconds,
        );
    }

    public function hasToolCalls(): bool
    {
        return $this->toolCalls !== [];
    }

    /**
     * Сообщение ассистента для истории диалога.
     * Размышления в историю не кладём: они не нужны модели и занимают контекст.
     */
    public function toMessage(): array
    {
        $message = ['role' => 'assistant', 'content' => $this->content];
        if ($this->hasToolCalls()) {
            $message['tool_calls'] = array_values($this->toolCalls);
        }
        return $message;
    }
}
