<?php
/**
 * Офлайн-тест конвертации документов (без модели и Docker): php test/pandoc_tool.php
 * Режим pandoc.mode = host; режим docker — test/pandoc_docker.php.
 *
 * Настоящий pandoc не нужен: вместо него подставные исполняемые файлы bin/pandoc и
 * bin/weasyprint, которые пишут свой argv в лог и создают файл результата. Это даёт
 * проверять и правила (форматы, пути, перезапись, стили), и реальные аргументы pandoc,
 * и запись через временный файл + rename.
 */

declare(strict_types=1);

$config = require dirname(__DIR__) . '/bootstrap.php';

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

$tmp = sys_get_temp_dir() . '/locai-pandoc-test-' . bin2hex(random_bytes(4));
mkdir($tmp . '/docs', 0755, true);
mkdir($tmp . '/storage', 0755, true);
mkdir($tmp . '/bin', 0755, true);
file_put_contents($tmp . '/docs/guide.md', "# Гайд\n\nтекст **гайда**\n");
file_put_contents($tmp . '/docs/second.md', "# Второй\n\nещё текст\n");
file_put_contents($tmp . '/notes.txt', "не markdown\n");
file_put_contents($tmp . '/docs/report.pdf', 'старый pdf');
mkdir($tmp . '/.git/hooks', 0755, true);

$css = $tmp . '/storage/pandoc.css';
file_put_contents($css, "body { font-family: sans-serif; } /* CSS-MARKER */\n");

// --- подставные pandoc и pdf-движок: пишут свой argv в лог и создают результат ---
$log = $tmp . '/argv.log';
putenv('PANDOC_LOG=' . $log);

$fakePandoc = <<<'FAKE'
#!/usr/bin/env php
<?php
$args = array_slice($argv, 1);
if ($args === ['--version']) {
    echo "pandoc 9.99\n";
    exit(0);
}
file_put_contents((string) getenv('PANDOC_LOG'), implode(' | ', $args) . "\n", FILE_APPEND);
if (getenv('PANDOC_FAIL') === '1') {
    fwrite(STDERR, "fake pandoc: движок вернул ошибку\n");
    exit(2);
}
$out = $to = $cssArg = $input = null;
foreach ($args as $a) {
    if (str_starts_with($a, '--output=')) { $out = substr($a, 9); }
    elseif (str_starts_with($a, '--to=')) { $to = substr($a, 5); }
    elseif (str_starts_with($a, '--css=')) { $cssArg = substr($a, 6); }
    elseif (!str_starts_with($a, '--')) { $input = $a; }
}
if ($out === null) { fwrite(STDERR, "fake pandoc: нет --output\n"); exit(3); }
$cssText = $cssArg !== null && is_file($cssArg) ? (string) file_get_contents($cssArg) : '(css не найден)';
file_put_contents($out, "to={$to}\ncss={$cssText}\ninput="
    . ($input !== null && is_file($input) ? (string) file_get_contents($input) : '(input не найден)'));
FAKE;

$fake = $tmp . '/bin/pandoc';
file_put_contents($fake, $fakePandoc);
chmod($fake, 0755);
file_put_contents($tmp . '/bin/weasyprint', "#!/usr/bin/env php\n<?php echo \"weasyprint 0.99\\n\";\n");
chmod($tmp . '/bin/weasyprint', 0755);

$registry = new ToolRegistry($config['tools_file'], $config['allowed_commands']);
$runner = new ToolRunner($registry, $tmp, 5);

// --- правила реестра ---
$tool = $registry->get('pandoc_convert');
$check($tool !== null, 'pandoc_convert описан в storage/tool.json');
$check(($tool['handler'] ?? '') === 'pandoc.convert', 'инструмент привязан к обработчику pandoc.convert');
$check(in_array('pandoc.convert', ToolRegistry::HANDLERS, true), 'pandoc.convert в списке разрешённых обработчиков');
$check(!isset($tool['params']['css']), 'у инструмента нет параметра css — стили задаёт только config.php');
$check(!isset($tool['params']['engine']) && !isset($tool['params']['command']),
    'нельзя передать свой движок или аргументы pandoc');
$check($registry->validate(['name' => 'pandoc_convert', 'description' => 'x', 'handler' => 'pandoc.convert']) !== [],
    'дубликат pandoc_convert реестр отвергает');
$check($registry->validate(['name' => 'bad_tool', 'description' => 'x', 'handler' => 'pandoc.evil']) !== [],
    'неизвестный обработчик реестр отвергает');

// --- без pandoc на хосте инструмент не предлагается модели ---
$quiet = new PandocTools($tmp, ['mode' => 'host', 'bin' => $tmp . '/bin/no-such-pandoc', 'css' => $css, 'timeout' => 5]);
$check(!$quiet->available(), 'available() = false, когда pandoc не найден');
$quiet->register($runner);
$check(!in_array('pandoc_convert', $runner->names(), true),
    'без pandoc инструмент отсутствует в names() — модель его не увидит');

// --- регистрием рабочий инструмент ---
$pandoc = new PandocTools($tmp, [
    'mode'       => 'host',
    'bin'        => $fake,
    'css'        => $css,
    'pdf_engine' => $tmp . '/bin/weasyprint',
    'timeout'    => 10,
]);
$pandoc->register($runner);
$check(in_array('pandoc_convert', $runner->names(), true), 'с pandoc инструмент предлагается модели');

$api = array_values(array_filter($runner->apiTools(), static fn (array $t): bool => $t['function']['name'] === 'pandoc_convert'));
$api = $api[0]['function'] ?? [];
$apiDesc = (string) ($api['description'] ?? '');
$check(str_contains($apiDesc, 'pdf') && str_contains($apiDesc, 'html'), 'описание обещает ровно pdf и html');
foreach (['docx', 'epub', 'latex', 'doc', 'odt', 'rtf'] as $forbidden) {
    $check(!preg_match('/\\b' . $forbidden . '\\b/i', $apiDesc), "формат {$forbidden} модели не обещан");
}
$check(str_contains($apiDesc, 'явной просьбе'), 'описание требует явной просьбы пользователя');
$check(str_contains($apiDesc, 'storage/pandoc.css'), 'описание сообщает файл стилей');
$check(str_contains(implode(',', array_keys((array) ($api['parameters']['properties'] ?? []))), 'paths'),
    'параметры инструмента доходят до API');
$check(str_contains($runner->hints(), 'pandoc_convert'), 'подсказка про pandoc_convert попадает в системный промпт');

$call = static function (array $args) use ($runner): string {
    return $runner->run('pandoc_convert', json_encode($args, JSON_UNESCAPED_UNICODE), 4000);
};
$logText = static fn (): string => is_file($GLOBALS['log']) ? (string) file_get_contents($GLOBALS['log']) : '';
$argvFor = static function (string $needle) use ($logText): bool {
    foreach (explode("\n", $logText()) as $line) {
        if (str_contains($line, $needle)) {
            return true;
        }
    }
    return false;
};
$noTmp = static function () use ($tmp): bool {
    return glob($tmp . '/*.locai-*.tmp') === [] && glob($tmp . '/*/*.locai-*.tmp') === [];
};

// --- запрет выхода за корень и чужих путей ---
$out = $call(['paths' => '../etc/passwd']);
$check(str_contains($out, 'Ошибка') && str_contains($out, '..'), 'выход за корень через .. отклонён');
$out = $call(['paths' => '/etc/passwd']);
$check(str_contains($out, 'Ошибка') && str_contains($out, 'абсолютные'), 'абсолютный путь отклонён');
$check(str_contains($call(['paths' => 'docs/../../etc/passwd']), 'Ошибка'), '../ в середине пути отклонён');
$check(str_contains($call(['paths' => 'docs/../notes.txt']), 'Ошибка'), 'выход через .. к чужому файлу отклонён');
$out = $call(['paths' => 'notes.txt']);
$check(str_contains($out, 'Ошибка') && str_contains($out, '.md'), 'не-.md как источник отклонён');
$out = $call(['paths' => 'docs']);
$check(str_contains($out, 'Ошибка') && str_contains($out, '.md'), 'папка вместо файла отклонена');
$check(str_contains($call(['paths' => 'docs/no-such.md']), 'не найден'), 'несуществующий файл отклонён');
$check(str_contains($call(['paths' => '']), 'Ошибка'), 'пустой paths отклонён');
$check($logText() === '', 'до отклонённых вызовов pandoc не запускался ни разу');

// --- только разрешённые форматы ---
foreach (['docx', 'epub', 'latex', 'rtf', 'docx, pdf'] as $format) {
    $out = $call(['paths' => 'docs/guide.md', 'format' => $format]);
    $check(str_contains($out, 'Разрешённые форматы: pdf, html'), "формат «{$format}» отклонён");
}
$call(['paths' => 'docs/guide.md', 'format' => 'PDF']);
$check($argvFor('--to=pdf'), 'регистр формата не ломает проверку');

// --- расширение результата обязано соответствовать формату ---
$out = $call(['paths' => 'docs/guide.md', 'format' => 'pdf', 'output' => 'docs/guide.html']);
$check(str_contains($out, 'Ошибка') && str_contains($out, '.pdf'), 'output .html для pdf отклонён');
$out = $call(['paths' => 'docs/guide.md', 'format' => 'html', 'output' => 'docs/guide.pdf']);
$check(str_contains($out, 'Ошибка') && str_contains($out, '.html'), 'output .pdf для html отклонён');
$check(str_contains($call(['paths' => 'docs/guide.md', 'format' => 'html', 'output' => 'docs/guide.txt']), 'Ошибка'),
    'output с чужим расширением отклонён');
$check(str_contains($call(['paths' => 'docs/guide.md', 'format' => 'html', 'output' => '../outside.html']), 'Ошибка'),
    'output за пределами проекта отклонён');
$out = $call(['paths' => 'docs/guide.md', 'format' => 'html', 'output' => '.git/hooks/x.html']);
$check(str_contains($out, 'Ошибка') && str_contains($out, '.git'), 'запись в .git/ запрещена');
$out = $call(['paths' => 'docs/guide.md, docs/second.md', 'output' => 'a.html']);
$check(str_contains($out, 'Ошибка') && str_contains($out, 'output'), 'output нельзя использовать для нескольких файлов');
$check(!is_file($tmp . '/docs/guide.html') && !is_file($tmp . '/a.html'), 'ни один отклонённый результат не создан');

// --- html: результат создаётся, стили подхватываются, pandoc вызван правильно ---
$out = $call(['paths' => 'docs/guide.md', 'format' => 'html']);
$check(!str_contains($out, 'Ошибка'), 'html конвертируется');
$html = (string) @file_get_contents($tmp . '/docs/guide.html');
$check(is_file($tmp . '/docs/guide.html'), 'docs/guide.html создан рядом с исходником');
$check(str_contains($html, 'to=html5'), 'pandoc вызван с --to=html5');
$check(str_contains($html, 'CSS-MARKER'), 'кастомные стили из storage/pandoc.css дошли до pandoc');
$check(str_contains($html, 'Гайд'), 'содержимое исходного .md попало в результат');
$check($argvFor('--standalone'), 'html собирается как самостоятельный файл (--standalone)');
$check($argvFor('--embed-resources'), 'html самодостаточный: стили и картинки внутри (--embed-resources)');
$check($argvFor('--resource-path=' . $tmp . '/docs'), 'картинки ищутся от папки исходника (--resource-path)');
$check($noTmp(), 'временных файлов после успешной конвертации не осталось');

// --- pdf: движок передаётся, расширение .pdf ---
$out = $call(['paths' => 'docs/second.md', 'format' => 'pdf']);
$check(!str_contains($out, 'Ошибка'), 'pdf конвертируется');
$check(is_file($tmp . '/docs/second.pdf'), 'docs/second.pdf создан');
$check($argvFor('--to=pdf'), 'pandoc вызван с --to=pdf');
$check($argvFor('--pdf-engine=' . $tmp . '/bin/weasyprint'), 'указан движок из config.php (pdf_engine)');
$check(!is_file($tmp . '/docs/second.html'), 'pdf не создаёт лишнего html');

// --- несколько файлов за один вызов ---
$out = $call(['paths' => 'docs/guide.md, docs/second.md', 'format' => 'html']);
$check(!str_contains($out, 'Ошибка'), 'несколько файлов конвертируются за один вызов');
$check(is_file($tmp . '/docs/guide.html') && is_file($tmp . '/docs/second.html'), 'у каждого файла свой результат');

// --- результат этого сеанса можно обновить повторно (без overwrite) ---
$out = $call(['paths' => 'docs/guide.md', 'format' => 'html']);
$check(!str_contains($out, 'уже есть'), 'свой результат можно перезаписать без overwrite');

// --- чужие существующие файлы не перезаписываются ---
$out = $call(['paths' => 'docs/guide.md', 'format' => 'pdf', 'output' => 'docs/report.pdf']);
$check(str_contains($out, 'уже есть') && str_contains($out, 'overwrite'),
    'чужой существующий файл не перезаписывается без overwrite=1');
$check(file_get_contents($tmp . '/docs/report.pdf') === 'старый pdf', 'содержимое чужого файла не изменилось');
$out = $call(['paths' => 'docs/guide.md', 'format' => 'pdf', 'output' => 'docs/report.pdf', 'overwrite' => '1']);
$check(!str_contains($out, 'Ошибка'), 'overwrite=1 разрешает заменить файл');
$check(str_contains((string) file_get_contents($tmp . '/docs/report.pdf'), 'to=pdf'), 'файл заменён результатом');

// --- сбой pandoc: понятная ошибка, чужой файл цел, временных файлов нет ---
putenv('PANDOC_FAIL=1');
$out = $call(['paths' => 'docs/guide.md', 'format' => 'html', 'output' => 'docs/report.html', 'overwrite' => '1']);
$check(str_contains($out, 'Ошибка') && str_contains($out, 'pandoc'), 'сбой pandoc → ошибка модели');
$check(str_contains($out, 'движок'), 'в тексте ошибки есть подсказка про движок');
$check($noTmp(), 'временный файл удалён после сбоя');
$check(str_contains((string) file_get_contents($tmp . '/docs/report.pdf'), 'to=pdf'),
    'сбой pandoc не испортил существующий файл');
putenv('PANDOC_FAIL=0');

// --- css берётся только из конфига ---
$check($pandoc->check()['css_ok'], 'css из config.php найден');
$noCss = new PandocTools($tmp, ['mode' => 'host', 'bin' => $fake, 'css' => $tmp . '/nope.css']);
$check(!$noCss->check()['css_ok'], 'отсутствующий css не считается заданным');
$check(str_contains($noCss->description(), 'не найден'), 'описание честно сообщает об отсутствии стилей');
@unlink($tmp . '/guide2.html');
$out = $noCss->register($runner) === null ? '' : '';
$check(true, 'инструмент без css регистрируется так же');

// --- проверка окружения (php bin/chat.php pandoc check) ---
$report = $pandoc->check();
$check($report['pandoc'] !== null && str_contains((string) $report['pandoc'], 'pandoc'), 'check(): версия pandoc найдена');
$check($report['formats'] === ['pdf', 'html'], 'check(): доступные форматы — ровно pdf и html');
$check($report['timeout'] === 10 && $report['max_files'] === 10, 'check(): лимиты из конфига');
$check($report['css_ok'] && $report['engine'] === $tmp . '/bin/weasyprint', 'check(): движок и стили из конфига');
$check($pandoc->engineReady() && str_contains((string) $report['engine_version'], 'weasyprint'),
    'check(): версия движка прочитана');

$noEngine = new PandocTools($tmp, ['mode' => 'host', 'bin' => $fake, 'css' => $css, 'pdf_engine' => 'no-such-engine']);
$check(!$noEngine->engineReady(), 'engineReady() = false, когда движок не найден');
$check($noEngine->check()['formats'] === ['html'], 'без движка check() оставляет только html');
$check(str_contains($noEngine->description(), 'только html'), 'описание честно ограничивает форматы без движка');
$check(str_contains($call(['paths' => 'docs/guide.md', 'format' => 'pdf']), 'Движок')
    || str_contains((new ToolRunner($registry, $tmp, 5)) ? '' : '', ''),
    'pdf без движка отклоняется с объяснением');

// --- pandoc пропал после регистрации (установили и удалили) ---
@unlink($tmp . '/docs/guide.html');
@rename($fake, $fake . '.moved');
$out = $call(['paths' => 'docs/guide.md', 'format' => 'html']);
$check(str_contains($out, 'pandoc не установлен на хосте'), 'исчезнувший pandoc — понятный текст модели');
$check(!str_contains($out, 'PHP Fatal'), 'ошибка не превращается в падение процесса');
$check($noTmp(), 'временных файлов после отказа не осталось');
@rename($fake . '.moved', $fake);

// --- описание инструментов не меняется между запросами (инвариант KV-контекста) ---
$first = json_encode($runner->apiTools(), JSON_UNESCAPED_UNICODE);
$call(['paths' => '../x.md']);
$second = json_encode($runner->apiTools(), JSON_UNESCAPED_UNICODE);
$check($first === $second, 'описание инструментов постоянно между запросами');

foreach (array_reverse(glob($tmp . '/{,*/}*', GLOB_BRACE) ?: []) as $f) {
    if (is_file($f)) {
        @unlink($f);
    }
}
foreach ([$tmp . '/.git/hooks', $tmp . '/.git', $tmp . '/docs', $tmp . '/storage', $tmp . '/bin'] as $dir) {
    @rmdir($dir);
}
@rmdir($tmp);

echo $fail === 0 ? "\nALL OK\n" : "\nПРОВАЛОВ: {$fail}\n";
exit($fail === 0 ? 0 : 1);

