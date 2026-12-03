<?php

declare(strict_types=1);

namespace LocAI\Tools;

use LocAI\Sandbox\SandboxManager;
use LocAI\Support\Process;

/**
 * Конвертация .md в PDF/HTML через pandoc.
 *
 * Где работает pandoc (config.php → pandoc.mode):
 *  - docker (по умолчанию) — одноразовый контейнер из образа песочницы на каждый файл:
 *    `docker run --rm`, проект смонтирован только на чтение (/project), сеть выключена,
 *    корень ФС только на чтение, без capabilities, не root, с лимитами памяти/CPU/процессов.
 *    Результат пишется в отдельную временную папку хоста (/out) и затем кладётся в проект
 *    этим классом. Сырой HTML/картинки в .md (file://, вложения weasyprint) видят только
 *    копию проекта и файлы образа, а не хост.
 *  - host — pandoc из PATH хоста (машина без Docker, офлайн-тест). Менее изолирован: используй,
 *    только если .md в проекте свои.
 *
 * Инструмент — единственная точка, где модель может создать файл в проекте напрямую
 * (кроме sandbox_export), поэтому правила строгие:
 *  - форматы только из белого списка (pdf, html): произвольный --to модели недоступен;
 *  - вход: существующий .md/.markdown внутри tools_root, с лимитом размера;
 *  - выход: строго .pdf/.html внутри tools_root, вне .git, не симлинк, с лимитом размера;
 *  - запись через временный файл + rename: сбой pandoc не портит существующий файл;
 *  - существующий файл проекта не заменяется (только ранее созданный этим инструментом
 *    или когда пользователь явно просит обновить файл — тогда overwrite=1);
 *  - pandoc запускается без shell (argv), с таймаутом; свои аргументы модель не передаёт;
 *  - стили берутся только из своего css-файла (config.php → pandoc.css).
 */
final class PandocTools
{
    private const HINT = 'Конвертация документов (pandoc_convert) работает сама, песочницу для неё поднимать не нужно: вызывай её ТОЛЬКО '
        . 'когда пользователь явно просит сохранить файл или файлы в PDF или HTML. .md сам по себе не конвертируй '
        . 'и не предлагай это. Доступны только форматы pdf и html (docx, latex, epub — нельзя). Результат — новый '
        . 'файл в проекте рядом с исходным .md (или в output); существующие файлы проекта не перезаписываются, '
        . 'кроме случаев, когда пользователь явно просит обновить файл (тогда overwrite=1). '
        . 'Оформление PDF/HTML берётся из storage/pandoc.css — меняй его по просьбе пользователя.';

    /** Разрешённые форматы: как их называет модель => что уходит в pandoc --to */
    private const FORMATS = ['pdf' => 'pdf', 'html' => 'html5'];
    /** Разрешённые расширения результата (совпадают с форматом) */
    private const OUTPUT_EXT = ['pdf' => 'pdf', 'html' => 'html'];
    private const INPUT_EXT = ['md', 'markdown'];
    /** Каталог проекта, куда инструмент никогда не пишет */
    private const FORBIDDEN_DIRS = ['.git'];

    private string $root;
    private string $bin;
    private ?string $css;
    private string $engine;
    private int $maxFiles;
    private int $maxInputBytes;
    private int $maxOutputBytes;
    private int $timeout;
    /** docker | host */
    private string $mode;
    /** @var array{bin: string, image: string, memory: string, cpus: string, pids: int} */
    private array $docker;
    /** null — ещё не проверяли; кеш, чтобы не спрашивать docker на каждом вызове */
    private ?bool $imageReady = null;
    /** @var array<string, true> результаты этого сеанса — их можно обновлять */
    private array $written = [];

    /** Пути внутри контейнера */
    private const C_PROJECT = '/project';
    private const C_OUT = '/out';
    private const C_CSS = '/style/pandoc.css';

    /** @param array<string, mixed> $opts секция pandoc из config.php */
    public function __construct(string $root, array $opts = [])
    {
        $real = realpath($root);
        if ($real === false || !is_dir($real)) {
            throw new \RuntimeException("Корень проекта не найден: {$root}");
        }
        $this->root = rtrim($real, '/');
        $this->bin = trim((string) ($opts['bin'] ?? 'pandoc'));
        $this->css = isset($opts['css']) && (string) $opts['css'] !== '' ? (string) $opts['css'] : null;
        $this->engine = trim((string) ($opts['pdf_engine'] ?? 'weasyprint'));
        $this->maxFiles = max(1, (int) ($opts['max_files'] ?? 10));
        $this->maxInputBytes = max(1024, (int) ($opts['max_input_bytes'] ?? 1_048_576));
        $this->maxOutputBytes = max(10_240, (int) ($opts['max_output_bytes'] ?? 16_777_216));
        $this->timeout = max(1, (int) ($opts['timeout'] ?? 20));
        $this->mode = ($opts['mode'] ?? 'docker') === 'host' ? 'host' : 'docker';
        $d = (array) ($opts['docker'] ?? []);
        $this->docker = [
            'bin'    => trim((string) ($d['bin'] ?? 'docker')) ?: 'docker',
            'image'  => trim((string) ($d['image'] ?? '')),
            'memory' => trim((string) ($d['memory'] ?? '512m')) ?: '512m',
            'cpus'   => (string) ($d['cpus'] ?? '1'),
            'pids'   => max(16, (int) ($d['pids'] ?? 128)),
        ];
        if ($this->mode === 'docker' && $this->docker['image'] === '') {
            throw new \RuntimeException('pandoc.mode = docker: не задан образ (pandoc.docker.image)');
        }
    }

    /**
     * Образ и лимиты из профиля песочницы по умолчанию (docker.json): pandoc работает в том же образе,
     * что и песочница модели (docker/php/Dockerfile), первой версии PHP профиля.
     * @return array{bin: string, image: string, memory: string, cpus: string, pids: int}
     */
    public static function sandboxOptions(SandboxManager $sandbox): array
    {
        $profile = $sandbox->profile(null);
        $php = (string) (($profile['php_versions'] ?? ['8.3'])[0] ?? '8.3');
        return [
            'bin'    => 'docker',
            'image'  => $sandbox->image($profile, $php),
            'memory' => (string) ($profile['memory'] ?? '512m'),
            'cpus'   => (string) ($profile['cpus'] ?? 1),
            'pids'   => (int) ($profile['pids'] ?? 128),
        ];
    }

    public function mode(): string
    {
        return $this->mode;
    }

    public function image(): string
    {
        return $this->docker['image'];
    }

    /** Можно ли конвертировать: docker + собранный образ, либо pandoc на хосте. Без этого инструмента у модели нет */
    public function available(): bool
    {
        if ($this->mode === 'host') {
            return self::binaryExists($this->bin);
        }
        return $this->imageReady();
    }

    /** Движок PDF: в образе он проверен при сборке (Dockerfile); на хосте ищется в PATH. Пустой — движок pandoc */
    public function engineReady(): bool
    {
        if ($this->mode === 'docker') {
            return true;
        }
        return $this->engine === '' || self::binaryExists($this->engine);
    }

    /**
     * Диагностика (php bin/chat.php pandoc check): где работает pandoc, версии, форматы, стили.
     * @return array{mode: string, image: string, docker: ?string, bin: string, pandoc: ?string, engine: string,
     *               engine_version: ?string, css: ?string, css_ok: bool, formats: string[], timeout: int, max_files: int}
     */
    public function check(): array
    {
        $docker = null;
        if ($this->mode === 'docker') {
            $docker = self::binaryExists($this->docker['bin']) ? self::binaryVersion($this->docker['bin']) : null;
            $this->imageReady = null;
            $ready = $docker !== null && $this->imageReady();
            $pandoc = $ready ? $this->containerVersion($this->bin) : null;
            $engineVersion = $ready && $this->engine !== '' ? $this->containerVersion($this->engine) : null;
        } else {
            $pandoc = self::binaryExists($this->bin) ? self::binaryVersion($this->bin) : null;
            $engineVersion = $this->engine !== '' && self::binaryExists($this->engine)
                ? self::binaryVersion($this->engine)
                : null;
        }
        $cssOk = $this->css !== null && is_file($this->css) && is_readable($this->css);
        $formats = $pandoc === null ? [] : array_keys(self::FORMATS);
        if ($pandoc !== null && $engineVersion === null && $this->engine !== '') {
            $formats = array_values(array_filter($formats, static fn (string $f): bool => $f !== 'pdf'));
        }
        return [
            'mode'           => $this->mode,
            'image'          => $this->docker['image'],
            'docker'         => $docker,
            'bin'            => $this->bin,
            'pandoc'         => $pandoc,
            'engine'         => $this->engine,
            'engine_version' => $engineVersion,
            'css'            => $this->css,
            'css_ok'         => $cssOk,
            'formats'        => $formats,
            'timeout'        => $this->timeout,
            'max_files'      => $this->maxFiles,
        ];
    }

    public function register(ToolRunner $runner): void
    {
        if (!$this->available()) {
            return; // нет образа с pandoc (или pandoc на хосте) — инструмент модели не нужен
        }
        $runner->addHandler('pandoc.convert', fn (array $v) => $this->convert($v), self::HINT);
        $runner->describeHandler('pandoc.convert', $this->description(), [
            'paths'   => '.md-файлы проекта через запятую, например "docs/report.md, README.md" (каждый → свой результат)',
            'format'  => 'только ' . implode(' или ', array_keys(self::FORMATS))
                . ' (другие форматы запрещены); по умолчанию pdf',
            'output'  => 'куда сохранить результат, внутри проекта, расширение строго .' . implode(' или .', array_values(self::OUTPUT_EXT))
                . '; для одного файла, иначе оставь пустым (результат ляжет рядом с исходным файлом)',
            'overwrite' => '1 — разрешено заменить существующий файл ТОЛЬКО если пользователь явно просит обновить его',
        ]);
    }

    /** Что модель видит об инструменте: честный список форматов и наличие своих стилей */
    public function description(): string
    {
        $formats = implode('/', array_keys(self::FORMATS));
        $cssNote = $this->css !== null && is_file($this->css)
            ? ' Оформление — из ' . $this->relative($this->css) . '.'
            : ' Свои стили не заданы (файл ' . ($this->css ?? 'pandoc.css') . ' не найден) — оформление по умолчанию.';
        return 'Конвертация .md в ' . $formats . ' через pandoc '
            . ($this->mode === 'docker' ? '(в изолированном контейнере, песочница не нужна). ' : '(на хосте). ')
            . 'Вызывай только по явной просьбе пользователя сохранить файл(ы) в ' . implode(' или ', array_keys(self::FORMATS)) . '. '
            . ($this->engine === ''
                ? 'Форматы: ' . $formats . '. '
                : ($this->engineReady()
                    ? "Форматы: {$formats} (PDF движок: {$this->engine}). "
                    : "Сейчас доступен только html: PDF-движок {$this->engine} на хосте не найден "
                        . '(php bin/chat.php pandoc check). '))
            . 'HTML получается самодостаточным (стили и картинки внутри файла). '
            . 'Результат — новый файл в проекте; чужие существующие файлы не перезаписываются.' . $cssNote;
    }

    /** @return string[] пути результатов, созданных в этом сеансе (для тестов и CLI) */
    public function created(): array
    {
        return array_keys($this->written);
    }

    /** @param array<string, string> $v параметры, проверенные ToolRunner */
    private function convert(array $v): string
    {
        $format = strtolower(trim((string) ($v['format'] ?? 'pdf')));
        if (!isset(self::FORMATS[$format])) {
            throw new ToolFailure(
                'Разрешённые форматы: ' . implode(', ', array_keys(self::FORMATS)) . '. '
                . 'Формат «' . ($v['format'] ?? '') . '» недоступен.'
            );
        }
        $ext = self::OUTPUT_EXT[$format];

        // сначала аргументы (модель должна получить настоящую ошибку), потом наличие pandoc и движка
        $inputs = $this->resolveInputs((string) ($v['paths'] ?? ''));
        $pairs = $this->planOutputs($inputs, $format, $ext, $v['output'] ?? null, !empty($v['overwrite']));

        if ($this->mode === 'host' && !self::binaryExists($this->bin)) {
            throw new ToolFailure(
                'pandoc не установлен на хосте — конвертация недоступна. '
                . 'Установка на хосте: sudo apt install pandoc weasyprint (или pandoc.mode = docker в config.php)'
            );
        }
        if ($this->mode === 'docker' && !$this->imageReady()) {
            throw new ToolFailure(
                "Образ {$this->docker['image']} с pandoc не собран или Docker недоступен — конвертация недоступна. "
                . 'Скажи пользователю: make sandbox-build (php bin/chat.php sandbox build), проверка: php bin/chat.php pandoc check'
            );
        }

        if ($format === 'pdf' && !$this->engineReady()) {
            throw new ToolFailure(
                "PDF-движок «{$this->engine}» не найден на хосте — pdf не получится. "
                . 'Установка: pip install weasyprint (или поменяй pandoc.pdf_engine в config.php), '
                . 'проверка: php bin/chat.php pandoc check. Можно вернуть html.'
            );
        }

        $done = [];
        foreach ($pairs as [$input, $output]) {
            $done[] = $this->convertOne($input, $output, $format, $ext);
        }

        $styles = $this->css !== null && is_file($this->css) ? $this->relative($this->css) : 'стили pandoc по умолчанию';
        $where = $this->mode === 'docker' ? 'в контейнере' : 'на хосте';
        return "Готово (pandoc {$where}, формат {$format}):\n- " . implode("\n- ", $done)
            . "\nОформление: {$styles}. Скажи пользователю путь к результату.";
    }

    /** @return string[] исходные .md внутри корня */
    private function resolveInputs(string $raw): array
    {
        $parts = preg_split('/[,\n]+/', $raw) ?: [];
        $inputs = [];
        foreach ($parts as $part) {
            $rel = $this->normalize($part, 'исходный файл');
            if ($rel === null || $rel === '.') {
                continue;
            }
            $full = $this->root . '/' . $rel;
            $real = realpath($full);
            if ($real === false) {
                throw new ToolFailure("Файл не найден: {$rel}");
            }
            $this->requireInside($real, $rel);
            if (!is_file($real)) {
                throw new ToolFailure("{$rel} — не файл (нужен .md или .markdown)");
            }
            if (!in_array(strtolower((string) pathinfo($real, PATHINFO_EXTENSION)), self::INPUT_EXT, true)) {
                throw new ToolFailure('Конвертировать можно только .md или .markdown, а не ' . basename($real));
            }
            $size = (int) filesize($real);
            if ($size > $this->maxInputBytes) {
                throw new ToolFailure("{$rel}: {$size} байт, больше лимита {$this->maxInputBytes}");
            }
            $inputs[] = substr($real, strlen($this->root) + 1);
        }

        if ($inputs === []) {
            throw new ToolFailure('Нужен хотя бы один .md-файл в параметре paths');
        }
        if (count($inputs) > $this->maxFiles) {
            throw new ToolFailure('За раз можно конвертировать не больше ' . $this->maxFiles . ' файлов');
        }
        return $inputs;
    }

    /**
     * План «исходник => результат». output разрешён только для одного файла.
     * @param array<int, array{0: string, 1: string}> пар
     */
    private function planOutputs(array $inputs, string $format, string $ext, ?string $output, bool $overwrite): array
    {
        $output = $output === null ? null : $this->normalize($output, 'файл результата');
        if ($output !== null && $output !== '') {
            if (count($inputs) > 1) {
                throw new ToolFailure('output можно указать только для одного исходного файла');
            }
            $pairs = [[$inputs[0], $this->checkOutput($output, $ext, $overwrite)]];
            return $pairs;
        }

        $pairs = [];
        foreach ($inputs as $input) {
            $target = preg_replace('/\.(md|markdown)$/i', '', $input) . '.' . $ext;
            $pairs[] = [$input, $this->checkOutput((string) $target, $ext, $overwrite)];
        }
        return $pairs;
    }

    /** Результат: только разрешённое расширение, внутри корня, не .git, не симлинк, не папка */
    private function checkOutput(string $rel, string $ext, bool $overwrite): string
    {
        if (strtolower((string) pathinfo($rel, PATHINFO_EXTENSION)) !== $ext) {
            throw new ToolFailure("Результат обязан называться «{$rel}\" — расширение .{$ext} (формат задан параметром format)");
        }
        foreach (self::FORBIDDEN_DIRS as $dir) {
            if (str_starts_with($rel, $dir . '/') || $rel === $dir) {
                throw new ToolFailure("Писать в {$dir}/ нельзя");
            }
        }

        $full = $this->root . '/' . $rel;
        if (is_link($full)) {
            throw new ToolFailure("{$rel} — символьная ссылка, заменять её нельзя");
        }
        $real = realpath($full);
        if ($real !== false) {
            $this->requireInside($real, $rel);
            if (!is_file($real)) {
                throw new ToolFailure("{$rel} — это папка");
            }
            if (isset($this->written[substr($real, strlen($this->root) + 1)])) {
                return $rel; // результат этого сеанса — обновляем свободно
            }
            if (!$overwrite) {
                throw new ToolFailure(
                    "{$rel} уже есть в проекте — не перезаписываю. Сохрани под другим именем, "
                    . 'а если пользователь явно просит обновить именно этот файл — вызови инструмент с overwrite=1'
                );
            }
        }
        return $rel;
    }

    /**
     * Один вызов pandoc: результат — во временную папку вне проекта, затем копия во временный файл
     * рядом с целью и rename (сбой не портит существующий файл, в проекте не остаётся мусора).
     */
    private function convertOne(string $input, string $output, string $format, string $ext): string
    {
        $dir = dirname($this->root . '/' . $output);
        if (!is_dir($dir) && !mkdir($dir, 0777, true) && !is_dir($dir)) {
            throw new ToolFailure('Не удалось создать папку для результата: ' . dirname($output));
        }

        $outDir = self::tempDir();
        try {
            $name = 'result.' . $ext;
            $inputDir = dirname($input) === '.' ? '' : dirname($input);
            $argv = [
                $this->bin,
                '--from=markdown',
                '--to=' . self::FORMATS[$format],
                '--output=' . $this->outPath($outDir, $name),
                // картинки и ссылки в .md считаются от папки исходника
                '--resource-path=' . $this->projectPath($inputDir),
            ];
            if ($format === 'html') {
                // самодостаточный html: стили и картинки внутри, без ссылок на пути хоста или контейнера
                $argv[] = '--standalone';
                $argv[] = '--embed-resources';
            } elseif ($this->engine !== '') {
                $argv[] = '--pdf-engine=' . $this->engine;
            }
            if ($this->css !== null && is_file($this->css) && is_readable($this->css)) {
                $argv[] = '--css=' . ($this->mode === 'docker' ? self::C_CSS : $this->css);
            }
            $argv[] = $this->projectPath($input);

            $res = $this->exec($argv, $inputDir, $outDir);
            $result = $outDir . '/' . $name;

            if ($res['timedOut'] || $res['code'] === 124) {
                throw new ToolFailure("pandoc не успел за {$this->timeout} с: {$input}");
            }
            if ($res['code'] !== 0 || !is_file($result)) {
                $err = trim($res['err']) !== '' ? $res['err'] : 'pandoc не создал файл';
                throw new ToolFailure("pandoc (код {$res['code']}): " . mb_scrub(self::tail($err), 'UTF-8')
                    . ($this->mode === 'docker'
                        ? "\nПроверка образа: php bin/chat.php pandoc check"
                        : "\nПроверь, что установлен движок PDF (config.php → pandoc.pdf_engine, по умолчанию weasyprint)"));
            }

            $size = (int) filesize($result);
            if ($size > $this->maxOutputBytes) {
                throw new ToolFailure("результат {$size} байт — больше лимита {$this->maxOutputBytes}");
            }
            $tmp = $this->root . '/' . $output . '.locai-' . bin2hex(random_bytes(4)) . '.' . $ext . '.tmp';
            if (!@copy($result, $tmp) || !rename($tmp, $this->root . '/' . $output)) {
                @unlink($tmp);
                throw new ToolFailure("Не удалось сохранить {$output}");
            }
        } finally {
            self::removeDir($outDir);
        }
        $this->written[$output] = true;

        return "{$output} — " . self::size($size) . " (из {$input})";
    }

    /** Запуск pandoc там, где он живёт: на хосте или в одноразовом контейнере */
    private function exec(array $argv, string $inputDir, string $outDir): array
    {
        if ($this->mode === 'host') {
            return Process::run($argv, $this->root . ($inputDir === '' ? '' : '/' . $inputDir), $this->timeout, 200_000);
        }

        $name = 'locai-pandoc-' . bin2hex(random_bytes(4));
        $res = Process::run(
            $this->dockerRun($name, $inputDir, $outDir, ['timeout', '-k', '5', (string) $this->timeout, ...$argv]),
            null,
            $this->timeout + 30, // запас на старт контейнера; внутри свой timeout
            200_000,
        );
        if ($res['timedOut']) {
            // клиент docker убит, а контейнер мог остаться — добиваем по имени
            Process::run([$this->docker['bin'], 'rm', '-f', $name], null, 15, 4096);
        }
        return $res;
    }

    /**
     * argv для `docker run`: только то, что нужно pandoc, и ничего больше.
     * @param string[] $command
     * @return string[]
     */
    private function dockerRun(string $name, string $inputDir, ?string $outDir, array $command): array
    {
        $uid = function_exists('posix_getuid') ? posix_getuid() : 1000;
        $gid = function_exists('posix_getgid') ? posix_getgid() : 1000;
        if ($uid === 0) {
            $uid = $gid = 1000; // не запускаем pandoc от root, даже если агент запущен от root
        }
        $argv = [
            $this->docker['bin'], 'run', '--rm', '--name', $name,
            '--network', 'none',
            '--read-only', '--tmpfs', '/tmp:rw,size=64m,mode=1777',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
            '--memory', $this->docker['memory'], '--memory-swap', $this->docker['memory'],
            '--cpus', $this->docker['cpus'], '--pids-limit', (string) $this->docker['pids'],
            '--user', "{$uid}:{$gid}", '--env', 'HOME=/tmp',
            '--mount', self::bind($this->root, self::C_PROJECT, true),
        ];
        if ($outDir !== null) {
            $argv[] = '--mount';
            $argv[] = self::bind($outDir, self::C_OUT, false);
        }
        if ($this->css !== null && is_file($this->css) && is_readable($this->css)) {
            $argv[] = '--mount';
            $argv[] = self::bind((string) realpath($this->css), self::C_CSS, true);
        }
        $argv[] = '--workdir';
        $argv[] = $this->projectPath($inputDir);
        $argv[] = $this->docker['image'];
        return [...$argv, ...$command];
    }

    /** Есть ли docker и собранный образ (кешируется на сеанс) */
    private function imageReady(): bool
    {
        if ($this->imageReady === null) {
            $this->imageReady = self::binaryExists($this->docker['bin'])
                && Process::run([$this->docker['bin'], 'image', 'inspect', $this->docker['image']], null, 30, 65536)['code'] === 0;
        }
        return $this->imageReady;
    }

    /** Версия программы внутри образа ('' — не читается, null — нет программы) */
    private function containerVersion(string $bin): ?string
    {
        try {
            $res = Process::run($this->dockerRun('locai-pandoc-check-' . bin2hex(random_bytes(3)), '', null, [$bin, '--version']), null, 60, 4096);
        } catch (\Throwable) {
            return null;
        }
        if ($res['code'] !== 0) {
            return null;
        }
        $line = trim(explode("\n", $res['out'])[0] ?? '');
        return mb_scrub($line, 'UTF-8');
    }

    /** Путь проекта так, как его видит pandoc */
    private function projectPath(string $rel): string
    {
        $base = $this->mode === 'docker' ? self::C_PROJECT : $this->root;
        return $rel === '' ? $base : $base . '/' . $rel;
    }

    private function outPath(string $outDir, string $name): string
    {
        return ($this->mode === 'docker' ? self::C_OUT : $outDir) . '/' . $name;
    }

    /** --mount вместо -v: двоеточие в пути не ломает разбор; запятую в пути docker не поддерживает */
    private static function bind(string $src, string $dst, bool $readonly): string
    {
        if (str_contains($src, ',') || str_contains($src, '"')) {
            throw new ToolFailure("Путь с запятой или кавычкой нельзя смонтировать в контейнер: {$src}");
        }
        return "type=bind,source={$src},target={$dst}" . ($readonly ? ',readonly' : '');
    }

    private static function tempDir(): string
    {
        $dir = sys_get_temp_dir() . '/locai-pandoc-' . bin2hex(random_bytes(6));
        if (!mkdir($dir, 0700)) {
            throw new ToolFailure('Не удалось создать временную папку для результата');
        }
        @chmod($dir, 0777); // в контейнер пишет другой uid, если агент запущен от root
        return $dir;
    }

    private static function removeDir(string $dir): void
    {
        foreach (glob($dir . '/{,.}[!.]*', GLOB_BRACE) ?: [] as $f) {
            is_dir($f) ? self::removeDir($f) : @unlink($f);
        }
        @rmdir($dir);
    }

    private static function tail(string $text, int $max = 2000): string
    {
        $text = trim($text);
        return strlen($text) > $max ? '…' . substr($text, -$max) : $text;
    }

    /** Путь относительно корня проекта */
    private function relative(string $path): string
    {
        $real = realpath($path);
        if ($real === false) {
            return $path;
        }
        if (str_starts_with($real, $this->root . '/')) {
            return substr($real, strlen($this->root) + 1);
        }
        return $real;
    }

    private function requireInside(string $real, string $rel): void
    {
        if ($real !== $this->root && !str_starts_with($real, $this->root . '/')) {
            throw new ToolFailure("Путь вне проекта: {$rel}");
        }
    }

    /** ../.. в путях модели запрещены; возвращает null для пустого пути */
    private function normalize(string $path, string $what): ?string
    {
        $path = trim($path);
        if ($path === '') {
            return null;
        }
        if (str_starts_with($path, '/') || str_contains($path, "\0") || str_contains($path, '\\')) {
            throw new ToolFailure("Недопустимый {$what}: {$path} — абсолютные пути и backslash запрещены, путь внутри проекта");
        }
        $parts = [];
        foreach (explode('/', $path) as $part) {
            if ($part === '' || $part === '.') {
                continue;
            }
            if ($part === '..') {
                throw new ToolFailure("Недопустимый {$what} (выход за пределы через ..): {$path}");
            }
            $parts[] = $part;
        }
        return $parts === [] ? null : implode('/', $parts);
    }

    private static function size(int $bytes): string
    {
        return $bytes >= 1024 ? sprintf('%.1f КБ', $bytes / 1024) : "{$bytes} Б";
    }

    /** Первая строка вывода `BIN --version` ('' — версия не читается) */
    public static function binaryVersion(string $bin): string
    {
        try {
            $res = Process::run([$bin, '--version'], null, 10, 4096);
        } catch (\Throwable) {
            return '';
        }
        $line = trim(explode("\n", $res['out'])[0] ?? '');
        return $line === '' ? '' : mb_scrub($line, 'UTF-8');
    }

    public static function binaryExists(string $bin): bool
    {
        if ($bin === '' || str_contains($bin, "\0")) {
            return false;
        }
        if (str_contains($bin, '/')) {
            return is_file($bin) && is_executable($bin);
        }
        foreach (explode(PATH_SEPARATOR, (string) getenv('PATH')) as $dir) {
            if ($dir !== '' && is_file($dir . '/' . $bin) && is_executable($dir . '/' . $bin)) {
                return true;
            }
        }
        return false;
    }
}

