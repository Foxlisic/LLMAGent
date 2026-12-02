<?php

declare(strict_types=1);

namespace LocAI\Support;

/**
 * Запуск внешней программы без shell (argv), с таймаутом и лимитом вывода.
 */
final class Process
{
    /**
     * @param string[] $argv
     * @param string|null $stdin данные на вход (null — /dev/null)
     * @return array{code: int, out: string, err: string, timedOut: bool, cut: bool}
     */
    public static function run(
        array $argv,
        ?string $cwd = null,
        int $timeout = 60,
        int $maxBytes = 1_000_000,
        ?string $stdin = null,
    ): array {
        $proc = proc_open($argv, [
            0 => $stdin === null ? ['file', '/dev/null', 'r'] : ['pipe', 'r'],
            1 => ['pipe', 'w'],
            2 => ['pipe', 'w'],
        ], $pipes, $cwd);
        if (!is_resource($proc)) {
            throw new \RuntimeException('Не удалось запустить ' . $argv[0]);
        }
        if ($stdin !== null) {
            fwrite($pipes[0], $stdin);
            fclose($pipes[0]);
        }

        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $out = '';
        $err = '';
        $deadline = microtime(true) + $timeout;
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
                } elseif (strlen($err) < $maxBytes) {
                    $err .= $chunk;
                }
            }
            if (strlen($out) > $maxBytes) {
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

        return ['code' => $code, 'out' => $out, 'err' => $err, 'timedOut' => $timedOut, 'cut' => $cut];
    }

    /** Запуск с выводом прямо в консоль (для долгих команд вроде docker build). Возвращает код выхода */
    public static function passthru(array $argv, ?string $cwd = null): int
    {
        $proc = proc_open($argv, [0 => ['file', '/dev/null', 'r'], 1 => STDOUT, 2 => STDERR], $pipes, $cwd);
        if (!is_resource($proc)) {
            throw new \RuntimeException('Не удалось запустить ' . $argv[0]);
        }
        return proc_close($proc);
    }
}
