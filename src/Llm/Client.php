<?php

declare(strict_types=1);

namespace LocAI\Llm;

/**
 * Клиент OpenAI-совместимого API Strata (/v1/models, /v1/chat/completions).
 */
final class Client
{
    private string $baseUrl;
    private ?string $model;
    private ?string $apiKey;
    private int $connectTimeout;
    private int $timeout;
    /** @var array<string, mixed> параметры генерации по умолчанию */
    private array $defaults;
    /** false — сервер не умеет stream: stream() делает обычный запрос и отдаёт ответ одним куском */
    private bool $streaming;
    /** @var array<string, string> дополнительные HTTP-заголовки */
    private array $headers;
    /** SOCKS5-прокси: 'user:pass@host:port' или null — работать напрямую */
    private ?string $proxy;
    /** CURLPROXY_SOCKS5 или CURLPROXY_SOCKS5_HOSTNAME (DNS тоже через прокси) */
    private int $proxyType;
    /** адреса, которые не гонятся через прокси (CURLOPT_NOPROXY); '' — прокси для всех запросов */
    private string $proxyExcept;

    public function __construct(array $config)
    {
        $this->baseUrl        = rtrim((string) ($config['base_url'] ?? 'http://127.0.0.1:8081'), '/');
        $this->model          = ($config['model'] ?? null) ?: null;
        $this->apiKey         = ($config['api_key'] ?? null) ?: null;
        $this->connectTimeout = (int) ($config['connect_timeout'] ?? 5);
        $this->timeout        = (int) ($config['timeout'] ?? 600);
        $this->defaults       = array_merge(
            ['temperature' => $config['temperature'] ?? null, 'max_tokens' => $config['max_tokens'] ?? null],
            $config['options'] ?? [],
        );
        $this->streaming      = (bool) ($config['stream'] ?? true);
        $this->headers        = $config['headers'] ?? [];
        [$this->proxy, $this->proxyType, $this->proxyExcept] = self::parseProxy($config['proxy'] ?? null);
    }

    /**
     * Настройка прокси -> [адрес для CURLOPT_PROXY, CURLOPT_PROXYTYPE, CURLOPT_NOPROXY].
     * Форматы: 'host', 'host:port', 'socks5://host:port', 'socks5h://user:pass@host:port'
     * (socks5h — DNS тоже через прокси), '' или 'none' — прокси не использовать.
     * @return array{0: ?string, 1: int, 2: string}
     */
    private static function parseProxy(mixed $proxy): array
    {
        if (!is_string($proxy) || $proxy === '') {
            return [null, CURLPROXY_SOCKS5_HOSTNAME, ''];
        }
        $proxy = trim($proxy);
        if ($proxy === 'none' || strcasecmp($proxy, 'off') === 0) {
            return [null, CURLPROXY_SOCKS5_HOSTNAME, ''];
        }

        // без схемы — считаем socks5h: адрес сервера модели резолвит прокси
        if (preg_match('#^[a-z0-9]+://#i', $proxy) !== 1) {
            $proxy = 'socks5h://' . $proxy;
        }

        $parts = parse_url($proxy);
        $scheme = strtolower((string) ($parts['scheme'] ?? ''));
        if ($parts === false || ($scheme !== 'socks5' && $scheme !== 'socks5h') || empty($parts['host'])) {
            throw new LlmException(
                "Прокси «{$proxy}»: поддерживается только socks5 (socks5h — с DNS через прокси), формат socks5://[user:pass@]host:port"
            );
        }

        $port = $parts['port'] ?? 1080;
        if (!is_int($port) || $port < 1 || $port > 65535) {
            throw new LlmException("Прокси «{$proxy}»: недопустимый порт");
        }

        $auth = isset($parts['user'])
            ? rawurldecode($parts['user']) . ':' . rawurldecode((string) ($parts['pass'] ?? '')) . '@'
            : '';
        $address = $auth . $parts['host'] . ':' . $port;

        // проксиremote → локальные серверы модели не гоним через прокси; прокси локальный → прокси для всех
        $proxyIsLocal = self::isLocalAddress($parts['host']);
        return [$address, $scheme === 'socks5' ? CURLPROXY_SOCKS5 : CURLPROXY_SOCKS5_HOSTNAME,
                $proxyIsLocal ? '' : 'localhost,127.0.0.1,::1'];
    }

    private static function isLocalAddress(string $host): bool
    {
        $host = strtolower($host);
        return in_array($host, ['localhost', '127.0.0.1', '0.0.0.0', '::1'], true) || str_starts_with($host, '127.');
    }

    /** Нужен ли прокси для запроса к текущему base_url */
    private function usesProxy(): bool
    {
        if ($this->proxy === null) {
            return false;
        }
        if ($this->proxyExcept === '') {
            return true;
        }
        $host = parse_url($this->baseUrl, PHP_URL_HOST);
        return !is_string($host) || !self::isLocalAddress($host);
    }

    /** @return string[] id моделей, которые отдаёт сервер */
    public function models(): array
    {
        $data = $this->request('GET', '/v1/models');
        return array_values(array_filter(array_column($data['data'] ?? [], 'id')));
    }

    /** Модель из настроек или первая из /v1/models */
    public function model(): string
    {
        if ($this->model === null) {
            $this->model = $this->models()[0]
                ?? throw new LlmException('Сервер не вернул ни одной модели');
        }
        return $this->model;
    }

    /**
     * Обычный запрос: ждём ответ целиком.
     *
     * @param array<int, array> $messages
     * @param array<string, mixed> $options любые поля запроса (temperature, max_tokens, tools, ...)
     */
    public function chat(array $messages, array $options = []): Response
    {
        $started = microtime(true);
        $data = $this->request('POST', '/v1/chat/completions', $this->payload($messages, $options, false));
        return Response::fromCompletion($data, microtime(true) - $started);
    }

    /**
     * Потоковый запрос. $onDelta(string $content, string $reasoning) вызывается на каждый кусок текста;
     * если он вернёт false — генерация прерывается (finishReason = 'stopped').
     *
     * @param array<int, array> $messages
     * @param callable(string, string): (bool|null) $onDelta
     * @param array<string, mixed> $options
     */
    public function stream(array $messages, callable $onDelta, array $options = []): Response
    {
        if (!$this->streaming) {
            // Сервер без потоковой выдачи: тот же интерфейс, ответ приходит одним куском
            $response = $this->chat($messages, $options);
            if ($response->content !== '' || $response->reasoning !== '') {
                $onDelta($response->content, $response->reasoning);
            }
            return $response;
        }

        $started = microtime(true);
        $state = [
            'content'   => '',
            'reasoning' => '',
            'finish'    => null,
            'tools'     => [],
            'usage'     => [],
            'error'     => null,  // ошибка, пришедшая внутри потока
            'stopped'   => false, // прервано из $onDelta
        ];
        $status = 0;
        $buffer = '';
        $errorBody = '';

        $ch = $this->handle('POST', '/v1/chat/completions', $this->payload($messages, $options, true));
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => false,
            CURLOPT_HEADERFUNCTION => static function ($ch, string $header) use (&$status): int {
                if (preg_match('#^HTTP/\S+\s+(\d{3})#', $header, $m)) {
                    $status = (int) $m[1];
                }
                return strlen($header);
            },
            CURLOPT_WRITEFUNCTION => function ($ch, string $chunk) use (&$status, &$buffer, &$errorBody, &$state, $onDelta): int {
                if ($status >= 400) {
                    $errorBody .= $chunk;
                    return strlen($chunk);
                }
                $buffer .= $chunk;
                // Server-Sent Events: строки вида "data: {...}", поток заканчивается "data: [DONE]"
                while (($nl = strpos($buffer, "\n")) !== false) {
                    $line = rtrim(substr($buffer, 0, $nl), "\r");
                    $buffer = substr($buffer, $nl + 1);
                    if (!str_starts_with($line, 'data:')) {
                        continue; // пустые строки, комментарии ":", event:
                    }
                    $payload = trim(substr($line, 5));
                    if ($payload === '' || $payload === '[DONE]') {
                        continue;
                    }
                    $data = json_decode($payload, true);
                    if (!is_array($data)) {
                        continue;
                    }
                    $this->consumeChunk($data, $state, $onDelta);
                    if ($state['error'] !== null || $state['stopped']) {
                        return 0; // 0 байт => curl прерывает передачу
                    }
                }
                return strlen($chunk);
            },
        ]);

        curl_exec($ch);
        $errno = curl_errno($ch);
        $error = curl_error($ch);
        curl_close($ch);

        if ($state['error'] !== null) {
            throw new LlmException('Ошибка в потоке: ' . $state['error']);
        }
        if ($status >= 400) {
            throw new LlmException("HTTP {$status}: " . mb_substr(trim($errorBody), 0, 500));
        }
        if ($errno !== 0 && !$state['stopped']) {
            throw new LlmException($this->describeCurlError($errno, $error));
        }

        return new Response(
            content: $state['content'],
            reasoning: $state['reasoning'],
            finishReason: $state['stopped'] ? 'stopped' : $state['finish'],
            toolCalls: array_values($state['tools']),
            usage: $state['usage'],
            seconds: microtime(true) - $started,
        );
    }

    /** Один кусок потока: текст, размышления, вызовы инструментов, причина остановки */
    private function consumeChunk(array $data, array &$state, callable $onDelta): void
    {
        if (isset($data['error'])) {
            $state['error'] = is_array($data['error'])
                ? ($data['error']['message'] ?? json_encode($data['error'], JSON_UNESCAPED_UNICODE))
                : (string) $data['error'];
            return;
        }
        if (isset($data['usage']) && is_array($data['usage'])) {
            $state['usage'] = $data['usage'];
        }

        $choice = $data['choices'][0] ?? null;
        if (!is_array($choice)) {
            return;
        }
        $delta = $choice['delta'] ?? [];

        $content   = (string) ($delta['content'] ?? '');
        $reasoning = (string) ($delta['reasoning_content'] ?? $delta['reasoning'] ?? '');
        if ($content !== '' || $reasoning !== '') {
            $state['content']   .= $content;
            $state['reasoning'] .= $reasoning;
            if ($onDelta($content, $reasoning) === false) {
                $state['stopped'] = true;
            }
        }

        // Вызовы инструментов приходят по частям: аргументы склеиваем по index
        foreach ($delta['tool_calls'] ?? [] as $call) {
            $i = $call['index'] ?? count($state['tools']);
            $state['tools'][$i] ??= ['id' => null, 'type' => 'function', 'function' => ['name' => '', 'arguments' => '']];
            if (isset($call['id'])) {
                $state['tools'][$i]['id'] = $call['id'];
            }
            $state['tools'][$i]['function']['name']      .= $call['function']['name'] ?? '';
            $state['tools'][$i]['function']['arguments'] .= $call['function']['arguments'] ?? '';
        }

        if (!empty($choice['finish_reason'])) {
            $state['finish'] = $choice['finish_reason'];
        }
    }

    private function payload(array $messages, array $options, bool $stream): array
    {
        $payload = array_merge(
            ['model' => $this->model(), 'messages' => $messages],
            $this->defaults,
            $options,
            ['stream' => $stream],
        );
        return array_filter($payload, static fn ($v) => $v !== null);
    }

    /** Обычный JSON-запрос, возвращает разобранный ответ */
    private function request(string $method, string $path, ?array $body = null): array
    {
        $ch = $this->handle($method, $path, $body);
        curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);

        $raw = curl_exec($ch);
        $errno = curl_errno($ch);
        $error = curl_error($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);

        if ($errno !== 0) {
            throw new LlmException($this->describeCurlError($errno, $error));
        }
        if ($status >= 400) {
            throw new LlmException("HTTP {$status} {$method} {$path}: " . mb_substr(trim((string) $raw), 0, 500));
        }
        $data = json_decode((string) $raw, true);
        if (!is_array($data)) {
            throw new LlmException("{$method} {$path}: ответ не JSON");
        }
        if (isset($data['error'])) {
            throw new LlmException("{$method} {$path}: " . ($data['error']['message'] ?? json_encode($data['error'], JSON_UNESCAPED_UNICODE)));
        }
        return $data;
    }

    /** @return \CurlHandle */
    private function handle(string $method, string $path, ?array $body)
    {
        $headers = ['Accept: application/json'];
        if ($this->apiKey !== null) {
            $headers[] = 'Authorization: Bearer ' . $this->apiKey;
        }
        foreach ($this->headers as $name => $value) {
            $headers[] = "{$name}: {$value}";
        }

        $ch = curl_init($this->baseUrl . $path);
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST  => $method,
            CURLOPT_CONNECTTIMEOUT => $this->connectTimeout,
            CURLOPT_TIMEOUT        => $this->timeout,
        ]);
        if ($body !== null) {
            $headers[] = 'Content-Type: application/json';
            curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
        }
        curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
        if ($this->usesProxy()) {
            curl_setopt($ch, CURLOPT_PROXY, $this->proxy);
            curl_setopt($ch, CURLOPT_PROXYTYPE, $this->proxyType);
            if ($this->proxyExcept !== '') {
                curl_setopt($ch, CURLOPT_NOPROXY, $this->proxyExcept);
            }
        }
        return $ch;
    }

    private function describeCurlError(int $errno, string $error): string
    {
        $viaProxy = $this->proxy === null ? '' : ", прокси {$this->proxy}";
        return match ($errno) {
            CURLE_COULDNT_CONNECT     => "Сервер модели недоступен ({$this->baseUrl}{$viaProxy}). Он запущен?",
            CURLE_OPERATION_TIMEDOUT  => "Таймаут запроса к {$this->baseUrl} ({$error})",
            default                   => "Ошибка соединения с {$this->baseUrl}{$viaProxy}: {$error} (curl {$errno})",
        };
    }
}
