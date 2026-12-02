<?php

declare(strict_types=1);

namespace LocAI\Cli;

use LocAI\Sandbox\ProjectExporter;
use LocAI\Sandbox\SandboxManager;

/**
 * Ручное управление песочницами (без модели):
 *   sandbox build | start | exec ID "команда" | put ID PATH < файл | export ID PATH [--dest=] | list | stop ID|all | cleanup
 */
final class SandboxCommand
{
    /**
     * @param array<string, string|bool> $flags --profile, --php, --network, --root, --timeout
     */
    public function __construct(
        private SandboxManager $sandbox,
        private array $flags,
        private string $defaultRoot,
    ) {
    }

    public function run(array $args): int
    {
        return match ($args[0] ?? 'list') {
            'build' => $this->build(),
            'start' => $this->start(),
            'exec'  => isset($args[1], $args[2]) ? $this->exec($args[1], implode(' ', array_slice($args, 2))) : $this->usage(),
            'put'   => isset($args[1], $args[2]) ? $this->put($args[1], $args[2]) : $this->usage(),
            'export' => isset($args[1], $args[2]) ? $this->export($args[1], $args[2]) : $this->usage(),
            'list'  => $this->list(),
            'cleanup' => $this->cleanup(),
            'stop'  => isset($args[1]) ? $this->stop($args[1]) : $this->usage(),
            default => $this->usage(),
        };
    }

    private function usage(): int
    {
        echo "php bin/chat.php sandbox build [--php=8.3]                    собрать образ\n",
             "php bin/chat.php sandbox start [--php=] [--network=] [--root=]  запустить, проект копируется в /tmp/workspace\n",
             "php bin/chat.php sandbox exec ID \"команда\" [--timeout=30]       выполнить команду внутри\n",
             "php bin/chat.php sandbox put ID PATH < файл                    записать файл внутрь (путь от /tmp/workspace)\n",
             "php bin/chat.php sandbox export ID PATH [--dest=DIR]           перенести файл/папку в проект (без удаления)\n",
             "php bin/chat.php sandbox list                                  запущенные песочницы\n",
             "php bin/chat.php sandbox stop ID|all                           остановить и удалить\n",
             "php bin/chat.php sandbox cleanup                               удалить осиротевшие (агент упал)\n";
        $net = $this->sandbox->networkOptions($this->flag('profile'));
        echo '  сети:      ', $net['default'], ' по умолчанию; разрешено: ', implode(', ', $net['allowed']),
             " (storage/docker.json → network_allowed)\n";
        return 1;
    }

    private function build(): int
    {
        $image = $this->sandbox->build($this->flag('profile'), $this->flag('php'));
        echo "Готово: {$image}\n";
        return 0;
    }

    private function start(): int
    {
        $info = $this->sandbox->start(
            ['profile' => $this->flag('profile'), 'php' => $this->flag('php'), 'network' => $this->flag('network')],
            $this->flag('root') ?? $this->defaultRoot,
            static function (string $msg): void {
                echo $msg, "\n";
            },
        );
        echo "\nПесочница {$info['id']} запущена\n";
        $this->printInfo($info);
        echo "\nДальше: php bin/chat.php sandbox exec {$info['id']} \"php -v\"\n";
        return 0;
    }

    private function exec(string $id, string $command): int
    {
        $timeout = $this->flag('timeout');
        $r = $this->sandbox->exec($id, $command, $timeout !== null ? (int) $timeout : null);
        echo $r['out'];
        if ($r['err'] !== '') {
            fwrite(STDERR, $r['err']);
        }
        if ($r['timedOut']) {
            fwrite(STDERR, "\n[превышено время выполнения]\n");
        }
        if ($r['killed']) {
            fwrite(STDERR, "\n[процесс убит — вероятно, не хватило памяти]\n");
        }
        if ($r['cut']) {
            fwrite(STDERR, "\n[вывод обрезан]\n");
        }
        fwrite(STDERR, "[код выхода: {$r['code']}]\n");
        return $r['code'] === 0 ? 0 : 1;
    }

    private function put(string $id, string $path): int
    {
        $bytes = $this->sandbox->putFile($id, $path, (string) stream_get_contents(STDIN));
        echo "Записано: {$path} ({$bytes} байт)\n";
        return 0;
    }

    private function export(string $id, string $path): int
    {
        $info = $this->sandbox->describe($id) ?? throw new \LocAI\Sandbox\SandboxException("Песочницы {$id} нет");
        $r = (new ProjectExporter($this->sandbox, $info['project']))->export($id, $path, $this->flag('dest'));
        foreach ($r['added'] as $p) {
            echo "+ {$p}\n";
        }
        foreach ($r['replaced'] as $p) {
            echo "~ {$p}\n";
        }
        printf("В %s: добавлено %d, заменено %d, без изменений %d\n",
            $info['project'], count($r['added']), count($r['replaced']), count($r['unchanged']));
        return 0;
    }

    private function cleanup(): int
    {
        $removed = $this->sandbox->cleanup();
        echo $removed === [] ? "Осиротевших песочниц нет\n" : 'Удалены: ' . implode(', ', $removed) . "\n";
        return 0;
    }

    private function list(): int
    {
        $all = $this->sandbox->list();
        if ($all === []) {
            echo "Песочниц нет\n";
            return 0;
        }
        foreach ($all as $info) {
            echo "\n{$info['id']}  ({$info['status']})\n";
            $this->printInfo($info);
        }
        return 0;
    }

    private function stop(string $id): int
    {
        if ($id === 'all') {
            echo 'Остановлено: ', $this->sandbox->stopAll(), "\n";
            return 0;
        }
        if (!$this->sandbox->stop($id)) {
            echo "Песочницы {$id} не было\n";
            return 1;
        }
        echo "Песочница {$id} остановлена\n";
        return 0;
    }

    private function printInfo(array $info): void
    {
        $age = $info['started'] > 0 ? (int) round((time() - $info['started']) / 60) . ' мин' : '?';
        $owner = $info['owner'] > 0 ? "агент, pid {$info['owner']}" : 'вручную (sandbox start)';
        echo "  контейнер: {$info['container']}\n",
             "  владелец:  {$owner}\n",
             "  образ:     {$info['image']} (профиль {$info['profile']}, PHP {$info['php']})\n",
             "  сеть:      {$info['network']}\n",
             "  проект:    {$info['project']} → {$info['workspace']}\n",
             "  работает:  {$age}\n";
    }

    private function flag(string $name): ?string
    {
        $v = $this->flags[$name] ?? null;
        return is_string($v) && $v !== '' ? $v : null;
    }
}
