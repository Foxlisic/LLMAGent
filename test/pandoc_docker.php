<?php
/**
 * Офлайн-тест pandoc_convert в режиме docker (без настоящего Docker): php test/pandoc_docker.php
 *
 * Вместо docker — подставной исполняемый файл: пишет свой argv в лог (JSON по строке), «выполняет»
 * `docker run`, подменяя пути контейнера (/project, /out, /style/pandoc.css) на смонтированные папки
 * хоста, и создаёт результат. Так проверяется изоляция (какие флаги уходят в docker run), пути
 * внутри контейнера и то, что результат попадает в проект только через временный файл + rename.
 */

declare(strict_types=1);

$config = require dirname(__DIR__) . '/bootstrap.php';

use LocAI\Sandbox\SandboxManager;
use LocAI\Tools\PandocTools;
use LocAI\Tools\ToolRegistry;
use LocAI\Tools\ToolRunner;

$fail = 0;
$check = static function (bool $ok, string $what) use (&$fail): void {
    if (!$ok) {
        $fail++;
        echo "FAIL: {$what}\n";
        return;
    }
    echo "ok:   {$what}\n";
};

$tmp = sys_get_temp_dir() . '/locai-pandoc-docker-test-' . bin2hex(random_bytes(4));
mkdir($tmp . '/docs', 0755, true);
mkdir($tmp . '/bin', 0755, true);
mkdir($tmp . '/storage', 0755, true);
file_put_contents($tmp . '/docs/guide.md', "# Гайд\n\nтекст\n");
file_put_contents($tmp . '/docs/report.pdf', 'старый pdf');
$css = $tmp . '/storage/pandoc.css';
file_put_contents($css, "body {} /* CSS-MARKER */\n");

$log = $tmp . '/docker.log';
putenv('DOCKER_LOG=' . $log);
putenv('FAKE_IMAGE=1');
putenv('FAKE_FAIL=0');

$fakeDocker = <<<'FAKE'
#!/usr/bin/env php
<?php
$args = array_slice($argv, 1);
file_put_contents((string) getenv('DOCKER_LOG'), json_encode($args, JSON_UNESCAPED_UNICODE) . "\n", FILE_APPEND);
if ($args === ['--version']) { echo "Docker version 99.0\n"; exit(0); }
if (($args[0] ?? '') === 'image') { exit(getenv('FAKE_IMAGE') === '1' ? 0 : 1); }
if (($args[0] ?? '') === 'rm') { exit(0); }
if (($args[0] ?? '') !== 'run') { exit(9); }
$map = [];
foreach ($args as $i => $a) {
    if ($a === '--mount') {
        $o = [];
        foreach (explode(',', $args[$i + 1]) as $kv) { [$k, $v] = array_pad(explode('=', $kv, 2), 2, ''); $o[$k] = $v; }
        $map[$o['target']] = $o['source'];
    }
}
$w = array_search('--workdir', $args, true);
$cmd = array_slice($args, $w + 3);
if (($cmd[0] ?? '') === 'timeout') { $cmd = array_slice($cmd, 4); }
$host = static function (string $p) use ($map): string {
    foreach ($map as $t => $s) { if ($p === $t || str_starts_with($p, $t . '/')) { return $s . substr($p, strlen($t)); } }
    return $p;
};
if (($cmd[1] ?? '') === '--version') { echo $cmd[0] . " 9.99\n"; exit(0); }
if (getenv('FAKE_FAIL') === '1') { fwrite(STDERR, "pandoc: ошибка разбора\n"); exit(2); }
if (getenv('FAKE_FAIL') === '124') { exit(124); }
$out = $input = $css = $to = null;
foreach (array_slice($cmd, 1) as $a) {
    if (str_starts_with($a, '--output=')) { $out = $host(substr($a, 9)); }
    elseif (str_starts_with($a, '--css=')) { $css = $host(substr($a, 6)); }
    elseif (str_starts_with($a, '--to=')) { $to = substr($a, 5); }
    elseif (!str_starts_with($a, '--')) { $input = $host($a); }
}
file_put_contents($out, "to={$to}\ncss=" . (is_file((string) $css) ? file_get_contents($css) : '-')
    . "\ninput=" . (is_file((string) $input) ? file_get_contents($input) : '-'));
FAKE;
$docker = $tmp . '/bin/docker';
file_put_contents($docker, $fakeDocker);
chmod($docker, 0755);

$opts = static fn (array $extra = []): array => [
    'mode'       => 'docker',
    'css'        => $css,
    'pdf_engine' => 'weasyprint',
    'timeout'    => 20,
    'docker'     => ['bin' => $docker, 'image' => 'locai/php-sandbox:8.3', 'memory' => '512m', 'cpus' => 1, 'pids' => 128],
] + $extra;
$runs = static function () use ($log): array {
    $runs = [];
    foreach (file(is_file($log) ? $log : '/dev/null', FILE_IGNORE_NEW_LINES) ?: [] as $line) {
        $a = json_decode($line, true);
        if (($a[0] ?? '') === 'run') {
            $runs[] = $a;
        }
    }
    return $runs;
};
$tempDirs = static fn (): array => glob(sys_get_temp_dir() . '/locai-pandoc-[0-9a-f]*') ?: [];
$tempBefore = $tempDirs();

// --- образ и лимиты берутся из профиля песочницы ---
$so = PandocTools::sandboxOptions(new SandboxManager($config['docker_file'], dirname(__DIR__), $config['sandbox_dir']));
$check(str_starts_with($so['image'], 'locai/php-sandbox:'), "образ из docker.json: {$so['image']}");
$check($so['memory'] !== '' && $so['pids'] > 0, 'лимиты памяти и процессов из профиля');
$threw = false;
try {
    new PandocTools($tmp, ['mode' => 'docker']);
} catch (RuntimeException) {
    $threw = true;
}
$check($threw, 'режим docker без образа — ошибка конфигурации, а не тихий запуск чего попало');

$registry = new ToolRegistry($config['tools_file'], $config['allowed_commands']);

// --- образ не собран: инструмента нет ---
putenv('FAKE_IMAGE=0');
$runner0 = new ToolRunner($registry, $tmp, 5);
$none = new PandocTools($tmp, $opts());
$check(!$none->available(), 'без собранного образа available() = false');
$none->register($runner0);
$check(!in_array('pandoc_convert', $runner0->names(), true), 'без образа инструмент модели не предлагается');
$report = $none->check();
$check($report['mode'] === 'docker' && $report['pandoc'] === null && $report['formats'] === [], 'check(): без образа pandoc нет, форматов нет');
putenv('FAKE_IMAGE=1');

// --- рабочий инструмент ---
$runner = new ToolRunner($registry, $tmp, 5);
$pandoc = new PandocTools($tmp, $opts());
$pandoc->register($runner);
$check(in_array('pandoc_convert', $runner->names(), true), 'с образом инструмент предлагается модели');
$desc = $pandoc->description();
$check(str_contains($desc, 'контейнере') && !str_contains($desc, 'на хосте'), 'описание говорит про контейнер, а не про хост');
$check(!str_contains($runner->hints(), 'на хосте'), 'подсказка в системном промпте не обещает хост');

$call = static fn (array $a): string => $runner->run('pandoc_convert', json_encode($a, JSON_UNESCAPED_UNICODE), 4000);

$out = $call(['paths' => 'docs/guide.md', 'format' => 'html']);
$check(!str_contains($out, 'Ошибка') && str_contains($out, 'в контейнере'), 'html конвертируется в контейнере');
$html = (string) @file_get_contents($tmp . '/docs/guide.html');
$check(str_contains($html, 'to=html5') && str_contains($html, 'Гайд'), 'результат в проекте, содержимое из исходника');
$check(str_contains($html, 'CSS-MARKER'), 'стили доходят через отдельное монтирование');

$run = $runs()[0] ?? [];
$flat = implode(' ', $run);
$has = static fn (string $a, string $b) => (bool) preg_match('/(^| )' . preg_quote($a, '/') . ' ' . preg_quote($b, '/') . '( |$)/', $flat);
$check($has('--network', 'none'), 'сеть выключена (--network none)');
$check(in_array('--read-only', $run, true), 'корень ФС контейнера только на чтение');
$check($has('--cap-drop', 'ALL') && $has('--security-opt', 'no-new-privileges'), 'без capabilities и повышения прав');
$check(in_array('--rm', $run, true), 'контейнер одноразовый (--rm)');
$check($has('--memory', '512m') && $has('--memory-swap', '512m') && $has('--pids-limit', '128'), 'лимиты памяти и процессов');
$user = $run[array_search('--user', $run, true) + 1] ?? '';
$check($user !== '' && !str_starts_with($user, '0:'), "не root ({$user})");
$check(in_array("type=bind,source={$tmp},target=/project,readonly", $run, true), 'проект смонтирован только на чтение');
$outMount = array_values(array_filter($run, static fn ($a) => str_contains($a, 'target=/out')))[0] ?? '';
$check($outMount !== '' && !str_contains($outMount, 'readonly') && !str_contains($outMount, $tmp),
    'для результата — отдельная временная папка вне проекта');
$check(in_array('type=bind,source=' . realpath($css) . ',target=/style/pandoc.css,readonly', $run, true), 'css — отдельный файл только на чтение');
$check(!preg_match('/privileged|docker\.sock|--volume|(^| )-v /', $flat), 'нет privileged, docker.sock и -v');
$check($has('--workdir', '/project/docs') && in_array('locai/php-sandbox:8.3', $run, true), 'рабочая папка — папка исходника, образ песочницы');
$check(in_array('/project/docs/guide.md', $run, true) && in_array('--output=/out/result.html', $run, true)
    && in_array('--css=/style/pandoc.css', $run, true) && in_array('--resource-path=/project/docs', $run, true),
    'pandoc получает только пути контейнера');
$check(in_array('--embed-resources', $run, true) && in_array('--standalone', $run, true), 'html самодостаточный');
$check(in_array('timeout', $run, true), 'внутри контейнера свой timeout');
$check(glob($tmp . '/docs/*.tmp') === [] && $tempDirs() === $tempBefore, 'временные файлы и папки убраны');

$out = $call(['paths' => 'docs/guide.md', 'format' => 'pdf']);
$check(is_file($tmp . '/docs/guide.pdf') && in_array('--pdf-engine=weasyprint', $runs()[1] ?? [], true), 'pdf с движком weasyprint');

// --- чужой файл не перезаписывается, сбой его не портит ---
$out = $call(['paths' => 'docs/guide.md', 'format' => 'pdf', 'output' => 'docs/report.pdf']);
$check(str_contains($out, 'уже есть'), 'чужой файл без overwrite не трогается');
putenv('FAKE_FAIL=1');
$out = $call(['paths' => 'docs/guide.md', 'format' => 'pdf', 'output' => 'docs/report.pdf', 'overwrite' => '1']);
$check(str_contains($out, 'pandoc (код 2)') && str_contains($out, 'ошибка разбора'), 'сбой pandoc в контейнере → текст ошибки модели');
$check(file_get_contents($tmp . '/docs/report.pdf') === 'старый pdf', 'сбой не испортил существующий файл');
putenv('FAKE_FAIL=124');
$out = $call(['paths' => 'docs/guide.md', 'format' => 'html']);
$check(str_contains($out, 'не успел'), 'таймаут внутри контейнера (код 124) — понятный текст');
putenv('FAKE_FAIL=0');
$check(glob($tmp . '/docs/*.tmp') === [] && $tempDirs() === $tempBefore, 'после сбоев временных файлов нет');

// --- check(): версии изнутри образа ---
$report = $pandoc->check();
$check($report['docker'] === 'Docker version 99.0' && $report['pandoc'] === 'pandoc 9.99'
    && $report['engine_version'] === 'weasyprint 9.99' && $report['formats'] === ['pdf', 'html'],
    'check(): docker, pandoc и движок из образа, форматы pdf и html');

// --- корень с запятой docker не смонтирует: честная ошибка ---
$commaRoot = $tmp . '/a,b';
mkdir($commaRoot);
file_put_contents($commaRoot . '/x.md', '# x');
$commaRunner = new ToolRunner($registry, $commaRoot, 5);
(new PandocTools($commaRoot, $opts()))->register($commaRunner);
$out = $commaRunner->run('pandoc_convert', '{"paths":"x.md","format":"html"}', 4000);
$check(str_contains($out, 'запятой') && !is_file($commaRoot . '/x.html'), 'путь с запятой не монтируется (ошибка вместо подмены)');

foreach (array_reverse(glob($tmp . '/{,*/}{,.}*', GLOB_BRACE) ?: []) as $f) {
    if (is_file($f)) {
        @unlink($f);
    }
}
foreach ([$commaRoot, $tmp . '/docs', $tmp . '/bin', $tmp . '/storage', $tmp] as $dir) {
    @rmdir($dir);
}

echo $fail === 0 ? "\nALL OK\n" : "\nFAILURES: {$fail}\n";
exit($fail === 0 ? 0 : 1);
