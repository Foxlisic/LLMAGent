<?php

declare(strict_types=1);

namespace LocAI\Tools;

/**
 * Выполняет вызовы инструментов от модели.
 * Всегда возвращает текст для модели — ошибки тоже, чтобы она могла выбрать другой инструмент.
 *
 * Защита:
 *  - пути только внутри корня проекта;
 *  - команда запускается без shell (argv), stdin = /dev/null;
 *  - таймаут, лимит вывода, лимит размера файла.
 */
final class ToolRunner
{
    private string $root;
    /**
     * @var array<string, array{fn: callable, hint: ?string, description: ?string, params: array<string, string>}>
     *      обработчики инструментов с полем handler
     */
    private array $handlers = [];

    public function __construct(
        private ToolRegistry $registry,
        string $root,
        private int $timeout = 20,
    ) {
        $real = realpath($root);
        if ($real === false || !is_dir($real)) {
            throw new \RuntimeException("Корень проекта не найден: {$root}");
        }
        $this->root = $real;
    }

    public function registry(): ToolRegistry
    {
        return $this->registry;
    }

    public function root(): string
    {
        return $this->root;
    }

    /**
     * Встроенный обработчик для инструментов с "handler": $name.
     * $fn(array $values, int $maxChars): string — может бросать RuntimeException, текст уйдёт модели как ошибка.
     * $hint — пояснение для системного промпта (добавляется, если инструмент активен).
     */
    public function addHandler(string $name, callable $fn, ?string $hint = null): void
    {
        $this->handlers[$name] = ['fn' => $fn, 'hint' => $hint, 'description' => null, 'params' => []];
    }

    /**
     * Уточнить то, что модель видит об инструменте: его описание и описания параметров.
     * Нужно встроенным инструментам, чьи возможности зависят от настроек (например, какие сети
     * разрешены песочнице). В tool.json остаётся базовый текст — здесь он становится точным.
     * Вызывать один раз при регистрации: описание инструментов не должно меняться между запросами.
     * @param array<string, string> $params описания параметров (подменяются только существующие)
     */
    public function describeHandler(string $handler, ?string $description = null, array $params = []): void
    {
        if (!isset($this->handlers[$handler])) {
            return; // обработчик не подключён — инструмент и так не предлагается модели
        }
        $this->handlers[$handler]['description'] = $description;
        $this->handlers[$handler]['params'] = $params;
    }

    /**
     * Описание доступных инструментов для API: активные, и у которых есть обработчик (если он нужен).
     * Для handler-инструментов применяет уточнения из describeHandler().
     */
    public function apiTools(): array
    {
        $names = array_flip($this->names());
        $tools = [];
        foreach ($this->registry->apiTools() as $t) {
            $name = $t['function']['name'];
            if (!isset($names[$name])) {
                continue;
            }
            $handler = $this->registry->get($name)['handler'] ?? null;
            if ($handler === null || !isset($this->handlers[$handler])) {
                $tools[] = $t;
                continue;
            }
            $info = $this->handlers[$handler];
            if ($info['description'] !== null) {
                $t['function']['description'] = $info['description'];
            }
            if ($info['params'] !== []) {
                // properties у ToolRegistry — объект (иначе в запросе был бы [] вместо {}): правим через массив
                $props = (array) ($t['function']['parameters']['properties'] ?? []);
                foreach ($info['params'] as $param => $text) {
                    if (isset($props[$param])) {
                        $props[$param]['description'] = $text;
                    }
                }
                $t['function']['parameters']['properties'] = (object) $props;
            }
            $tools[] = $t;
        }
        return $tools;
    }

    /** @return string[] имена инструментов, которые модель может вызвать */
    public function names(): array
    {
        return array_values(array_filter(
            $this->registry->names(),
            fn (string $n) => !isset($this->registry->get($n)['handler'])
                || isset($this->handlers[$this->registry->get($n)['handler']]),
        ));
    }

    /** Пояснения обработчиков для системного промпта */
    public function hints(): string
    {
        $hints = [];
        foreach ($this->names() as $n) {
            $handler = $this->registry->get($n)['handler'] ?? null;
            if ($handler !== null && ($this->handlers[$handler]['hint'] ?? null) !== null) {
                $hints[$this->handlers[$handler]['hint']] = true;
            }
        }
        return implode("\n", array_keys($hints));
    }

    /**
     * @param string $argsJson аргументы от модели (JSON-объект)
     * @param int $maxChars сколько символов можно отдать (лимит контекста агента)
     */
    public function run(string $name, string $argsJson, int $maxChars): string
    {
        try {
            $tool = $this->registry->get($name)
                ?? throw new ToolFailure("Неизвестный инструмент «{$name}»");
            if (!ToolRegistry::isEnabled($tool)) {
                throw new ToolFailure("Инструмент «{$name}» отключён");
            }

            $args = trim($argsJson) === '' ? [] : json_decode($argsJson, true);
            if (!is_array($args)) {
                throw new ToolFailure('Аргументы должны быть JSON-объектом');
            }

            $values = $this->resolveParams($tool, $args);
            $limit = max(min((int) ($tool['max_output_chars'] ?? ToolRegistry::DEFAULT_MAX_OUTPUT), $maxChars), 100);

            if (isset($tool['handler'])) {
                return $this->callHandler($tool['handler'], $values, $limit);
            }
            return $this->execute($this->buildArgv($tool['command'], $values), $limit);
        } catch (ToolFailure $e) {
            return 'Ошибка: ' . $e->getMessage() . $this->otherTools($name);
        }
    }

    private function callHandler(string $handler, array $values, int $limit): string
    {
        $fn = $this->handlers[$handler]['fn']
            ?? throw new ToolFailure("Инструмент сейчас недоступен (не подключён обработчик {$handler})");
        try {
            $out = (string) $fn($values, $limit);
        } catch (ToolFailure $e) {
            throw $e;
        } catch (\RuntimeException $e) {
            throw new ToolFailure($e->getMessage());
        }
        $out = mb_scrub($out, 'UTF-8');
        return $out === '' ? '(пустой вывод)' : self::truncate($out, $limit, false);
    }

    /** Значения параметров: проверка обязательных, типов, путей и размера файлов */
    private function resolveParams(array $tool, array $args): array
    {
        $values = [];
        foreach ($tool['params'] ?? [] as $p => $def) {
            $value = $args[$p] ?? $def['default'] ?? null;
            if ($value === null || $value === '') {
                if (!empty($def['required'])) {
                    throw new ToolFailure("Не указан обязательный параметр «{$p}»");
                }
                continue;
            }
            if (is_array($value)) {
                throw new ToolFailure("Параметр «{$p}» должен быть строкой или числом");
            }

            switch ($def['type'] ?? 'string') {
                case 'integer':
                    if (filter_var($value, FILTER_VALIDATE_INT) === false) {
                        throw new ToolFailure("Параметр «{$p}» должен быть целым числом");
                    }
                    $value = (string) (int) $value;
                    break;
                case 'path':
                    $value = $this->resolvePath((string) $value);
                    $this->checkFileSize($tool, $value);
                    break;
                default:
                    $value = (string) $value;
            }
            $values[$p] = $value;
        }
        return $values;
    }

    /** Путь относительно корня; выход за пределы корня запрещён */
    private function resolvePath(string $path): string
    {
        $path = trim($path);
        $full = str_starts_with($path, '/') ? $path : $this->root . '/' . $path;
        $real = realpath($full);
        if ($real === false) {
            throw new ToolFailure("Путь не найден: {$path}");
        }
        if ($real === $this->root) {
            return '.';
        }
        if (!str_starts_with($real, $this->root . '/')) {
            throw new ToolFailure("Путь вне проекта: {$path}");
        }
        return substr($real, strlen($this->root) + 1);
    }

    private function checkFileSize(array $tool, string $path): void
    {
        $max = (int) ($tool['max_file_bytes'] ?? 0);
        if ($max <= 0) {
            return;
        }
        $full = $this->root . '/' . $path;
        if (is_dir($full)) {
            throw new ToolFailure("{$path} — это папка, а не файл");
        }
        $size = (int) filesize($full);
        if ($size > $max) {
            throw new ToolFailure(sprintf(
                'Файл %s слишком большой: %s при лимите %s. Целиком его открыть нельзя — '
                . 'найди нужные места другим инструментом (например, поиском с path=%s).',
                $path, self::bytes($size), self::bytes($max), $path,
            ));
        }
    }

    private function buildArgv(array $command, array $values): array
    {
        $argv = [];
        foreach ($command as $arg) {
            if (preg_match('/^\{([a-z][a-z0-9_]*)\}$/', (string) $arg, $m)) {
                if (array_key_exists($m[1], $values)) {
                    $argv[] = $values[$m[1]];
                }
                continue; // необязательный параметр без значения — аргумент пропускаем
            }
            $argv[] = (string) $arg;
        }
        if (!self::commandExists($argv[0])) {
            throw new ToolFailure("Программа «{$argv[0]}» не установлена");
        }
        return $argv;
    }

    private function execute(array $argv, int $maxChars): string
    {
        $proc = proc_open($argv, [
            0 => ['file', '/dev/null', 'r'],
            1 => ['pipe', 'w'],
            2 => ['pipe', 'w'],
        ], $pipes, $this->root);
        if (!is_resource($proc)) {
            throw new ToolFailure('Не удалось запустить ' . $argv[0]);
        }

        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $out = '';
        $err = '';
        $byteLimit = $maxChars * 4 + 4096; // UTF-8: до 4 байт на символ
        $deadline = microtime(true) + $this->timeout;
        $cut = false;
        $timedOut = false;

        while (true) {
            $read = array_values(array_filter([$pipes[1], $pipes[2]], static fn ($p) => !feof($p)));
            if ($read === []) {
                break;
            }
            $w = $e = null;
            if (stream_select($read, $w, $e, 0, 200000) === false) {
                break;
            }
            foreach ($read as $pipe) {
                $chunk = (string) fread($pipe, 65536);
                if ($pipe === $pipes[1]) {
                    $out .= $chunk;
                } elseif (strlen($err) < 4096) {
                    $err .= $chunk;
                }
            }
            if (strlen($out) > $byteLimit) {
                $cut = true;
                break;
            }
            if (microtime(true) > $deadline) {
                $timedOut = true;
                break;
            }
        }

        if ($cut || $timedOut) {
            proc_terminate($proc);
        }
        fclose($pipes[1]);
        fclose($pipes[2]);
        $code = proc_close($proc);

        if ($timedOut && $out === '') {
            throw new ToolFailure("Команда не уложилась в {$this->timeout} с — сузь запрос");
        }
        if (str_contains(substr($out, 0, 8192), "\0")) {
            throw new ToolFailure('Похоже на бинарный файл — такие не читаем');
        }
        if (!$cut && !$timedOut && $code !== 0) {
            $err = trim(mb_scrub($err, 'UTF-8'));
            if ($out === '' && $err === '') {
                return 'Ничего не найдено.'; // напр. rg: код 1 — нет совпадений
            }
            if ($out === '') {
                throw new ToolFailure("код {$code}: " . mb_substr($err, 0, 500));
            }
        }

        $out = mb_scrub($out, 'UTF-8');
        if ($out === '') {
            return '(пустой вывод)';
        }
        return self::truncate($out, $maxChars, $cut || $timedOut);
    }

    /** Обрезает по границе строки и честно сообщает модели об этом */
    private static function truncate(string $out, int $maxChars, bool $cut): string
    {
        $total = mb_strlen($out);
        if (!$cut && $total <= $maxChars) {
            return $out;
        }
        $part = mb_substr($out, 0, $maxChars);
        $nl = mb_strrpos($part, "\n");
        if ($nl !== false && $nl > $maxChars / 2) {
            $part = mb_substr($part, 0, $nl);
        }
        $lines = substr_count($part, "\n") + 1;
        $more = $cut ? 'вывод был длиннее' : "всего {$total} символов";
        return $part . "\n\n[Обрезано: показано {$lines} строк, {$more}. Сузь запрос — точнее шаблон или путь.]";
    }

    private function otherTools(string $failed): string
    {
        $others = array_diff($this->names(), [$failed]);
        return $others === [] ? '' : "\nДругие инструменты: " . implode(', ', $others) . '.';
    }

    private static function commandExists(string $cmd): bool
    {
        if (str_contains($cmd, '/')) {
            return is_executable($cmd);
        }
        foreach (explode(PATH_SEPARATOR, (string) getenv('PATH')) as $dir) {
            if ($dir !== '' && is_executable($dir . '/' . $cmd)) {
                return true;
            }
        }
        return false;
    }

    private static function bytes(int $n): string
    {
        return $n >= 1024 ? round($n / 1024, 1) . ' КБ' : $n . ' Б';
    }
}
