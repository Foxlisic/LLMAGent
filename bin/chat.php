<?php
// Проверка связи с моделью из консоли.
//
//   php bin/chat.php llm [use NAME]    модели из storage/llm.json / выбрать по умолчанию
//   php bin/chat.php --models          список моделей на сервере выбранной модели
//   php bin/chat.php "вопрос"          один вопрос, ответ потоком
//   php bin/chat.php                   диалог (/help — справка, /reset — очистить историю, /exit — выход)
//   php bin/chat.php tools ...         управление инструментами (list | add | edit | remove | enable | disable)
//   php bin/chat.php sandbox ...       песочницы в Docker (build | start | exec | put | list | stop | cleanup)
//   php bin/chat.php test [NAME ...]   тесты из storage/tests.json на модели (--list — список)
//
//   --model=NAME                       модель из llm.json вместо выбранной в config.json
//   --root=DIR                         папка, в которой инструменты ищут и читают файлы (по умолчанию — текущая)
//   --no-tools                         без инструментов
//   --no-sandbox                       без песочницы (инструменты sandbox_* не предлагаются)
//   --no-think                         не показывать размышления модели
//   --no-memory                        не подгружать память проекта (MEMORY.md) в системный промпт

declare(strict_types=1);

use LocAI\Agent\ChatAgent;
use LocAI\Agent\ProjectMemory;
use LocAI\Cli\LlmCommand;
use LocAI\Cli\PandocCommand;
use LocAI\Cli\SandboxCommand;
use LocAI\Cli\TestCommand;
use LocAI\Cli\ToolsCommand;
use LocAI\Llm\Client;
use LocAI\Llm\LlmException;
use LocAI\Llm\ModelRegistry;
use LocAI\Llm\Response;
use LocAI\Sandbox\SandboxManager;
use LocAI\Testing\TestRunner;
use LocAI\Tools\DocTools;
use LocAI\Tools\MemoryTools;
use LocAI\Tools\PandocTools;
use LocAI\Tools\SandboxTools;
use LocAI\Tools\ToolRegistry;
use LocAI\Tools\ToolRunner;

$config = require dirname(__DIR__) . '/bootstrap.php';

// --- аргументы ---
$flags = [];
$args = [];
foreach (array_slice($argv, 1) as $a) {
    if (preg_match('/^--([a-z-]+)(?:=(.*))?$/', $a, $m)) {
        $flags[$m[1]] = $m[2] ?? true;
    } else {
        $args[] = $a;
    }
}
$showThinking = !isset($flags['no-think']);
$tty = function_exists('posix_isatty') && posix_isatty(STDOUT);
$dim = static fn (string $s): string => $tty ? "\e[2m{$s}\e[0m" : $s;

try {
    if (($args[0] ?? '') === 'sandbox') {
        $sandbox = new SandboxManager($config['docker_file'], dirname(__DIR__), $config['sandbox_dir']);
        exit((new SandboxCommand($sandbox, $flags, $config['tools_root']))->run(array_slice($args, 1)));
    }

    $registry = new ToolRegistry($config['tools_file'], $config['allowed_commands']);

    if (($args[0] ?? '') === 'tools') {
        exit((new ToolsCommand($registry))->run(array_slice($args, 1)));
    }

    if (($args[0] ?? '') === 'pandoc') {
        $root = is_string($flags['root'] ?? null) ? $flags['root'] : $config['tools_root'];
        $pandoc = new PandocTools($root, pandocOptions($config));
        exit((new PandocCommand($pandoc))->run(array_slice($args, 1)));
    }

    $models = new ModelRegistry($config['llm_file'], $config['config_file']);
    if (($args[0] ?? '') === 'llm') {
        exit((new LlmCommand($models))->run(array_slice($args, 1)));
    }
    $config = $models->apply($config, is_string($flags['model'] ?? null) ? $flags['model'] : null);
    $client = new Client($config);

    if (($args[0] ?? '') === 'test') {
        installSignalHandlers();
        $tests = new TestRunner($config, $client, $registry, dirname(__DIR__), TestCommand::printer($tty));
        $root = is_string($flags['root'] ?? null) ? $flags['root'] : null;
        $command = new TestCommand($tests, $config['tests_file'], $config['test_results_dir'], $root);
        exit($command->run(array_slice($args, 1), isset($flags['list'])));
    }

    if (isset($flags['models'])) {
        foreach ($client->models() as $id) {
            echo $id, PHP_EOL;
        }
        exit(0);
    }

    // Память проекта: MEMORY.md в корне дописываем к системному промпту — контекст не теряется после перезапуска
    $memoryRoot = is_string($flags['root'] ?? null) ? $flags['root'] : $config['tools_root'];
    $memoryFile = (string) ($config['memory_file'] ?? ProjectMemory::FILE);
    $memory = isset($flags['no-memory'])
        ? null
        : ProjectMemory::load(
            $memoryRoot,
            $memoryFile,
            isset($config['memory_max_bytes']) ? (int) $config['memory_max_bytes'] : null,
        );
    $reportMemory = static function () use ($memory, $memoryFile, $memoryRoot, $flags, $dim): void {
        if ($memory !== null) {
            echo $dim('[memory] Память проекта загружена: '), $memory->describe(), PHP_EOL;
        } elseif (isset($flags['no-memory'])) {
            echo $dim('[memory] Память проекта отключена (--no-memory)'), PHP_EOL;
        } else {
            echo $dim("[memory] Память проекта не найдена: {$memoryFile} в корне {$memoryRoot}"), PHP_EOL;
        }
    };
    $agent = (new ChatAgent($client))
        ->setContext($config['context_tokens'], $config['context_fill'])
        ->setCompaction((int) ($config['compact_tool_chars'] ?? 2000))
        ->setFolding(
            (float) ($config['chat_fold_at'] ?? 0.6),
            (float) ($config['chat_fold_to'] ?? 0.3),
            (int) ($config['chat_keep_turns'] ?? 2),
            (bool) ($config['chat_fold_llm'] ?? true),
        )
        ->useMemory($memory);

    $runner = null;
    if (!isset($flags['no-tools'])) {
        $root = is_string($flags['root'] ?? null) ? $flags['root'] : $config['tools_root'];
        $runner = new ToolRunner($registry, $root, $config['tool_timeout']);
        (new DocTools($runner->root()))->register($runner);
        (new MemoryTools($runner->root(), (array) $config['memory_edit_files'], $config['memory_file'], (int) $config['memory_max_bytes']))
            ->register($runner);

        // Конвертация документов: одноразовый контейнер (или pandoc хоста); без образа инструмент не предлагается.
        // От --no-sandbox не зависит: это не песочница модели.
        (new PandocTools($runner->root(), pandocOptions($config)))->register($runner);

        if (!isset($flags['no-sandbox']) && is_file($config['docker_file'])) {
            $sandbox = new SandboxTools(
                new SandboxManager($config['docker_file'], dirname(__DIR__), $config['sandbox_dir']),
                $runner->root(),
                static function (string $msg) use ($dim): void {
                    echo $dim("[sandbox] {$msg}"), PHP_EOL;
                },
            );
            $sandbox->register($runner);
            $sandbox->cleanup(); // песочницы упавших ранее агентов
            // Песочницы сеанса останавливаются при любом выходе: /exit, конец ввода, ошибка, Ctrl+C
            register_shutdown_function([$sandbox, 'shutdown']);
            installSignalHandlers();
        }
        $agent->useTools($runner, $config['max_tool_steps']);
    }

    // Размышления — тусклым цветом (в терминале), ответ — обычным
    $inThinking = false;
    $endThinking = static function () use (&$inThinking, $tty): void {
        if ($inThinking) {
            echo $tty ? "\e[0m\n" : "\n";
            $inThinking = false;
        }
    };
    $onDelta = static function (string $content, string $reasoning) use (&$inThinking, $endThinking, $showThinking, $tty): void {
        if ($reasoning !== '' && $showThinking) {
            if (!$inThinking) {
                echo $tty ? "\e[2m" : '[думает] ';
                $inThinking = true;
            }
            echo $reasoning;
        }
        if ($content !== '') {
            $endThinking();
            echo $content;
        }
    };
    $agent->onNotice(static function (string $text) use ($endThinking, $dim): void {
        $endThinking();
        echo $dim("[context] {$text}"), PHP_EOL;
    });
    $agent->onTool(static function (string $name, string $args, string $result) use ($endThinking, $dim): void {
        $endThinking();
        $status = str_starts_with($result, 'Ошибка:') ? strtok($result, "\n") : mb_strlen($result) . ' симв.';
        echo $dim("[tool] {$name} {$args} → {$status}"), PHP_EOL;
    });

    $ask = static function (string $text) use ($agent, $onDelta, $endThinking): void {
        $response = $agent->ask($text, $onDelta);
        $endThinking();
        echo PHP_EOL, stats($response, $agent->contextUsed(), $agent->contextLimit(), $agent->compactedChars()), PHP_EOL;
    };

    if ($args !== []) {
        $reportMemory();
        $ask(implode(' ', $args));
        exit(0);
    }

    echo 'Модель: ', $config['llm'], ' (', $client->model(), ')';
    echo $runner === null ? '' : '. Инструменты: ' . implode(', ', $runner->names());
    echo ChatAgent::usageHint(), PHP_EOL;
    $reportMemory();
    while (true) {
        echo PHP_EOL, '> ';
        $line = readInput();
        if ($line === false) {
            break;
        }
        $line = trim($line);
        if ($line === '') {
            continue;
        }
        if ($line === '/exit' || $line === '/quit') {
            break;
        }
        if ($line === '/help' || $line === '/?') {
            $agent->usage();
            continue;
        }
        if ($line === '/reset') {
            $agent->reset();
            echo 'История очищена', PHP_EOL;
            continue;
        }
        try {
            $ask($line);
        } catch (LlmException $e) {
            $endThinking();
            echo PHP_EOL, 'Ошибка: ', $e->getMessage(), PHP_EOL;
        }
    }
} catch (LlmException | RuntimeException | InvalidArgumentException $e) {
    fwrite(STDERR, 'Ошибка: ' . $e->getMessage() . PHP_EOL);
    exit(1);
}

/**
 * Секция pandoc из config.php + образ и лимиты песочницы (docker.json) для режима docker.
 * @return array<string, mixed>
 */
function pandocOptions(array $config): array
{
    $opts = (array) ($config['pandoc'] ?? []);
    if (($opts['mode'] ?? 'docker') !== 'host' && !isset($opts['docker']['image'])) {
        $sandbox = new SandboxManager($config['docker_file'], dirname(__DIR__), $config['sandbox_dir']);
        $opts['docker'] = PandocTools::sandboxOptions($sandbox) + (array) ($opts['docker'] ?? []);
    }
    return $opts;
}

/** Ctrl+C / SIGTERM → обычный выход, чтобы сработали shutdown-функции (остановка песочниц) */
function installSignalHandlers(): void
{
    if (!function_exists('pcntl_async_signals')) {
        return;
    }
    pcntl_async_signals(true);
    foreach ([SIGINT, SIGTERM, SIGHUP] as $signal) {
        pcntl_signal($signal, static function (): void {
            echo PHP_EOL;
            exit(130);
        }, false);
    }
}

/**
 * fgets, который не мешает Ctrl+C: пока ждём ввода, раз в секунду возвращаемся в PHP,
 * чтобы сработал обработчик сигнала (иначе песочница не остановится до следующей строки).
 */
function readInput(): string|false
{
    while (true) {
        $read = [STDIN];
        $w = $e = null;
        $ready = @stream_select($read, $w, $e, 1);
        if ($ready === false) {
            continue; // прервано сигналом — обработчик уже отработал или отработает сейчас
        }
        if ($ready > 0) {
            return fgets(STDIN);
        }
    }
}

function stats(Response $r, int $used, int $limit, int $compacted = 0): string
{
    $parts = [sprintf('%.1f с', $r->seconds), 'finish: ' . ($r->finishReason ?? '—')];
    if (isset($r->usage['completion_tokens'])) {
        $parts[] = "токены: {$r->usage['prompt_tokens']} → {$r->usage['completion_tokens']}";
        if ($r->seconds > 0) {
            $parts[] = sprintf('%.1f ток/с', $r->usage['completion_tokens'] / $r->seconds);
        }
    }
    $parts[] = sprintf('контекст ~%d / %d', $used, $limit);
    if ($compacted > 0) {
        $parts[] = sprintf('сжато −%d симв.', $compacted);
    }
    return '[' . implode(' · ', $parts) . ']';
}
