<?php

declare(strict_types=1);

namespace LocAI\Tools;

use LocAI\Sandbox\ProjectExporter;
use LocAI\Sandbox\SandboxManager;

/**
 * Инструменты песочницы для модели: sandbox.start / sandbox.exec / sandbox.stop.
 *
 * Модель управляет только теми песочницами, которые запустила сама (в этом сеансе агента).
 * shutdown() останавливает их при выходе — его нужно вызвать из register_shutdown_function.
 */
final class SandboxTools
{
    private const HINT = 'Песочница (sandbox_*): Docker-контейнер с PHP CLI, composer, sqlite, Node.js (npm) и rg, где копия проекта лежит '
        . 'в /tmp/workspace. Там можно создавать и править файлы и выполнять любые команды — проект на диске '
        . 'от этого не меняется. Чтобы просто выполнить кусок кода — sandbox_run. Для работы в несколько шагов: '
        . 'sandbox_start, файлы — sandbox_put_file, команды — sandbox_exec, в конце sandbox_stop. '
        . 'Если сеть песочницы none, интернета нет: composer require/install, npm install/ci, curl, apt и т.п. не сработают — '
        . 'если команда упала из-за сети, сразу сообщи об этом пользователю, не ищи обходных путей. '
        . 'node_modules в песочницу не копируется: Node-проекту сначала нужен npm ci, а для него — сеть bridge. '
        . 'Напрямую файлы проекта не меняются: правь их в песочнице, проверяй, затем переноси в проект через '
        . 'sandbox_export (только добавление и замена файлов). Удалять файлы проекта нельзя — если что-то '
        . 'нужно удалить, перечисли эти файлы пользователю в ответе. '
        . 'Береги токены: файлы не переписывай целиком без нужды — точечные правки делай командами в песочнице '
        . '(sed, php-скрипт, patch), копируй и переименовывай через cp/mv; sandbox_put_file — только для новых '
        . 'файлов или полной переделки. Готовые файлы переноси через sandbox_export, а не печатай их в ответе.';

    /** Сколько символов stderr показывать модели максимум (stdout обычно важнее объёмом) */
    private const STDERR_CHARS = 2000;

    /** @var array<string, true> id песочниц этого сеанса (ключ из цифр PHP делает int — читать через ids()) */
    private array $started = [];
    /** @var callable(string): void */
    private $log;

    public function __construct(
        private SandboxManager $manager,
        private string $projectRoot,
        ?callable $log = null,
    ) {
        $this->log = $log ?? static fn () => null;
    }

    public function register(ToolRunner $runner): void
    {
        $runner->addHandler('sandbox.start', fn (array $v) => $this->start($v), self::HINT);
        $runner->addHandler('sandbox.exec', fn (array $v, int $max) => $this->exec($v, $max), self::HINT);
        $runner->addHandler('sandbox.stop', fn (array $v) => $this->stop($v), self::HINT);
        $runner->addHandler('sandbox.put_file', fn (array $v) => $this->putFile($v), self::HINT);
        $runner->addHandler('sandbox.run', fn (array $v, int $max) => $this->run($v, $max), self::HINT);
        $runner->addHandler('sandbox.export', fn (array $v) => $this->export($v), self::HINT);
        // Описание sandbox_start строится по docker.json: модель не должна обещать себе сеть, которую запретили
        $runner->describeHandler('sandbox.start', $this->startDescription(), ['network' => $this->networkDescription()]);
    }

    /** Что модель видит о запуске песочницы: какие сети реально разрешены профилем */
    private function startDescription(): string
    {
        $net = $this->manager->networkOptions();
        $network = count($net['allowed']) > 1
            ? 'Сети: ' . implode(', ', $net['allowed']) . ' (по умолчанию ' . $net['default'] . ').'
            : 'Сеть только ' . $net['allowed'][0] . ' — без интернета.';
        return 'Запустить песочницу (Docker: PHP CLI, composer, sqlite, Node.js/npm) с копией проекта в /tmp/workspace '
            . '— чтобы выполнять и проверять код. Одна песочница за раз; если уже запущена — вернёт её id. '
            . $network;
    }

    /** Описание параметра network: ровно список из storage/docker.json → network_allowed */
    private function networkDescription(): string
    {
        $net = $this->manager->networkOptions();
        $list = implode('; ', array_map(
            static fn (string $n): string => $n . ' — ' . SandboxManager::networkLabel($n),
            $net['allowed'],
        ));
        return count($net['allowed']) > 1
            ? "Сеть: {$list}; по умолчанию {$net['default']}"
            : "Сеть: {$list}. Другие сети профилем запрещены (storage/docker.json → network_allowed), указать другую нельзя";
    }

    /** Удалить осиротевшие песочницы (агент упал, не остановив их). Ошибки Docker — молча: песочница может и не понадобиться */
    public function cleanup(): void
    {
        try {
            $removed = $this->manager->cleanup();
        } catch (\RuntimeException) {
            return;
        }
        if ($removed !== []) {
            ($this->log)('Удалены осиротевшие песочницы: ' . implode(', ', $removed));
        }
    }

    private function start(array $v): string
    {
        [$info, $reused] = $this->ensure($v);
        if ($reused) {
            return "Песочница {$info['id']} уже запущена (PHP {$info['php']}, сеть: {$info['network']}) — используй её. "
                . 'Чтобы запустить с другими параметрами, сначала останови её.';
        }
        $network = $info['network'] === 'none'
            ? ' Сети нет: composer require/install, npm install/ci, curl, apt работать не будут.'
            : '';
        $warnings = ($info['warnings'] ?? []) === [] ? '' : "\nВнимание: " . implode("\n", $info['warnings']);
        return "Песочница {$info['id']} запущена: PHP {$info['php']}, сеть: {$info['network']}.{$network} "
            . "Копия проекта — в {$info['workspace']} (рабочая папка команд). "
            . "Выполняй команды через sandbox_exec(id=\"{$info['id']}\", command=\"...\").{$warnings}";
    }

    /**
     * Живая песочница сеанса или новая.
     * @return array{0: array, 1: bool} [описание, true — уже была]
     */
    private function ensure(array $v): array
    {
        foreach ($this->ids() as $id) {
            $info = $this->manager->describe($id);
            if ($info !== null && $info['status'] === 'running') {
                return [$info, true];
            }
            unset($this->started[$id]);
        }

        $info = $this->manager->start(
            [
                'profile' => $v['profile'] ?? null,
                'php'     => $v['php'] ?? null,
                'network' => $v['network'] ?? null,
                'owner'   => getmypid(),
            ],
            $this->projectRoot,
            $this->log,
        );
        $this->started[$info['id']] = true;
        ($this->log)("Песочница {$info['id']} запущена");
        return [$info, false];
    }

    private function putFile(array $v): string
    {
        $id = $this->resolveId($v['id'] ?? null);
        $path = (string) ($v['path'] ?? '');
        $bytes = $this->manager->putFile($id, $path, (string) ($v['content'] ?? ''));
        return "Файл {$path} записан в песочнице {$id} ({$bytes} байт).";
    }

    /** Перенести файл/папку из песочницы в проект: только добавление и замена */
    private function export(array $v): string
    {
        $id = $this->resolveId($v['id'] ?? null);
        $src = (string) ($v['path'] ?? '');
        $r = (new ProjectExporter($this->manager, $this->projectRoot))->export($id, $src, $v['dest'] ?? null);

        $changed = count($r['added']) + count($r['replaced']);
        ($this->log)(sprintf('В проект перенесено: +%d, ~%d (%s)', count($r['added']), count($r['replaced']), $src));

        $lines = [sprintf(
            'Перенесено в проект: добавлено %d, заменено %d, без изменений %d (%s).',
            count($r['added']), count($r['replaced']), count($r['unchanged']), self::bytes($r['bytes']),
        )];
        $list = [...array_map(static fn ($p) => "+ {$p}", $r['added']), ...array_map(static fn ($p) => "~ {$p}", $r['replaced'])];
        if (count($list) > 50) {
            $list = [...array_slice($list, 0, 50), '… и ещё ' . (count($list) - 50)];
        }
        array_push($lines, ...$list);
        if ($changed === 0) {
            $lines[] = 'Файлы в проекте уже совпадают с песочницей.';
        }
        $lines[] = 'Не переносились: ' . implode(', ', $r['excluded']) . '. Удаление не выполняется: '
            . 'если какие-то файлы проекта больше не нужны, перечисли их пользователю в ответе.';
        return implode("\n", $lines);
    }

    private static function bytes(int $n): string
    {
        return $n >= 1024 ? round($n / 1024, 1) . ' КБ' : $n . ' Б';
    }

    /**
     * Выполнить код одним вызовом: если песочница сеанса уже есть — в ней,
     * иначе во временной, которая сразу останавливается.
     */
    private function run(array $v, int $maxChars): string
    {
        $file = (string) ($v['filename'] ?? 'run.php');
        $command = (string) ($v['command'] ?? ('php ' . escapeshellarg($file)));

        [$info, $reused] = $this->ensure($v);
        $id = $info['id'];
        try {
            $this->manager->putFile($id, $file, (string) ($v['code'] ?? ''));
            $result = $this->exec(['id' => $id, 'command' => $command, 'timeout' => $v['timeout'] ?? null], $maxChars);
        } finally {
            if (!$reused) {
                $this->manager->stop($id);
                unset($this->started[$id]);
                ($this->log)("Песочница {$id} остановлена (разовый запуск)");
            }
        }
        $where = $reused
            ? "Выполнено в песочнице {$id} (файл {$file} остался в ней)."
            : 'Выполнено во временной песочнице, она уже остановлена.';
        return "{$where} Команда: {$command}\n{$result}";
    }

    private function exec(array $v, int $maxChars): string
    {
        $id = $this->resolveId($v['id'] ?? null);
        $command = (string) ($v['command'] ?? '');
        $timeout = isset($v['timeout']) ? max(1, (int) $v['timeout']) : null;

        $r = $this->manager->exec($id, $command, $timeout, $maxChars * 4 + 4096);

        $parts = ["Код выхода: {$r['code']}"];
        if ($r['timedOut']) {
            $parts[0] .= ' (превышено время выполнения — команда остановлена)';
        } elseif ($r['killed']) {
            $parts[0] .= ' (процесс убит — вероятно, не хватило памяти)';
        } elseif ($r['cut']) {
            $parts[0] .= ' (вывод слишком длинный — команда остановлена, показано начало)';
        }
        $err = trim(mb_scrub($r['err'], 'UTF-8'));
        if ($err !== '') {
            if (mb_strlen($err) > self::STDERR_CHARS) {
                $err = '…' . mb_substr($err, -self::STDERR_CHARS);
            }
            $parts[] = "--- stderr ---\n{$err}";
        }
        $out = rtrim(mb_scrub($r['out'], 'UTF-8'));
        $parts[] = $out !== '' ? "--- stdout ---\n{$out}" : '(stdout пуст)';
        return implode("\n", $parts);
    }

    private function stop(array $v): string
    {
        $id = $this->resolveId($v['id'] ?? null);
        $this->manager->stop($id);
        unset($this->started[$id]);
        ($this->log)("Песочница {$id} остановлена");
        return "Песочница {$id} остановлена, изменения в ней удалены.";
    }

    /** @return string[] id запущенных и ещё работающих песочниц сеанса */
    public function activeIds(): array
    {
        return array_values(array_filter(
            $this->ids(),
            fn (string $id) => ($this->manager->describe($id)['status'] ?? null) === 'running',
        ));
    }

    /** Остановить все песочницы сеанса (при выходе агента) */
    public function shutdown(): void
    {
        foreach ($this->ids() as $id) {
            try {
                $this->manager->stop($id);
                ($this->log)("Песочница {$id} остановлена (выход)");
            } catch (\Throwable $e) {
                ($this->log)("Не удалось остановить песочницу {$id}: " . $e->getMessage());
            }
        }
        $this->started = [];
    }

    /** id из параметра или единственная песочница сеанса */
    private function resolveId(?string $id): string
    {
        if ($id !== null && $id !== '') {
            if (!isset($this->started[$id])) {
                throw new ToolFailure("Песочница {$id} не из этого сеанса. Твои: " . $this->listStarted());
            }
            return $id;
        }
        return match (count($this->started)) {
            0       => throw new ToolFailure('Песочница не запущена — сначала вызови sandbox_start'),
            1       => $this->ids()[0],
            default => throw new ToolFailure('Запущено несколько песочниц — укажи id: ' . $this->listStarted()),
        };
    }

    private function listStarted(): string
    {
        return $this->started === [] ? 'нет' : implode(', ', $this->ids());
    }

    /** @return string[] */
    private function ids(): array
    {
        return array_map('strval', array_keys($this->started));
    }
}
