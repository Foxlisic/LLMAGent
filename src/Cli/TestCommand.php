<?php

declare(strict_types=1);

namespace LocAI\Cli;

use LocAI\Testing\TestRunner;

/**
 * php bin/chat.php test [NAME ...] [--list]
 * Прогон тестов из storage/tests.json; отчёт — в storage/test-results/.
 */
final class TestCommand
{
    private bool $tty;

    public function __construct(
        private TestRunner $runner,
        private string $testsFile,
        private string $resultsDir,
        private ?string $root,
    ) {
        $this->tty = function_exists('posix_isatty') && posix_isatty(STDOUT);
    }

    /** Вывод хода прогона — передаётся в TestRunner */
    public static function printer(bool $tty): callable
    {
        $c = static fn (string $code, string $s): string => $tty ? "\e[{$code}m{$s}\e[0m" : $s;
        return static function (string $kind, string $text) use ($c): void {
            echo match ($kind) {
                'title'   => "\n" . $c('1', "▶ {$text}"),
                'tool'    => $c('2', "  [tool] {$text}"),
                'sandbox' => $c('2', "  [sandbox] {$text}"),
                'answer'  => '  ответ: ' . self::short($text),
                'pass'    => '  ' . $c('32', $text),
                'fail'    => '  ' . $c('31', $text),
                'skip'    => '  ' . $c('90', "SKIP: {$text}"),
                default   => "  {$text}",
            }, PHP_EOL;
        };
    }

    public function run(array $names, bool $listOnly): int
    {
        $tests = TestRunner::load($this->testsFile);

        if ($listOnly) {
            foreach ($tests as $t) {
                $req = isset($t['requires']) ? ' [' . implode(', ', $t['requires']) . ']' : '';
                echo str_pad($t['name'], 22), ($t['description'] ?? ''), $req, PHP_EOL;
            }
            return 0;
        }

        if ($names !== []) {
            $unknown = array_diff($names, array_column($tests, 'name'));
            if ($unknown !== []) {
                echo 'Нет тестов: ', implode(', ', $unknown), PHP_EOL;
                return 1;
            }
            $tests = array_values(array_filter($tests, static fn ($t) => in_array($t['name'], $names, true)));
        }

        $results = [];
        $started = microtime(true);
        foreach ($tests as $test) {
            $results[] = $this->runner->run($test, $this->root);
        }

        $count = array_count_values(array_column($results, 'status')) + ['pass' => 0, 'fail' => 0, 'skip' => 0];
        echo PHP_EOL, str_repeat('─', 50), PHP_EOL;
        foreach ($results as $r) {
            $mark = match ($r['status']) { 'pass' => 'PASS', 'fail' => 'FAIL', default => 'SKIP' };
            $color = match ($r['status']) { 'pass' => '32', 'fail' => '31', default => '90' };
            echo $this->color($color, str_pad($mark, 6)), str_pad($r['name'], 22), sprintf('%6.1f с', $r['seconds']), PHP_EOL;
        }
        printf("\nИтого: %d прошло, %d упало, %d пропущено за %.0f с\n",
            $count['pass'], $count['fail'], $count['skip'], microtime(true) - $started);

        $report = $this->saveReport($results);
        echo "Отчёт: {$report}", PHP_EOL;
        return $count['fail'] > 0 ? 1 : 0;
    }

    private function saveReport(array $results): string
    {
        if (!is_dir($this->resultsDir)) {
            mkdir($this->resultsDir, 0775, true);
        }
        $file = $this->resultsDir . '/' . date('Ymd-His') . sprintf('-%03d', (int) (fmod(microtime(true), 1) * 1000)) . '.json';
        file_put_contents($file, json_encode(
            ['date' => date('c'), 'results' => $results],
            JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE,
        ) . "\n");
        return $file;
    }

    private function color(string $code, string $s): string
    {
        return $this->tty ? "\e[{$code}m{$s}\e[0m" : $s;
    }

    private static function short(string $s): string
    {
        $s = preg_replace('/\s+/u', ' ', trim($s)) ?? $s;
        return mb_strlen($s) > 300 ? mb_substr($s, 0, 300) . '…' : ($s === '' ? '(пусто)' : $s);
    }
}
