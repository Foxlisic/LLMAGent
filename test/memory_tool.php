<?php
/**
 * Офлайн-тест memory_update (без модели и Docker): php test/memory_tool.php
 *
 * Правка MEMORY.md / ISSUE.md / JOURNAL.md по разделам: replace / append / prepend / create,
 * соседние разделы не страдают, заголовки в блоках кода не считаются, лимит памяти,
 * только разрешённые файлы, не символьные ссылки, атомарная запись.
 */

declare(strict_types=1);

$config = require dirname(__DIR__) . '/bootstrap.php';

use LocAI\Tools\MemoryTools;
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

$tmp = sys_get_temp_dir() . '/locai-memory-test-' . bin2hex(random_bytes(4));
mkdir($tmp);
$memory = <<<'MD'
# MEMORY.md

> вступление

## 1. What this is

Скелет агентов.

## 4. Constants

- timeout 600

```bash
# не заголовок
```

### 4.1 Tools

- max 8000

## 5. Invariants

1. Первый.

## 9. History

См. JOURNAL.md.
MD;
file_put_contents($tmp . '/MEMORY.md', $memory . "\n");
file_put_contents($tmp . '/JOURNAL.md', "# JOURNAL.md\n\nВступление.\n\n## 2026-12-03\n\n- старая запись\n\n## 2026-12-02\n\n- совсем старая\n");
file_put_contents($tmp . '/README.md', "# README\n");

$registry = new ToolRegistry($config['tools_file'], $config['allowed_commands']);
$runner = new ToolRunner($registry, $tmp, 5);
(new MemoryTools($tmp, ['MEMORY.md', 'ISSUE.md', 'JOURNAL.md'], 'MEMORY.md', 2000))->register($runner);
$call = static fn (array $a): string => $runner->run('memory_update', json_encode($a, JSON_UNESCAPED_UNICODE), 2000);
$mem = static fn (): string => (string) file_get_contents($tmp . '/MEMORY.md');

$check(in_array('memory_update', $runner->names(), true), 'memory_update предлагается модели');
$check(str_contains($runner->hints(), 'ISSUE.md'), 'подсказка отправляет задачи в ISSUE.md');

// --- replace ---
$out = $call(['mode' => 'replace', 'heading' => 'What this is', 'content' => "Скелет PHP-агентов LocAI.\n"]);
$check(str_contains($out, 'раздел заменён') && str_contains($out, 'следующего сеанса'), 'replace: ответ говорит, что память — со следующего сеанса');
$check(str_contains($mem(), "## 1. What this is\n\nСкелет PHP-агентов LocAI.\n\n## 4. Constants"), 'replace: заголовок на месте, соседи не задеты');

$out = $call(['mode' => 'replace', 'heading' => '1. What this is', 'content' => "## 1. What this is\n\nСкелет.\n"]);
$check(substr_count($mem(), 'What this is') === 1, 'повтор заголовка в content не дублирует его');

$out = $call(['mode' => 'replace', 'heading' => 'Constants', 'content' => "- timeout 60\n\n### 4.1 Tools\n\n- max 4000"]);
$check(str_contains($mem(), "## 4. Constants\n\n- timeout 60\n\n### 4.1 Tools\n\n- max 4000\n\n## 5. Invariants"),
    'replace раздела с подразделами заменяет их целиком');
$check(!str_contains($mem(), 'не заголовок'), 'блок кода внутри раздела тоже заменён (заголовок в коде не обрывает раздел)');

$before = $mem();
$out = $call(['mode' => 'replace', 'heading' => 'Invariants', 'content' => "## 6. Новый\n\nтекст"]);
$check(str_contains($out, 'Ошибка') && str_contains($out, 'create') && $mem() === $before, 'заголовок того же уровня в content отклонён');

// --- append / prepend / line ---
$call(['mode' => 'append', 'heading' => 'Invariants', 'content' => '2. Второй.']);
$check(str_contains($mem(), "1. Первый.\n2. Второй.\n\n## 9. History"), 'append дописывает в конец раздела');
$call(['mode' => 'append', 'heading' => 'History', 'content' => 'Ещё строка.']);
$check(str_ends_with($mem(), "См. JOURNAL.md.\nЕщё строка.\n"), 'append в последний раздел — файл заканчивается одной \\n');
$lines = explode("\n", $mem());
$at = array_search('## 5. Invariants', $lines, true) + 1;
$call(['mode' => 'prepend', 'line' => $at, 'content' => '0. Нулевой.']);
$check(str_contains($mem(), "## 5. Invariants\n\n0. Нулевой.\n1. Первый."), 'prepend по номеру строки — сразу после заголовка');

// --- JOURNAL: свежая запись сверху ---
$out = $call(['file' => 'JOURNAL.md', 'mode' => 'prepend', 'heading' => '2026-12-03', 'content' => '- новая запись']);
$journal = (string) file_get_contents($tmp . '/JOURNAL.md');
$check(str_contains($journal, "## 2026-12-03\n\n- новая запись\n- старая запись\n\n## 2026-12-02") && !str_contains($out, 'сеанса'),
    'JOURNAL: prepend ставит запись первой в дне');
$call(['file' => 'JOURNAL.md', 'mode' => 'create', 'heading' => '2026-12-03', 'content' => "## 2026-12-04\n\n- завтра"]);
$journal = (string) file_get_contents($tmp . '/JOURNAL.md');
$check(str_contains($journal, "Вступление.\n\n## 2026-12-04\n\n- завтра\n\n## 2026-12-03"), 'JOURNAL: новый день — перед прошлым');

// --- create ---
$out = $call(['file' => 'ISSUE.md', 'mode' => 'append', 'heading' => 'x', 'content' => 'y']);
$check(str_contains($out, 'ещё нет'), 'несуществующий файл: подсказка про create');
$call(['file' => 'ISSUE.md', 'mode' => 'create', 'content' => "# ISSUE.md\n\n## Open\n\n- B6 llm add"]);
$check(file_get_contents($tmp . '/ISSUE.md') === "# ISSUE.md\n\n## Open\n\n- B6 llm add\n", 'create создаёт ISSUE.md');
$call(['mode' => 'create', 'content' => "## 10. Notes\n\nкоротко"]);
$check(str_ends_with($mem(), "Ещё строка.\n\n## 10. Notes\n\nкоротко\n"), 'create без heading — в конец файла');
$out = $call(['mode' => 'create', 'content' => "## 10. Notes\n\nещё"]);
$check(str_contains($out, 'уже есть'), 'дубликат раздела не создаётся');
$out = $call(['mode' => 'create', 'content' => 'без заголовка']);
$check(str_contains($out, 'начинаться с заголовка'), 'create без заголовка отклонён');

// --- ошибки поиска ---
$check(str_contains($call(['mode' => 'append', 'heading' => 'нет такого', 'content' => 'x']), 'Разделы:'), 'неизвестный раздел — список разделов');
$check(str_contains($call(['mode' => 'append', 'content' => 'x']), 'heading'), 'без heading и line — подсказка');

// --- только разрешённые файлы ---
foreach (['README.md', '../MEMORY.md', '/etc/passwd', 'sub/MEMORY.md'] as $bad) {
    $check(str_contains($call(['file' => $bad, 'mode' => 'append', 'heading' => 'x', 'content' => 'y']), 'Править можно только'),
        "файл {$bad} отклонён");
}
$check(file_get_contents($tmp . '/README.md') === "# README\n", 'README не тронут');
$check(str_contains($call(['mode' => 'drop', 'heading' => 'History', 'content' => 'x']), 'mode:'), 'неизвестный mode отклонён');

// --- лимит памяти ---
$before = $mem();
$out = $call(['mode' => 'append', 'heading' => 'Notes', 'content' => str_repeat('длинно ', 400)]);
$check(str_contains($out, 'больше лимита') && str_contains($out, 'ISSUE.md') && $mem() === $before, 'лимит MEMORY.md: правка не записана');

// --- симлинк ---
@unlink($tmp . '/ISSUE.md');
symlink($tmp . '/README.md', $tmp . '/ISSUE.md');
$check(str_contains($call(['file' => 'ISSUE.md', 'mode' => 'append', 'heading' => 'README', 'content' => 'x']), 'символьная ссылка'),
    'символьная ссылка не правится');
$check(file_get_contents($tmp . '/README.md') === "# README\n", 'файл за ссылкой не изменён');

$check(glob($tmp . '/*.tmp') === [], 'временных файлов не осталось');

$api = array_values(array_filter($runner->apiTools(), static fn ($t) => $t['function']['name'] === 'memory_update'))[0]['function'] ?? [];
$props = (array) ($api['parameters']['properties'] ?? []);
$check(isset($props['mode'], $props['content']), 'параметры инструмента доходят до API');

$off = new ToolRunner($registry, $tmp, 5);
(new MemoryTools($tmp, []))->register($off);
$check(!in_array('memory_update', $off->names(), true), 'пустой список файлов — инструмента нет');

foreach (glob($tmp . '/*') ?: [] as $f) {
    @unlink($f);
}
@rmdir($tmp);

echo $fail === 0 ? "\nALL OK\n" : "\nFAILURES: {$fail}\n";
exit($fail === 0 ? 0 : 1);
