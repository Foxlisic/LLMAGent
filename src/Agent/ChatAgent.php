<?php

declare(strict_types=1);

namespace LocAI\Agent;

use LocAI\Llm\Client;

/**
 * Простейший агент: обычный диалог с заданным системным промптом.
 * Пример того, как наследовать BaseAgent.
 */
final class ChatAgent extends BaseAgent
{
    /** Команды диалога и запуск подкоманд CLI (для /help и приветствия) */
    private const USAGE = [
        'Команды диалога:' => [
            '/help, /?   — эта справка',
            '/reset      — очистить историю (системный промпт, память и инструменты остаются)',
            'Память проекта: MEMORY.md в корне дописывается к системному промпту (--no-memory — отключить)',
            '/exit, /quit — выйти (песочницы сеанса остановятся)',
        ],
        'Диалог и модели:' => [
            'php bin/chat.php "вопрос"      — один вопрос, ответ потоком',
            'php bin/chat.php               — диалог',
            'php bin/chat.php --models      — модели на сервере выбранной',
            'php bin/chat.php llm           — список моделей (* — выбранная)',
            'php bin/chat.php llm use NAME  — выбрать модель по умолчанию',
            'php bin/chat.php --model=NAME  — разово другая модель',
        ],
        'Инструменты (файлы проекта):' => [
            'php bin/chat.php tools list            — список (зелёные — активные)',
            'php bin/chat.php tools add             — добавить (вопрос-ответ)',
            'php bin/chat.php tools edit NAME       — изменить',
            'php bin/chat.php tools remove NAME     — удалить',
            'php bin/chat.php tools enable NAME     — включить',
            'php bin/chat.php tools disable NAME    — отключить',
            'php bin/chat.php --root=DIR "вопрос"   — искать и читать файлы в DIR',
            'php bin/chat.php --no-tools "вопрос"   — без инструментов',
        ],
        'Песочница в Docker:' => [
            'php bin/chat.php sandbox build [--php=8.3]        — собрать образ',
            'php bin/chat.php sandbox start [--root=DIR]       — запустить (проект → /tmp/workspace)',
            'php bin/chat.php sandbox exec ID "команда"        — выполнить внутри',
            'php bin/chat.php sandbox put ID PATH < файл       — записать файл внутрь',
            'php bin/chat.php sandbox export ID PATH [--dest=] — перенести в проект (без удалений)',
            'php bin/chat.php sandbox list                     — запущенные песочницы',
            'php bin/chat.php sandbox stop ID|all              — остановить и удалить',
            'php bin/chat.php sandbox cleanup                  — удалить осиротевшие',
            'php bin/chat.php --no-sandbox "вопрос"            — без инструментов sandbox_*',
        ],
        'Тесты агента:' => [
            'php bin/chat.php test --list               — список тестов из storage/tests.json',
            'php bin/chat.php test [NAME ...]           — прогнать все или выбранные',
        ],
    ];

    public function __construct(
        Client $client,
        private string $prompt = 'Ты полезный ассистент. Отвечай на русском, по делу.',
        array $options = [],
    ) {
        parent::__construct($client, $options);
    }

    protected function systemPrompt(): string
    {
        return $this->prompt;
    }

    /**
     * Краткая справка: команды диалога и как запускать подкоманды CLI.
     * Печатается в консоль — в историю диалога не попадает.
     */
    public function usage(): void
    {
        foreach (self::USAGE as $title => $lines) {
            echo PHP_EOL, $title, PHP_EOL;
            foreach ($lines as $line) {
                echo '  ', $line, PHP_EOL;
            }
        }
        echo PHP_EOL, 'Подробнее — в README.md', PHP_EOL;
    }

    /** Одна строка-подсказка про команды диалога (для приветствия) */
    public static function usageHint(): string
    {
        return '. Команды: /help — справка, /reset — очистить историю, /exit — выход';
    }
}
