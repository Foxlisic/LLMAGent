<?php

declare(strict_types=1);

namespace LocAI\Tools;

use LocAI\Support\Process;

/**
 * Конвертация .md в PDF/HTML через pandoc на хосте (в песочнице pandoc нет и быть не должно).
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
    private const HINT = 'Конвертация документов (pandoc_convert) работает на хосте, не в песочнице: вызывай её ТОЛЬКО '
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
    /** @var array<string, true> результаты этого сеанса — их можно обновлять */
    private array $written = [];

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
    }

    /** Есть ли pandoc на хосте: без него инструмент не предлагается модели */
    public function available(): bool
    {
        return self::binaryExists($this->bin);
    }

    /** Движок PDF нужен только для pdf; пустой — движок по умолчанию у самого pandoc */
    public function engineReady(): bool
    {
        return $this->engine === '' || self::binaryExists($this->engine);
    }

    /**
     * Диагностика хостового окружения (php bin/chat.php pandoc check): что установлено,
     * какие форматы получаются сейчас и где стили.
     * @return array{bin: string, pandoc: ?string, engine: string, engine_version: ?string,
     *               css: ?string, css_ok: bool, formats: string[], timeout: int, max_files: int}
     */
    public function check(): array
    {
        $pandoc = self::binaryExists($this->bin) ? self::binaryVersion($this->bin) : null;
        $engineVersion = $this->engine !== '' && self::binaryExists($this->engine)
            ? self::binaryVersion($this->engine)
            : null;
        $cssOk = $this->css !== null && is_file($this->css) && is_readable($this->css);
        $formats = $pandoc === null ? [] : array_keys(self::FORMATS);
        if ($pandoc !== null && $engineVersion === null && $this->engine !== '') {
            $formats = array_values(array_filter($formats, static fn (string $f): bool => $f !== 'pdf'));
        }
        return [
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
            return; // на хосте нет pandoc — инструмент модели не нужен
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
        return 'Конвертация .md в ' . $formats . ' через pandoc на хосте (в песочнице pandoc нет). '
            . 'Вызывай только по явной просьбе пользователя сохранить файл(ы) в ' . implode(' или ', array_keys(self::FORMATS)) . '. '
            . ($this->engine === ''
                ? 'Форматы: ' . $formats . '. '
                : (self::binaryExists($this->engine)
                    ? "Форматы: {$formats} (PDF движок: {$this->engine}). "
                    : "Сейчас доступен только html: PDF-движок {$this->engine} на хосте не найден "
                        . '(php bin/chat.php pandoc check). '))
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

        if (!self::binaryExists($this->bin)) {
            throw new ToolFailure(
                'pandoc не установлен на хосте — конвертация недоступна (в песочнице его нет и поставить нельзя). '
                . 'Установка на хосте: sudo apt install pandoc weasyprint'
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
        return "Готово (pandoc на хосте, формат {$format}):\n- " . implode("\n- ", $done)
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

    /** Один вызов pandoc: во временный файл, затем rename */
    private function convertOne(string $input, string $output, string $format, string $ext): string
    {
        $dir = dirname($this->root . '/' . $output);
        if (!is_dir($dir) && !mkdir($dir, 0777, true) && !is_dir($dir)) {
            throw new ToolFailure("Не удалось создать папку для результата: " . dirname($output));
        }

        $tmp = $output . '.locai-' . bin2hex(random_bytes(4)) . '.' . $ext . '.tmp';
        $argv = [
            $this->bin,
            '--from=markdown',
            '--to=' . self::FORMATS[$format],
            '--output=' . $this->root . '/' . $tmp,
        ];
        if ($format === 'html') {
            $argv[] = '--standalone';
            $cssArg = $this->cssArg($this->relative(dirname($output)));
        } else {
            if ($this->engine !== '') {
                $argv[] = '--pdf-engine=' . $this->engine;
            }
            $cssArg = $this->cssArg();
        }
        if ($cssArg !== null) {
            $argv[] = '--css=' . $cssArg;
        }
        $argv[] = $this->root . '/' . $input;

        $res = Process::run($argv, $dir, $this->timeout, 200_000);
        $tmpFull = $this->root . '/' . $tmp;

        if ($res['timedOut']) {
            @unlink($tmpFull);
            throw new ToolFailure("pandoc не успел за {$this->timeout} с: {$input}");
        }
        if ($res['code'] !== 0 || !is_file($tmpFull)) {
            @unlink($tmpFull);
            $err = trim($res['err']) !== '' ? $res['err'] : 'pandoc не создал файл';
            throw new ToolFailure("pandoc (код {$res['code']}): " . mb_scrub($err, 'UTF-8')
                . "\nПроверь, что установлен движок PDF (config.php → pandoc.pdf_engine, по умолчанию weasyprint)");
        }

        $size = (int) filesize($tmpFull);
        if ($size > $this->maxOutputBytes) {
            @unlink($tmpFull);
            throw new ToolFailure("результат {$size} байт — больше лимита {$this->maxOutputBytes}");
        }
        if (!rename($tmpFull, $this->root . '/' . $output)) {
            @unlink($tmpFull);
            throw new ToolFailure("Не удалось сохранить {$output}");
        }
        $this->written[$output] = true;

        return "{$output} — " . self::size($size) . " (из {$input})";
    }

    /**
     * Путь к своим стилям для pandoc: для PDF — абсолютный (pandoc вызывает движок из временной папки),
     * для HTML — относительный к папке результата, чтобы ссылка в <link href> работала локально.
     */
    private function cssArg(?string $baseDir = null): ?string
    {
        if ($this->css === null || !is_file($this->css) || !is_readable($this->css)) {
            return null;
        }
        if ($baseDir === null) {
            return $this->css;
        }
        $css = realpath($this->css);
        $base = realpath($this->root . '/' . $baseDir);
        if ($css === false || $base === false) {
            return $this->css;
        }
        return self::relPath($base, $css);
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

    /** От $from до $to (оба — абсолютные пути внутри проекта) */
    private static function relPath(string $from, string $to): string
    {
        $a = explode('/', trim($from, '/'));
        $b = explode('/', trim($to, '/'));
        while ($a !== [] && $b !== [] && $a[0] === $b[0]) {
            array_shift($a);
            array_shift($b);
        }
        return str_repeat('../', count($a)) . implode('/', $b);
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

