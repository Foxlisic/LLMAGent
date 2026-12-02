<?php
/**
 * Офлайн-тест памяти проекта (без модели и Docker): php test/project_memory.php
 *
 * Проверяет ProjectMemory: загрузку, обрезку по лимиту, отказ недопустимых имён,
 * место блока памяти в системном промпте (после базового промпта, до подсказки об инструментах),
 * постоянство системного промпта между запросами и учёт памяти в contextUsed().
 */

declare(strict_types=1);

$config = require dirname(__DIR__) . '/bootstrap.php';

use LocAI\Agent\ChatAgent;
use LocAI\Agent\ProjectMemory;
use LocAI\Llm\Client;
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

$root = dirname(__DIR__);
$messages = static function (ChatAgent $agent): string {
    $method = (new ReflectionClass($agent))->getMethod('messages');
    $method->setAccessible(true);
    return (string) $method->invoke($agent)[0]['content'];
};

// --- память реального проекта ---
$memory = ProjectMemory::load($root);
$check($memory !== null, 'loads ' . ProjectMemory::FILE . ' from the project root');
$check($memory !== null && $memory->bytes === (int) filesize($root . '/' . ProjectMemory::FILE), 'size matches the file');
$check($memory !== null && !$memory->truncated, 'project memory fits memory_max_bytes');
$check($memory !== null && $memory->path === $root . '/' . ProjectMemory::FILE, 'path points to the project root');
echo '      ', $memory?->describe(), "\n";

// --- временный проект: обрезка, имена, пустой файл ---
$tmp = sys_get_temp_dir() . '/locai-test-' . bin2hex(random_bytes(4));
mkdir($tmp . '/sub', 0755, true);
file_put_contents($tmp . '/MEMORY.md', str_repeat("строка памяти проекта номер N\n", 5000));
file_put_contents($tmp . '/sub/MEMORY.md', 'small');
file_put_contents($tmp . '/empty.md', "   \n");

$big = ProjectMemory::load($tmp, 'MEMORY.md', 4096);
$check($big !== null && $big->truncated, 'oversized memory is truncated');
$check($big !== null && str_contains($big->text, 'Память обрезана по лимиту'), 'model gets a truncation note');
$check($big !== null && mb_check_encoding($big->text, 'UTF-8'), 'truncation does not break UTF-8');
$check($big !== null && substr_count($big->text, "\n\n\n") === 0, 'cut happens at a line boundary');
echo '      ', $big->describe(), "\n";

$check(ProjectMemory::load($tmp, '../MEMORY.md') === null, 'rejects ../ in the name');
$check(ProjectMemory::load($tmp, 'sub/MEMORY.md') === null, 'rejects a nested path');
$check(ProjectMemory::load($tmp, 'nope.md') === null, 'missing file → no memory');
$check(ProjectMemory::load($tmp, 'empty.md') === null, 'empty file → no memory');
$check(ProjectMemory::load($tmp, 'MEMORY.md', 0) === null, 'memory_max_bytes = 0 → memory off');

// --- системный промпт ---
$client = new Client(['base_url' => 'http://127.0.0.1:1', 'model' => 'x', 'stream' => false]);
$runner = new ToolRunner(new ToolRegistry($config['tools_file'], $config['allowed_commands']), $root, 5);

$with = (new ChatAgent($client))->useTools($runner, 4)->useMemory($memory);
$without = (new ChatAgent($client))->useTools($runner, 4);

$sys = $messages($with);
$pos = [
    'base'   => strpos($sys, 'Ты полезный ассистент'),
    'memory' => strpos($sys, 'Память проекта (файл ' . ProjectMemory::FILE),
    'tools'  => strpos($sys, 'У тебя есть инструменты'),
];
$check(!in_array(false, $pos, true), 'system prompt has base prompt, memory and tools hint');
$check($pos['base'] < $pos['memory'] && $pos['memory'] < $pos['tools'], 'order: prompt → memory → tools hint');
$check(str_contains($sys, 'JOURNAL.md'), 'memory asks to update JOURNAL.md and says history lives there');
$check(!str_contains($sys, 'Журнал изменений'), 'journal itself is not embedded in memory');
$check(!str_contains($messages($without), 'Память проекта'), 'no memory → no memory block');
$check($with->contextUsed() > $without->contextUsed(), 'memory is counted in contextUsed()');
$check($with->history() === [], 'memory is not written into history');

// инвариант 1: начало контекста не меняется между запросами
$check($messages((new ChatAgent($client))->useTools($runner, 4)->useMemory($memory)) === $sys, 'system prompt is stable across agents/requests');

foreach (glob($tmp . '/*') ?: [] as $f) {
    if (is_file($f)) {
        unlink($f);
    }
}
@rmdir($tmp . '/sub');
@rmdir($tmp);

echo $fail === 0 ? "\nALL OK\n" : "\nFAILURES: {$fail}\n";
exit($fail === 0 ? 0 : 1);
