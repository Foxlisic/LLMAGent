<?php

declare(strict_types=1);

namespace LocAI\Cli;

use LocAI\Llm\ModelRegistry;

/**
 * php bin/chat.php llm            — модели из storage/llm.json, * — выбранная
 * php bin/chat.php llm use NAME   — выбрать модель по умолчанию (storage/config.json)
 */
final class LlmCommand
{
    public function __construct(private ModelRegistry $models)
    {
    }

    public function run(array $args): int
    {
        if (($args[0] ?? 'list') === 'use') {
            if (!isset($args[1])) {
                echo "php bin/chat.php llm use NAME\n";
                return 1;
            }
            $this->models->select($args[1]);
            echo "Модель по умолчанию: {$args[1]}\n";
            return 0;
        }

        $selected = $this->models->selected();
        foreach ($this->models->all() as $name => $m) {
            echo PHP_EOL, $name === $selected ? '* ' : '  ', $name, PHP_EOL;
            if (!empty($m['description'])) {
                echo '    ', $m['description'], PHP_EOL;
            }
            echo '    ', $m['base_url'], '  модель: ', $m['model'] ?? '(первая с сервера)',
                 '  поток: ', ($m['stream'] ?? true) ? 'да' : 'нет', PHP_EOL;
            if (!empty($m['proxy'])) {
                echo '    прокси: ', $m['proxy'], PHP_EOL;
            }
            if (!empty($m['api_key_env'])) {
                $set = ModelRegistry::apiKey($m) !== null ? 'задан' : 'НЕ задан';
                echo "    ключ: \${$m['api_key_env']} ({$set})", PHP_EOL;
            } elseif (!empty($m['api_key'])) {
                echo '    ключ: в llm.json', PHP_EOL;
            }
        }
        echo PHP_EOL, "Разово другая модель: --model=NAME. По умолчанию: php bin/chat.php llm use NAME", PHP_EOL;
        return 0;
    }
}
