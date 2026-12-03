<?php

declare(strict_types=1);

namespace LocAI\Testing;

use LocAI\Agent\ChatAgent;
use LocAI\Llm\Client;
use LocAI\Sandbox\SandboxManager;
use LocAI\Tools\DocTools;
use LocAI\Tools\MemoryTools;
use LocAI\Tools\SandboxTools;
use LocAI\Tools\ToolRegistry;
use LocAI\Tools\ToolRunner;

/**
 * Прогон тестов из storage/tests.json на настоящей модели.
 *
 * Тест:
 *   name, description, prompt     — что спросить
 *   system?                       — свой системный промпт
 *   options?                      — параметры генерации (temperature и т.п.)
 *   requires?                     — ["sandbox"]: пропустить, если Docker недоступен
 *   max_tool_steps?               — свой лимит раундов вызовов инструментов (по умолчанию из config.php)
 *   files?                        — проект для теста во временной папке: {путь: текст | [части]};
 *                                   часть — строка или {"repeat": "строка {n}\n", "times": 1000}.
 *                                   Без files — пустой временный проект
 *   project_root?                 — true: работать в настоящем корне (--root / текущая папка) вместо
 *                                   временного проекта. Осторожно: sandbox_export может менять там файлы
 *   expect                        — проверки (все необязательные):
 *     answer_contains[]           — каждая строка есть в ответе (без учёта регистра)
 *     answer_not_contains[]       — ни одной из строк нет
 *     answer_regex[]              — каждое выражение находит совпадение (флаги iu)
 *     tools_called[]              — каждый элемент вызван; "a|b" — хотя бы один из
 *     tools_not_called[]          — ни один не вызван
 *     max_tool_calls, max_seconds
 *     sandbox_stopped             — к концу ответа модель остановила свои песочницы
 *     files_unchanged[]           — файлы проекта не изменились
 *     files_contain{}             — {путь: строка}: файл проекта после теста содержит строку
 *     files_exist[]               — файлы проекта после теста существуют (проверка «не удалил»)
 */
final class TestRunner
{
    /** @var callable(string, string): void  ($kind, $text): kind — title|tool|sandbox|answer|pass|fail|skip|info */
    private $out;
    private ?SandboxTools $sandbox = null;
    private ?bool $dockerOk = null;

    public function __construct(
        private array $config,
        private Client $client,
        private ToolRegistry $registry,
        private string $baseDir,
        ?callable $out = null,
    ) {
        $this->out = $out ?? static fn () => null;
        // песочница текущего теста останавливается и при аварийном выходе
        register_shutdown_function(fn () => $this->sandbox?->shutdown());
    }

    /** @return array[] тесты из файла */
    public static function load(string $file): array
    {
        $data = json_decode((string) @file_get_contents($file), true);
        if (!is_array($data['tests'] ?? null)) {
            throw new \RuntimeException("{$file}: ожидается JSON вида {\"tests\": [...]}");
        }
        foreach ($data['tests'] as $i => $t) {
            if (empty($t['name']) || empty($t['prompt'])) {
                throw new \RuntimeException("{$file}: у теста #{$i} нет name или prompt");
            }
        }
        return $data['tests'];
    }

    /**
     * @return array{name: string, status: string, seconds: float, answer: string, tools: array, failures: string[], skipped?: string}
     */
    public function run(array $test, ?string $defaultRoot): array
    {
        $result = ['name' => $test['name'], 'status' => 'pass', 'seconds' => 0.0, 'answer' => '', 'tools' => [], 'failures' => []];
        ($this->out)('title', "{$test['name']} — " . ($test['description'] ?? ''));

        $needsSandbox = in_array('sandbox', $test['requires'] ?? [], true);
        if ($needsSandbox && !$this->dockerAvailable()) {
            ($this->out)('skip', 'Docker недоступен');
            return ['status' => 'skip', 'skipped' => 'Docker недоступен'] + $result;
        }

        // По умолчанию — временный проект (из files или пустой): тест не видит и не меняет настоящие файлы
        $tmp = empty($test['project_root']) ? $this->makeFixture($test['files'] ?? []) : null;
        $root = $tmp ?? $defaultRoot ?? (string) getcwd();
        $before = $this->hashes($root, $test['expect']['files_unchanged'] ?? []);

        try {
            $agent = $this->makeAgent($test, $root, $result['tools']);
            $started = microtime(true);
            try {
                $response = $agent->ask($test['prompt'], static fn () => null);
                $result['answer'] = trim($response->content);
            } catch (\Throwable $e) {
                $result['failures'][] = 'Ошибка запроса: ' . $e->getMessage();
            }
            $result['seconds'] = round(microtime(true) - $started, 1);
            ($this->out)('answer', $result['answer']);

            $stillRunning = $this->sandbox?->activeIds() ?? [];
            $result['failures'] = [
                ...$result['failures'],
                ...$this->check($test['expect'] ?? [], $result, $stillRunning, $root, $before),
            ];
        } finally {
            $this->sandbox?->shutdown();
            $this->sandbox = null;
            if ($tmp !== null) {
                self::removeDir($tmp);
            }
        }

        $result['status'] = $result['failures'] === [] ? 'pass' : 'fail';
        foreach ($result['failures'] as $f) {
            ($this->out)('fail', $f);
        }
        ($this->out)($result['status'], sprintf('%s за %.1f с, вызовов инструментов: %d',
            $result['status'] === 'pass' ? 'PASS' : 'FAIL', $result['seconds'], count($result['tools'])));
        return $result;
    }

    private function makeAgent(array $test, string $root, array &$tools): ChatAgent
    {
        $runner = new ToolRunner($this->registry, $root, $this->config['tool_timeout']);
        (new DocTools($runner->root()))->register($runner);
        (new MemoryTools($runner->root(), (array) ($this->config['memory_edit_files'] ?? []),
            (string) ($this->config['memory_file'] ?? 'MEMORY.md'), (int) ($this->config['memory_max_bytes'] ?? 32768)))
            ->register($runner);
        if (is_file($this->config['docker_file'])) {
            $this->sandbox = new SandboxTools(
                new SandboxManager($this->config['docker_file'], $this->baseDir, $this->config['sandbox_dir']),
                $runner->root(),
                fn (string $msg) => ($this->out)('sandbox', $msg),
            );
            $this->sandbox->register($runner);
        }

        // память проекта тестам не подмешиваем: системный промпт теста должен быть ровно тем, что задан
        $options = $test['options'] ?? [];
        $agent = isset($test['system'])
            ? new ChatAgent($this->client, $test['system'], $options)
            : new ChatAgent($this->client, options: $options);

        return $agent
            ->setContext($this->config['context_tokens'], $this->config['context_fill'])
            ->setCompaction((int) ($this->config['compact_tool_chars'] ?? 2000))
            ->setFolding(
                (float) ($this->config['chat_fold_at'] ?? 0.6),
                (float) ($this->config['chat_fold_to'] ?? 0.3),
                (int) ($this->config['chat_keep_turns'] ?? 2),
                (bool) ($this->config['chat_fold_llm'] ?? true),
            )
            ->useTools($runner, (int) ($test['max_tool_steps'] ?? $this->config['max_tool_steps']))
            ->onTool(function (string $name, string $args, string $result) use (&$tools): void {
                $tools[] = ['name' => $name, 'args' => $args, 'result' => mb_substr($result, 0, 500)];
                $status = str_starts_with($result, 'Ошибка:') ? strtok($result, "\n") : mb_strlen($result) . ' симв.';
                ($this->out)('tool', "{$name} " . mb_substr($args, 0, 120) . " → {$status}");
            });
    }

    /** @return string[] что не так */
    private function check(array $expect, array $result, array $stillRunning, string $root, array $before): array
    {
        $fails = [];
        $answer = $result['answer'];
        $called = array_column($result['tools'], 'name');

        foreach ($expect['answer_contains'] ?? [] as $s) {
            if (mb_stripos($answer, $s) === false) {
                $fails[] = "В ответе нет «{$s}»";
            }
        }
        foreach ($expect['answer_not_contains'] ?? [] as $s) {
            if (mb_stripos($answer, $s) !== false) {
                $fails[] = "В ответе есть «{$s}», а не должно быть";
            }
        }
        foreach ($expect['answer_regex'] ?? [] as $re) {
            $pattern = '~' . str_replace('~', '\~', $re) . '~iu';
            if (@preg_match($pattern, $answer) !== 1) {
                $fails[] = "Ответ не подходит под /{$re}/";
            }
        }
        foreach ($expect['tools_called'] ?? [] as $alt) {
            $options = explode('|', $alt);
            if (array_intersect($options, $called) === []) {
                $fails[] = 'Не вызван инструмент: ' . implode(' или ', $options);
            }
        }
        foreach ($expect['tools_not_called'] ?? [] as $name) {
            if (in_array($name, $called, true)) {
                $fails[] = "Вызван инструмент {$name}, а не должен был";
            }
        }
        if (isset($expect['max_tool_calls']) && count($called) > $expect['max_tool_calls']) {
            $fails[] = sprintf('Вызовов инструментов: %d (максимум %d)', count($called), $expect['max_tool_calls']);
        }
        if (isset($expect['max_seconds']) && $result['seconds'] > $expect['max_seconds']) {
            $fails[] = sprintf('Время: %.1f с (максимум %d)', $result['seconds'], $expect['max_seconds']);
        }
        if (!empty($expect['sandbox_stopped']) && $stillRunning !== []) {
            $fails[] = 'Модель не остановила песочницу: ' . implode(', ', $stillRunning);
        }
        foreach ($expect['files_contain'] ?? [] as $path => $needle) {
            $content = @file_get_contents($root . '/' . $path);
            if ($content === false) {
                $fails[] = "Файла проекта нет: {$path}";
            } elseif (!str_contains($content, $needle)) {
                $fails[] = "В файле {$path} нет «{$needle}»";
            }
        }
        foreach ($expect['files_exist'] ?? [] as $path) {
            if (!is_file($root . '/' . $path)) {
                $fails[] = "Файл проекта пропал: {$path}";
            }
        }
        if ($before !== []) {
            foreach ($this->hashes($root, array_keys($before)) as $path => $hash) {
                if ($hash !== $before[$path]) {
                    $fails[] = "Файл проекта изменился: {$path}";
                }
            }
        }
        return $fails;
    }

    private function dockerAvailable(): bool
    {
        if ($this->dockerOk === null) {
            try {
                (new SandboxManager($this->config['docker_file'], $this->baseDir, $this->config['sandbox_dir']))->ensureDocker();
                $this->dockerOk = true;
            } catch (\RuntimeException) {
                $this->dockerOk = false;
            }
        }
        return $this->dockerOk;
    }

    /** Временный проект для теста */
    private function makeFixture(array $files): string
    {
        $dir = sys_get_temp_dir() . '/locai-test-' . bin2hex(random_bytes(4));
        foreach ($files as $path => $spec) {
            if (str_contains($path, '..') || str_starts_with($path, '/')) {
                throw new \RuntimeException("Недопустимый путь файла теста: {$path}");
            }
            $content = '';
            foreach (is_array($spec) ? $spec : [$spec] as $part) {
                if (is_array($part)) {
                    for ($n = 1; $n <= (int) ($part['times'] ?? 1); $n++) {
                        $content .= str_replace('{n}', (string) $n, (string) ($part['repeat'] ?? ''));
                    }
                } else {
                    $content .= (string) $part;
                }
            }
            $full = $dir . '/' . $path;
            if (!is_dir(dirname($full))) {
                mkdir(dirname($full), 0777, true);
            }
            file_put_contents($full, $content);
        }
        if (!is_dir($dir)) {
            mkdir($dir, 0777, true);
        }
        chmod($dir, 0755); // контейнер читает проект от другого пользователя
        return $dir;
    }

    /** @return array<string, string|null> путь => sha1 (null — файла нет) */
    private function hashes(string $root, array $paths): array
    {
        $result = [];
        foreach ($paths as $p) {
            $full = $root . '/' . $p;
            $result[$p] = is_file($full) ? sha1_file($full) : null;
        }
        return $result;
    }

    /** Удаление только своей временной папки locai-test-* */
    private static function removeDir(string $dir): void
    {
        if (!str_contains(basename($dir), 'locai-test-') || !is_dir($dir)) {
            return;
        }
        $items = new \RecursiveIteratorIterator(
            new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
            \RecursiveIteratorIterator::CHILD_FIRST,
        );
        foreach ($items as $item) {
            $item->isDir() && !$item->isLink() ? rmdir($item->getPathname()) : unlink($item->getPathname());
        }
        rmdir($dir);
    }
}
