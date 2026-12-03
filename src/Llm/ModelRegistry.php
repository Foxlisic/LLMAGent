<?php

declare(strict_types=1);

namespace LocAI\Llm;

/**
 * Модели из storage/llm.json и выбранная в storage/config.json.
 *
 * Модель в llm.json (все поля, кроме base_url, необязательные):
 *   description     — для списка
 *   api             — протокол; пока только "openai" (OpenAI-совместимый /v1/chat/completions:
 *                     Strata, Ollama, vLLM, llama.cpp, OpenAI, OpenRouter и т.п.)
 *   base_url        — адрес без /v1
 *   model           — имя модели на сервере; null — первая из /v1/models
 *   api_key_env     — имя переменной окружения с ключом (рекомендуется)
 *   api_key         — ключ прямо в файле (не коммитьте такой файл)
 *   stream          — false для серверов без потоковой выдачи (по умолчанию true)
 *   options         — поля запроса по умолчанию: temperature, max_tokens / max_completion_tokens, ...
 *   headers         — дополнительные HTTP-заголовки {имя: значение}
 *   context_tokens  — окно модели (для учёта контекста агентом)
 *   timeout         — секунд на запрос
 */
final class ModelRegistry
{
    /** @var array<string, array> */
    private array $models;

    public function __construct(
        private string $llmFile,
        private string $configFile,
    ) {
        $data = json_decode((string) @file_get_contents($llmFile), true);
        if (!is_array($data['models'] ?? null) || $data['models'] === []) {
            throw new LlmException("{$llmFile}: ожидается JSON вида {\"models\": {\"имя\": {...}}}");
        }
        foreach ($data['models'] as $name => $m) {
            if (!is_array($m) || empty($m['base_url'])) {
                throw new LlmException("{$llmFile}: у модели «{$name}» нет base_url");
            }
            if (($m['api'] ?? 'openai') !== 'openai') {
                throw new LlmException("{$llmFile}: модель «{$name}»: протокол «{$m['api']}» не поддерживается (есть: openai)");
            }
            if (($m['proxy'] ?? null) !== null && !is_string($m['proxy'])) {
                throw new LlmException("{$llmFile}: модель «{$name}»: proxy — строка socks5://[user:pass@]host:port");
            }
        }
        $this->models = $data['models'];
    }

    /** @return array<string, array> */
    public function all(): array
    {
        return $this->models;
    }

    /** Имя модели из config.json (или первая в llm.json) */
    public function selected(): string
    {
        $config = $this->readConfig();
        $name = $config['model'] ?? null;
        return is_string($name) && isset($this->models[$name]) ? $name : (string) array_key_first($this->models);
    }

    /** Выбрать модель по умолчанию (запись в config.json, остальные поля сохраняются) */
    public function select(string $name): void
    {
        $this->get($name);
        $config = $this->readConfig();
        $config['model'] = $name;
        // Атомарно (как tool.json): прерванная запись не оставит битый config.json
        $tmp = $this->configFile . '.tmp';
        file_put_contents($tmp, json_encode($config, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
        if (!rename($tmp, $this->configFile)) {
            @unlink($tmp);
            throw new LlmException("Не удалось записать {$this->configFile}");
        }
    }

    public function get(string $name): array
    {
        return $this->models[$name]
            ?? throw new LlmException("Нет модели «{$name}» в llm.json. Есть: " . implode(', ', array_keys($this->models)));
    }

    /** Ключ модели: из переменной окружения или из файла; null — ключ не нужен или не задан */
    public static function apiKey(array $model): ?string
    {
        if (!empty($model['api_key_env'])) {
            $key = getenv($model['api_key_env']);
            return $key !== false && $key !== '' ? $key : null;
        }
        return ($model['api_key'] ?? null) ?: null;
    }

    /**
     * Настройки клиента для модели $name (null — выбранная), поверх общих из config.php.
     * Переменные LOCAI_BASE_URL / LOCAI_MODEL / LOCAI_API_KEY по-прежнему важнее всего.
     */
    public function apply(array $config, ?string $name = null): array
    {
        $name ??= $this->selected();
        $m = $this->get($name);

        if (!empty($m['api_key_env']) && self::apiKey($m) === null && getenv('LOCAI_API_KEY') === false) {
            throw new LlmException("Для модели «{$name}» нужен ключ: задайте переменную окружения {$m['api_key_env']}");
        }

        $config['llm']      = $name;
        $config['base_url'] = $m['base_url'];
        $config['model']    = $m['model'] ?? null;
        $config['api_key']  = self::apiKey($m);
        $config['stream']   = (bool) ($m['stream'] ?? true);
        $config['options']  = $m['options'] ?? [];
        $config['headers']  = $m['headers'] ?? [];
        // SOCKS5-прокси: LOCAI_PROXY важнее proxy модели в llm.json, тот важнее 'proxy' в config.php
        $env = getenv('LOCAI_PROXY');
        $config['proxy'] = $env !== false && $env !== ''
            ? $env
            : ($m['proxy'] ?? $config['proxy'] ?? null);
        foreach (['context_tokens', 'timeout', 'connect_timeout'] as $key) {
            if (isset($m[$key])) {
                $config[$key] = $m[$key];
            }
        }

        foreach (['base_url' => 'LOCAI_BASE_URL', 'model' => 'LOCAI_MODEL', 'api_key' => 'LOCAI_API_KEY'] as $key => $env) {
            $value = getenv($env);
            if ($value !== false && $value !== '') {
                $config[$key] = $value;
            }
        }
        return $config;
    }

    private function readConfig(): array
    {
        if (!is_file($this->configFile)) {
            return [];
        }
        $config = json_decode((string) file_get_contents($this->configFile), true);
        if (!is_array($config)) {
            throw new LlmException("{$this->configFile}: неверный JSON");
        }
        return $config;
    }
}
