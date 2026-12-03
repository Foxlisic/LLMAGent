<?php
/**
 * Офлайн-тест сжатия контекста и чтения документации (без модели и Docker): php test/context_compaction.php
 *
 * Проверяет ContextCompactor (что и когда убирается из истории), DocTools (оглавление и разделы .md),
 * инструмент note и то, что новые инструменты видны модели и не выходят за корень проекта.
 */

declare(strict_types=1);

$config = require dirname(__DIR__) . '/bootstrap.php';

use LocAI\Agent\ChatAgent;
use LocAI\Agent\ContextCompactor;
use LocAI\Llm\Client;
use LocAI\Tools\DocTools;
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

$big = str_repeat("строка документации\n", 400); // ~8000 символов
$call = static fn (string $id, string $name, array $args): array => [
    'id' => $id, 'type' => 'function', 'function' => ['name' => $name, 'arguments' => json_encode($args, JSON_UNESCAPED_UNICODE)],
];

// --- ContextCompactor ---
$history = [
    ['role' => 'user', 'content' => 'изучи README'],
    ['role' => 'assistant', 'content' => '', 'tool_calls' => [$call('c1', 'read_file', ['path' => 'README.md'])]],
    ['role' => 'tool', 'tool_call_id' => 'c1', 'content' => $big],
];
[$h] = ContextCompactor::compact($history, 2000);
$check($h[2]['content'] === $big, 'результат, который модель ещё не видела, не трогается');

$history[] = ['role' => 'assistant', 'content' => '', 'tool_calls' => [
    $call('c2', 'note', ['text' => str_repeat('важный факт ', 60)]),
    $call('c3', 'sandbox_put_file', ['path' => 'a.php', 'content' => str_repeat('<?php echo 1; ', 100)]),
]];
$history[] = ['role' => 'tool', 'tool_call_id' => 'c2', 'content' => 'Заметка сохранена.'];
$history[] = ['role' => 'tool', 'tool_call_id' => 'c3', 'content' => 'Файл a.php записан.'];
[$h, $removed, $count] = ContextCompactor::compact($history, 2000);
$check(str_starts_with($h[2]['content'], ContextCompactor::STUB_PREFIX), 'увиденный большой результат заменён пометкой');
$check(str_contains($h[2]['content'], 'read_file') && str_contains($h[2]['content'], 'README.md'), 'пометка называет инструмент и аргументы');
$check(mb_strlen($h[2]['content']) < 600, 'пометка короткая');
$check($removed > 7000 && $count === 1, "освобождено {$removed} симв. ({$count} элемент)");
$check($h[3] === $history[3], 'аргументы последнего ответа модели не трогаются');

$history[] = ['role' => 'assistant', 'content' => 'Готово'];
[$h] = ContextCompactor::compact($history, 2000);
$args = json_decode($h[3]['tool_calls'][1]['function']['arguments'], true);
$check(str_starts_with($args['content'], ContextCompactor::STUB_PREFIX) && $args['path'] === 'a.php',
    'длинный content выполненного put_file убран, path оставлен');
$check($h[3]['tool_calls'][0] === $history[3]['tool_calls'][0], 'аргументы note не сжимаются никогда');
$check($h[4]['content'] === 'Заметка сохранена.' && $h[5]['content'] === 'Файл a.php записан.', 'короткие результаты не трогаются');

[$h2, $removed2] = ContextCompactor::compact($h, 2000);
$check($h2 === $h && $removed2 === 0, 'повторное сжатие ничего не меняет');
[$h3, $removed3] = ContextCompactor::compact($history, 0);
$check($h3 === $history && $removed3 === 0, 'compact_tool_chars = 0 — сжатие выключено');

// --- DocTools ---
$tmp = sys_get_temp_dir() . '/locai-doc-test-' . bin2hex(random_bytes(4));
mkdir($tmp . '/docs', 0755, true);
file_put_contents($tmp . '/docs/guide.md', implode("\n", [
    '# Guide',                  // 1
    'intro',                    // 2
    '## Install',               // 3
    'run composer',             // 4
    '```bash',                  // 5
    '# not a heading',          // 6
    '```',                      // 7
    '## Config',                // 8
    'set env',                  // 9
    '### Config: database',     // 10
    'dsn=sqlite',               // 11
    '## Usage',                 // 12
    'php bin/chat.php',         // 13
]));
file_put_contents($tmp . '/plain.txt', "no headings\nat all\n");

$registry = new ToolRegistry($config['tools_file'], $config['allowed_commands']);
$runner = new ToolRunner($registry, $tmp, 5);
(new DocTools($runner->root()))->register($runner);

$outline = $runner->run('doc_outline', '{"path":"docs/guide.md"}', 8000);
$check(str_contains($outline, '4 разделов') || str_contains($outline, '5 разделов'), 'оглавление считает разделы');
$check(!str_contains($outline, 'not a heading'), 'строка с # внутри блока кода — не заголовок');
$check(str_contains($outline, 'L3-7') && str_contains($outline, 'Install'), 'Install: строки 3-7');
$check(str_contains($outline, 'L8-11'), 'Config включает подраздел (строки 8-11)');

$section = $runner->run('doc_section', '{"path":"docs/guide.md","heading":"usage"}', 8000);
$check(str_contains($section, 'L12-13') && str_contains($section, 'php bin/chat.php') && !str_contains($section, 'dsn'),
    'раздел по заголовку без учёта регистра — только он');
$section = $runner->run('doc_section', '{"path":"docs/guide.md","heading":"Config"}', 8000);
$check(str_contains($section, 'dsn=sqlite') && !str_contains($section, 'Usage'), 'точное совпадение важнее частичного; подраздел включён');
$section = $runner->run('doc_section', '{"path":"docs/guide.md","line":11}', 8000);
$check(str_contains($section, 'L10-11'), 'по номеру строки — самый вложенный раздел');
$check(str_starts_with($runner->run('doc_section', '{"path":"docs/guide.md","heading":"nope"}', 8000), 'Ошибка:'),
    'нет раздела — ошибка со списком разделов');
$check(str_contains($runner->run('doc_outline', '{"path":"plain.txt"}', 8000), 'заголовков нет'), 'файл без заголовков — подсказка');
$check(str_contains($runner->run('doc_outline', '{"path":"../etc/passwd"}', 8000), 'Ошибка:'), 'выход за корень запрещён');

// --- note и видимость инструментов ---
$agent = (new ChatAgent(new Client(['base_url' => 'http://127.0.0.1:9']), options: []))
    ->setCompaction(2000)->useTools($runner, 8);
$names = array_map(static fn ($t) => $t['function']['name'], $runner->apiTools());
$check(in_array('note', $names, true) && in_array('doc_outline', $names, true) && in_array('doc_section', $names, true),
    'note, doc_outline, doc_section предлагаются модели');
$check(str_starts_with($runner->run('note', '{"text":"факт"}', 200), 'Заметка сохранена'), 'note отвечает коротко');
$check(str_contains($runner->hints(), 'note') && str_contains($runner->hints(), 'doc_outline'), 'подсказки про note и doc_* в системном промпте');
$check(json_encode($runner->apiTools()) === json_encode($runner->apiTools()), 'описание инструментов постоянно между запросами');

foreach (array_reverse(glob($tmp . '/{,*/}*', GLOB_BRACE) ?: []) as $f) {
    is_dir($f) ? @rmdir($f) : unlink($f);
}
@rmdir($tmp . '/docs');
@rmdir($tmp);

echo $fail === 0 ? "\nALL OK\n" : "\nFAILURES: {$fail}\n";
exit($fail === 0 ? 0 : 1);
