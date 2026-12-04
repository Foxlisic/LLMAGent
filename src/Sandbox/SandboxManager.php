<?php

declare(strict_types=1);

namespace LocAI\Sandbox;

use LocAI\Support\Process;

/**
 * Песочницы в Docker по правилам storage/docker.json.
 *
 * Параметры (профиль, версия PHP, сеть) только выбираются из разрешённых;
 * docker-compose.yml собирает сам менеджер — опасным опциям (privileged, монтирование хоста,
 * docker.sock, cap_add, сеть хоста) неоткуда взяться.
 *
 * Состояние не хранится отдельно: список песочниц берётся из Docker по меткам locai.*.
 */
final class SandboxManager
{
    private const LABEL = 'locai.sandbox';
    /** Где внутри контейнера лежит проект (только чтение), откуда он копируется в workspace */
    private const PROJECT_MOUNT = '/project';
    /** Режимы сети, которые вообще умеет песочница. host и монтирование docker.sock недоступны всегда */
    private const NETWORK_MODES = ['none', 'bridge'];

    private array $config;

    /**
     * @param string $baseDir папка шаблона (относительно неё ищутся Dockerfile)
     * @param string $stateDir куда класть docker-compose.yml запущенных песочниц
     */
    public function __construct(
        string $configFile,
        private string $baseDir,
        private string $stateDir,
    ) {
        if (!is_file($configFile)) {
            throw new SandboxException("Нет файла настроек песочницы: {$configFile}");
        }
        $config = json_decode((string) file_get_contents($configFile), true);
        if (!is_array($config) || !is_array($config['profiles'] ?? null) || $config['profiles'] === []) {
            throw new SandboxException("{$configFile}: ожидается JSON с непустым profiles");
        }
        $this->config = $config;
        self::checkNetworks($config);
    }

    /**
     * Правила сетей из docker.json проверяются сразу: только режимы из NETWORK_MODES, и значение
     * по умолчанию — среди разрешённых. Иначе описание инструмента sandbox_start расходится с тем,
     * что действительно разрешено: модель обещает себе интернет, которого нет.
     */
    private static function checkNetworks(array $config): void
    {
        foreach ($config['profiles'] as $name => $profile) {
            $allowed = $profile['network_allowed'] ?? ['none'];
            if (!is_array($allowed) || $allowed === []) {
                throw new SandboxException("Профиль «{$name}»: network_allowed — непустой список");
            }
            foreach ($allowed as $net) {
                if (!in_array($net, self::NETWORK_MODES, true)) {
                    throw new SandboxException(sprintf(
                        'Профиль «%s»: сеть «%s» недопустима. Разрешено: %s',
                        $name, (string) $net, implode(', ', self::NETWORK_MODES),
                    ));
                }
            }
            $default = $profile['network'] ?? $allowed[0];
            if (!in_array($default, $allowed, true)) {
                throw new SandboxException("Профиль «{$name}»: network «{$default}» не входит в network_allowed");
            }
        }
    }

    public function profiles(): array
    {
        return $this->config['profiles'];
    }

    /** Профиль с проверкой имени */
    public function profile(?string $name): array
    {
        $name ??= $this->config['default_profile'] ?? array_key_first($this->config['profiles']);
        $profile = $this->config['profiles'][$name]
            ?? throw new SandboxException("Нет профиля «{$name}». Есть: " . implode(', ', array_keys($this->config['profiles'])));
        return $profile + ['name' => $name];
    }

    /**
     * Сети профиля: что разрешено и что по умолчанию — чтобы описание инструмента sandbox_start
     * совпадало с правилами docker.json.
     * @return array{default: string, allowed: string[]}
     */
    public function networkOptions(?string $profileName = null): array
    {
        $profile = $this->profile($profileName);
        $allowed = array_values(array_map('strval', $profile['network_allowed'] ?? ['none']));
        return [
            'default' => (string) ($profile['network'] ?? $allowed[0]),
            'allowed' => $allowed,
        ];
    }

    /** Что режим сети даёт песочнице — для описаний, чтобы модель не гадала */
    public static function networkLabel(string $network): string
    {
        return match ($network) {
            'none'   => 'без интернета',
            'bridge' => 'с интернетом (видно и сервисы хоста, слушающие 0.0.0.0; 127.0.0.1 внутри контейнера — это сам контейнер)',
            default  => $network,
        };
    }

    public function image(array $profile, string $php): string
    {
        return str_replace('{php}', $php, $profile['image']);
    }

    /** Проверка, что Docker установлен и демон отвечает */
    public function ensureDocker(): void
    {
        $r = $this->docker(['version', '--format', '{{.Server.Version}}'], 15, false);
        if ($r['code'] !== 0) {
            $why = trim($r['err']) ?: 'docker не найден';
            throw new SandboxException('Docker недоступен: ' . self::tail($why));
        }
    }

    public function imageExists(string $image): bool
    {
        return $this->docker(['image', 'inspect', $image], 30, false)['code'] === 0;
    }

    /** Сборка образа профиля (вывод — в консоль) */
    public function build(?string $profileName, ?string $php): string
    {
        $this->ensureDocker();
        $profile = $this->profile($profileName);
        $php = $this->pick($php, $profile['php_versions'], 'версия PHP');
        $image = $this->image($profile, $php);
        $context = $this->baseDir . '/' . $profile['dockerfile'];
        if (!is_file($context . '/Dockerfile')) {
            throw new SandboxException("Нет Dockerfile: {$context}/Dockerfile");
        }

        $code = Process::passthru(['docker', 'build', '--build-arg', "PHP_VERSION={$php}", '-t', $image, $context]);
        if ($code !== 0) {
            throw new SandboxException("Сборка {$image} не удалась (код {$code})");
        }
        return $image;
    }

    /**
     * Запустить песочницу и скопировать в неё проект.
     *
     * @param array{profile?: ?string, php?: ?string, network?: ?string, owner?: int} $params
     *        owner — pid процесса-владельца (агента); 0 — ручная песочница, автоматически не удаляется
     * @param callable(string): void|null $log сообщения о ходе запуска
     * @return array описание песочницы (см. describe())
     */
    public function start(array $params, string $projectRoot, ?callable $log = null): array
    {
        $log ??= static fn () => null;
        $profile = $this->profile($params['profile'] ?? null);
        $php = $this->pick($params['php'] ?? null, $profile['php_versions'], 'версия PHP');
        $net = $this->networkOptions($profile['name']);
        $network = $this->pick($params['network'] ?? $net['default'], $net['allowed'], 'сеть');

        $project = realpath($projectRoot);
        if ($project === false || !is_dir($project)) {
            throw new SandboxException("Папка проекта не найдена: {$projectRoot}");
        }

        $this->ensureDocker();
        $running = $this->list();
        $max = (int) ($this->config['max_containers'] ?? 1);
        if (count($running) >= $max) {
            throw new SandboxException(sprintf(
                'Уже запущено песочниц: %d (лимит %d): %s. Остановите лишние.',
                count($running), $max, implode(', ', array_column($running, 'id')),
            ));
        }

        $image = $this->image($profile, $php);
        if (!$this->imageExists($image)) {
            $log("Образа {$image} нет — собираю (один раз, нужен интернет)...");
            $this->build($profile['name'], $php);
        }

        $id = bin2hex(random_bytes(3));
        $name = $this->name($id);
        $dir = $this->stateDir . '/' . $id;
        if (!is_dir($dir) && !mkdir($dir, 0775, true)) {
            throw new SandboxException("Не удалось создать {$dir}");
        }
        $owner = (int) ($params['owner'] ?? 0);
        $compose = $this->compose($id, $profile, $php, $image, $network, $project, $owner);
        file_put_contents($dir . '/docker-compose.yml', json_encode($compose, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n");

        $log("Запускаю {$name} ({$image}, сеть: {$network})...");
        if ($network === 'bridge') {
            $log('Сеть bridge: есть интернет — composer/npm/apt/curl работают; '
                . 'учти, что контейнер видит и сервисы хоста, слушающие 0.0.0.0.');
        }
        $up = $this->runCompose($id, ['up', '-d', '--pull', 'never'], 120);
        if ($up['code'] !== 0) {
            $this->stop($id);
            throw new SandboxException('docker compose up: ' . self::tail($up['err'] ?: $up['out']));
        }

        $log('Копирую проект в ' . $profile['workspace'] . '...');
        $copy = $this->copyProject($name, $profile);
        if ($copy['code'] !== 0) {
            $this->stop($id);
            throw new SandboxException('Не удалось скопировать проект: ' . self::tail($copy['err'] ?: $copy['out']));
        }

        $info = $this->describe($id) ?? throw new SandboxException("Песочница {$id} не запустилась");
        // Ошибки чтения отдельных файлов (нет прав у пользователя песочницы) не меняют код выхода
        // конвейера tar | tar — поэтому сообщаем о них отдельно, а не теряем молча
        $info['warnings'] = self::copyWarnings($copy['err']);
        foreach ($info['warnings'] as $w) {
            $log("Внимание: {$w}");
        }
        return $info;
    }

    /** @return string[] понятные сообщения о файлах, которые не скопировались */
    private static function copyWarnings(string $stderr): array
    {
        $skipped = [];
        $other = [];
        foreach (explode("\n", trim($stderr)) as $line) {
            if ($line === '') {
                continue;
            }
            if (preg_match('~tar: \./(.+?): Cannot open: Permission denied~', $line, $m)) {
                $skipped[] = $m[1];
            } elseif (!str_contains($line, 'Exiting with failure status')) {
                $other[] = $line;
            }
        }
        $warnings = [];
        if ($skipped !== []) {
            $list = implode(', ', array_slice($skipped, 0, 10)) . (count($skipped) > 10 ? ' и ещё ' . (count($skipped) - 10) : '');
            $warnings[] = 'не скопированы — нет прав на чтение у пользователя песочницы (uid 1000): ' . $list;
        }
        if ($other !== []) {
            $warnings[] = 'при копировании: ' . self::tail(implode('; ', $other));
        }
        return $warnings;
    }

    /**
     * Выполнить команду в песочнице (любую — внутри контейнера можно всё).
     * killed — процесс убит до таймаута (обычно нехватка памяти).
     * @return array{code: int, out: string, err: string, timedOut: bool, cut: bool, killed: bool}
     */
    public function exec(string $id, string $command, ?int $timeout = null, int $maxBytes = 1_000_000): array
    {
        $info = $this->running($id);
        $profile = $this->profile($info['profile']);
        $default = (int) ($profile['exec_timeout'] ?? 30);
        $timeout = min($timeout ?? $default, (int) ($profile['exec_timeout_max'] ?? $default));

        // timeout внутри контейнера убивает зависшую команду; снаружи — запас на случай, если не сработал
        $started = microtime(true);
        $result = $this->docker(
            ['exec', '-w', $info['workspace'], $info['container'], 'timeout', '-k', '2', (string) $timeout, 'sh', '-c', $command],
            $timeout + 10,
            true,
            $maxBytes,
        );
        $elapsed = microtime(true) - $started;
        // 124 — сработал timeout; 137 — убит по KILL: по таймауту или из-за памяти
        $result['timedOut'] = $result['timedOut'] || $result['code'] === 124
            || ($result['code'] === 137 && $elapsed >= $timeout);
        $result['killed'] = $result['code'] === 137 && !$result['timedOut'];
        return $result;
    }

    /** Остановить и удалить песочницу. false — такой не было */
    public function stop(string $id): bool
    {
        $id = self::checkId($id);
        $file = $this->stateDir . '/' . $id . '/docker-compose.yml';
        $existed = $this->describe($id) !== null || is_file($file);

        if (is_file($file)) {
            $this->runCompose($id, ['down', '--timeout', '2', '--remove-orphans'], 60);
        }
        $this->docker(['rm', '-f', $this->name($id)], 30, false); // на случай, если compose-файла уже нет

        if (is_file($file)) {
            unlink($file);
        }
        if (is_dir($this->stateDir . '/' . $id)) {
            @rmdir($this->stateDir . '/' . $id);
        }
        return $existed;
    }

    /**
     * Записать файл внутрь песочницы (путь относительно workspace или абсолютный внутри контейнера).
     * @return int сколько байт записано
     */
    public function putFile(string $id, string $path, string $content): int
    {
        $info = $this->running($id);
        $profile = $this->profile($info['profile']);
        $max = (int) ($profile['put_max_bytes'] ?? 1_048_576);
        if (strlen($content) > $max) {
            throw new SandboxException(sprintf('Файл слишком большой: %d байт (лимит %d)', strlen($content), $max));
        }
        $path = trim($path);
        if ($path === '' || str_contains($path, "\0")) {
            throw new SandboxException('Пустой или неверный путь');
        }

        // Путь передаётся отдельным аргументом ($1), а не вставляется в скрипт — экранировать нечего
        $script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
        $r = $this->docker(
            ['exec', '-i', '-w', $info['workspace'], $info['container'], 'sh', '-c', $script, 'sh', $path],
            60, true, 100_000, $content,
        );
        if ($r['code'] !== 0) {
            throw new SandboxException("Не удалось записать {$path}: " . self::tail($r['err'] ?: $r['out']));
        }
        return strlen($content);
    }

    /**
     * Файлы внутри workspace песочницы (обычные файлы; симлинки и спецфайлы пропускаются).
     * @param string $path относительно workspace, уже нормализованный ('.' — весь workspace)
     * @param string[] $exclude имена папок/файлов, которые пропускать на любом уровне
     * @return array<int, array{path: string, size: int}> пути относительно workspace
     */
    public function listFiles(string $id, string $path, array $exclude = []): array
    {
        $info = $this->running($id);
        // ./ впереди — чтобы путь не приняли за опцию find
        $start = $path === '.' ? '.' : './' . $path;
        $args = ['exec', '-w', $info['workspace'], $info['container'], 'find', $start];
        if ($exclude !== []) {
            $args[] = '(';
            foreach (array_values($exclude) as $i => $name) {
                if ($i > 0) {
                    $args[] = '-o';
                }
                array_push($args, '-name', $name);
            }
            array_push($args, ')', '-prune', '-o');
        }
        array_push($args, '-type', 'f', '-printf', '%s\t%p\0');

        $r = $this->docker($args, 60, true, 5_000_000);
        if ($r['code'] !== 0) {
            throw new SandboxException("Нет такого файла или папки в песочнице: {$path}" . (trim($r['err']) !== '' ? ' (' . self::tail($r['err']) . ')' : ''));
        }
        if ($r['cut']) {
            throw new SandboxException("Слишком много файлов в {$path} — укажи папку поуже");
        }
        $files = [];
        foreach (explode("\0", $r['out']) as $line) {
            if ($line === '' || !str_contains($line, "\t")) {
                continue;
            }
            [$size, $file] = explode("\t", $line, 2);
            $files[] = ['path' => preg_replace('~^\./~', '', $file), 'size' => (int) $size];
        }
        return $files;
    }

    /** Содержимое файла из workspace песочницы */
    public function readFile(string $id, string $path, int $maxBytes): string
    {
        $info = $this->running($id);
        $r = $this->docker(['exec', '-w', $info['workspace'], $info['container'], 'cat', '--', './' . $path], 60, true, $maxBytes);
        if ($r['code'] !== 0) {
            throw new SandboxException("Не удалось прочитать {$path} в песочнице: " . self::tail($r['err']));
        }
        if ($r['cut']) {
            throw new SandboxException("Файл {$path} больше лимита ({$maxBytes} байт)");
        }
        return $r['out'];
    }

    /**
     * Удалить «осиротевшие» песочницы: их агент завершился, не остановив их (упал, убит).
     * Ручные (owner = 0, запущены через CLI) не трогает — для них есть stop.
     * @return string[] id удалённых
     */
    public function cleanup(): array
    {
        $removed = [];
        foreach ($this->list() as $sb) {
            if ($sb['owner'] > 0 && !self::processAlive($sb['owner'])) {
                $this->stop($sb['id']);
                $removed[] = $sb['id'];
            }
        }
        return $removed;
    }

    /** @return int сколько остановлено */
    public function stopAll(): int
    {
        $n = 0;
        foreach ($this->list() as $sb) {
            $this->stop($sb['id']);
            $n++;
        }
        return $n;
    }

    /** @return array[] все песочницы (по меткам Docker) */
    public function list(): array
    {
        $ids = $this->docker(['ps', '-aq', '--filter', 'label=' . self::LABEL . '=1'], 30);
        $ids = array_filter(explode("\n", trim($ids['out'])));
        if ($ids === []) {
            return [];
        }
        $inspect = $this->docker(['inspect', ...$ids], 30);
        $result = [];
        foreach (json_decode($inspect['out'], true) ?: [] as $c) {
            $result[] = self::info($c);
        }
        return $result;
    }

    public function describe(string $id): ?array
    {
        $r = $this->docker(['inspect', $this->name(self::checkId($id))], 30, false);
        if ($r['code'] !== 0) {
            return null;
        }
        $c = json_decode($r['out'], true)[0] ?? null;
        return is_array($c) && isset($c['Config']['Labels'][self::LABEL]) ? self::info($c) : null;
    }

    // --- внутреннее ---

    private function running(string $id): array
    {
        $info = $this->describe($id) ?? throw new SandboxException("Песочницы {$id} нет");
        if ($info['status'] !== 'running') {
            throw new SandboxException("Песочница {$id} не запущена (статус: {$info['status']})");
        }
        return $info;
    }

    /** Жив ли процесс-владелец (Linux: /proc; pid мог достаться другой программе — проверяем, что это php) */
    private static function processAlive(int $pid): bool
    {
        $cmdline = @file_get_contents("/proc/{$pid}/cmdline");
        if ($cmdline === false) {
            return function_exists('posix_kill') && @posix_kill($pid, 0); // не Linux — хотя бы так
        }
        // владелец — сеанс PHP или Node (cli/locai.js, GUI на Electron); pid мог достаться чужому процессу
        return (bool)preg_match('/php|node|electron/i', $cmdline);
    }

    /** docker-compose.yml (JSON — это валидный YAML) */
    private function compose(string $id, array $profile, string $php, string $image, string $network, string $project, int $owner): array
    {
        $service = [
            'image'          => $image,
            'container_name' => $this->name($id),
            'init'           => true, // корректная остановка sleep
            'command'        => ['sleep', 'infinity'],
            'working_dir'    => $profile['workspace'],
            'mem_limit'      => $profile['memory'] ?? '512m',
            'memswap_limit'  => $profile['memory'] ?? '512m', // без swap
            'cpus'           => (float) ($profile['cpus'] ?? 1),
            'pids_limit'     => (int) ($profile['pids'] ?? 128),
            'cap_drop'       => ['ALL'],
            'security_opt'   => ['no-new-privileges:true'],
            'volumes'        => [[
                'type'      => 'bind',
                'source'    => $project,
                'target'    => self::PROJECT_MOUNT,
                'read_only' => true,
            ]],
            'labels' => [
                self::LABEL        => '1',
                'locai.id'         => $id,
                'locai.profile'    => $profile['name'],
                'locai.php'        => $php,
                'locai.network'    => $network,
                'locai.project'    => $project,
                'locai.workspace'  => $profile['workspace'],
                'locai.owner'      => (string) $owner,
                'locai.started'    => (string) time(),
            ],
        ];
        // Режим сети всегда явный и только из NETWORK_MODES (проверено в checkNetworks и pick)
        $service['network_mode'] = $network;
        return ['name' => $this->name($id), 'services' => ['sandbox' => $service]];
    }

    /** Копия проекта в workspace от имени пользователя песочницы (tar — чтобы исключить .git и т.п.) */
    private function copyProject(string $container, array $profile): array
    {
        $exclude = '';
        foreach ($profile['copy_exclude'] ?? [] as $pattern) {
            $exclude .= ' --exclude=' . escapeshellarg($pattern); // имя папки/файла на любом уровне
        }
        $ws = escapeshellarg($profile['workspace']);
        $script = "mkdir -p {$ws} && tar -C " . self::PROJECT_MOUNT . "{$exclude} -cf - . | tar -C {$ws} -xf -";
        return $this->docker(['exec', $container, 'sh', '-c', $script], 300);
    }

    private function runCompose(string $id, array $args, int $timeout): array
    {
        return $this->docker(
            ['compose', '-p', $this->name($id), '-f', $this->stateDir . '/' . $id . '/docker-compose.yml', ...$args],
            $timeout,
        );
    }

    private function docker(array $args, int $timeout, bool $mustExist = true, int $maxBytes = 1_000_000, ?string $stdin = null): array
    {
        try {
            return Process::run(['docker', ...$args], null, $timeout, $maxBytes, $stdin);
        } catch (\RuntimeException $e) {
            if ($mustExist) {
                throw new SandboxException('Docker недоступен: ' . $e->getMessage());
            }
            return ['code' => 1, 'out' => '', 'err' => $e->getMessage(), 'timedOut' => false, 'cut' => false];
        }
    }

    private function name(string $id): string
    {
        return ($this->config['name_prefix'] ?? 'locai-sb') . '-' . $id;
    }

    private static function info(array $c): array
    {
        $l = $c['Config']['Labels'] ?? [];
        return [
            'id'        => $l['locai.id'] ?? '?',
            'container' => ltrim((string) ($c['Name'] ?? ''), '/'),
            'status'    => $c['State']['Status'] ?? '?',
            'image'     => $c['Config']['Image'] ?? '?',
            'profile'   => $l['locai.profile'] ?? '?',
            'php'       => $l['locai.php'] ?? '?',
            'network'   => $l['locai.network'] ?? '?',
            'project'   => $l['locai.project'] ?? '?',
            'workspace' => $l['locai.workspace'] ?? '/tmp/workspace',
            'owner'     => (int) ($l['locai.owner'] ?? 0),
            'started'   => (int) ($l['locai.started'] ?? 0),
        ];
    }

    private function pick(?string $value, array $allowed, string $what): string
    {
        if ($allowed === []) {
            throw new SandboxException("В профиле не задано: {$what}");
        }
        $value ??= $allowed[0];
        if (!in_array($value, $allowed, true)) {
            throw new SandboxException("Недопустимо ({$what}): «{$value}». Разрешено: " . implode(', ', $allowed));
        }
        return $value;
    }

    private static function checkId(string $id): string
    {
        if (!preg_match('/^[a-f0-9]{6}$/', $id)) {
            throw new SandboxException("Неверный id песочницы: {$id}");
        }
        return $id;
    }

    private static function tail(string $text): string
    {
        $text = trim($text);
        return mb_strlen($text) > 600 ? '…' . mb_substr($text, -600) : $text;
    }
}
