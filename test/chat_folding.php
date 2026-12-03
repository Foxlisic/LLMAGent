<?php
/**
 * Офлайн-тест сворачивания диалога (без модели и Docker): php test/chat_folding.php
 *
 * Проверяет ChatArchive (номера, исходный текст, поиск, откат), ChatFolder (что сворачивается, что
 * остаётся, состав сводки, итог от модели и его сбой) и инструменты read_chat_message / search_chat.
 */

declare(strict_types=1);

$config = require dirname(__DIR__) . '/bootstrap.php';

use LocAI\Agent\ChatAgent;
use LocAI\Agent\ChatArchive;
use LocAI\Agent\ChatFolder;
use LocAI\Agent\ContextCompactor;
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

$runner = new ToolRunner(new ToolRegistry($config['tools_file'], $config['allowed_commands']), dirname(__DIR__), 5);
$newAgent = static fn (int $keepTurns = 2): ChatAgent => (new ChatAgent(new Client(['base_url' => 'http://127.0.0.1:9'])))
    ->setContext(6000, 1.0)
    ->setCompaction(2000)
    ->setFolding(0.6, 0.3, $keepTurns, false)
    ->useTools($runner, 8);

$ref = new ReflectionClass(ChatAgent::class);
$call = static function (object $agent, string $method, ...$args) use ($ref) {
    $m = $ref->getMethod($method);
    $m->setAccessible(true);
    return $m->invoke($agent, ...$args);
};
$prop = static function (object $agent, string $name) use ($ref) {
    $p = $ref->getProperty($name);
    $p->setAccessible(true);
    return $p->getValue($agent);
};

/** Ход: вопрос → read_file (большой результат) → note → ответ */
$turn = static function (object $agent, int $n) use ($call): void {
    $call($agent, 'push', ['role' => 'user', 'content' => "вопрос {$n}: что в файле f{$n}.php?"]);
    $call($agent, 'push', ['role' => 'assistant', 'content' => '', 'tool_calls' => [
        ['id' => "r{$n}", 'type' => 'function', 'function' => ['name' => 'read_file', 'arguments' => "{\"path\":\"f{$n}.php\"}"]],
    ]]);
    $call($agent, 'push', ['role' => 'tool', 'tool_call_id' => "r{$n}", 'content' => "<?php // файл {$n}\n" . str_repeat("echo {$n};\n", 300)]);
    $call($agent, 'push', ['role' => 'assistant', 'content' => '', 'tool_calls' => [
        ['id' => "n{$n}", 'type' => 'function', 'function' => ['name' => 'note', 'arguments' => "{\"text\":\"f{$n}.php печатает {$n}\"}"]],
    ]]);
    $call($agent, 'push', ['role' => 'tool', 'tool_call_id' => "n{$n}", 'content' => 'Заметка сохранена.']);
    $call($agent, 'push', ['role' => 'assistant', 'content' => "В f{$n}.php печатается число {$n}."]);
};

// --- сворачивание партией ---
$agent = $newAgent();
for ($n = 1; $n <= 5; $n++) {
    $turn($agent, $n);
}
$systemBefore = $call($agent, 'messages')[0];
$usedBefore = $agent->contextUsed();
$call($agent, 'fold');
$history = $agent->history();
$ids = $prop($agent, 'ids');
$messages = $call($agent, 'messages');

$check($history[0]['role'] === 'user', 'история после сворачивания начинается с вопроса (пара вызов–результат не разорвана)');
$userCount = count(array_filter($history, static fn ($m) => $m['role'] === 'user'));
$check($userCount >= 2 && $userCount < 5, "последние ходы остались ({$userCount} из 5)");
$check($agent->contextUsed() < $usedBefore, 'контекст уменьшился: ' . $usedBefore . ' → ' . $agent->contextUsed() . ' ток.');
$check($messages[0] === $systemBefore, 'системный промпт не изменился (начало контекста переиспользуется)');
$summary = (string) ($messages[1]['content'] ?? '');
$check(str_starts_with($summary, ChatFolder::MARKER) && $messages[1]['role'] === 'user', 'сводка — второе сообщение, сразу после системного');
$check(str_contains($summary, '#1 user: «вопрос 1'), 'в ходе есть вопрос #1');
$check(str_contains($summary, 'read_file {"path":"f1.php"} → '), 'в ходе есть вызов инструмента с аргументами и размером результата');
$check(str_contains($summary, 'f1.php печатает 1'), 'заметки свёрнутых ходов — дословно');
$check(str_contains($summary, 'ответ: «В f1.php печатается число 1.»'), 'в ходе есть ответ пользователю');
$check(!str_contains($summary, str_repeat('echo 1;', 5)), 'содержимое файлов в сводку не попадает');
$check($ids[0] > 1 && count($ids) === count($history), 'номера остальных сообщений сохранены');

// --- архив: исходный текст, поиск ---
$read = $runner->run('read_chat_message', '{"id":3}', 8000);
$check(str_contains($read, '#3 результат read_file') && str_contains($read, '// файл 1'), 'read_chat_message отдаёт исходный результат свёрнутого вызова');
$check(str_starts_with($runner->run('read_chat_message', '{"id":999}', 8000), 'Ошибка:'), 'несуществующий номер — ошибка');
$search = $runner->run('search_chat', '{"query":"F2.PHP"}', 8000);
$check(str_contains($search, '#7:'), 'search_chat находит свёрнутое сообщение без учёта регистра');

$agent2 = $newAgent();
$call($agent2, 'push', ['role' => 'user', 'content' => 'длинное']);
$call($agent2, 'push', ['role' => 'assistant', 'content' => str_repeat('я', 7000)]);
$part = $call($agent2, 'readMessage', 2, 0);
$check(str_contains($part, 'offset=6000'), 'длинное сообщение отдаётся частями с подсказкой offset');
$check(mb_substr($call($agent2, 'readMessage', 2, 6000), 0, 1) === 'я', 'продолжение с offset');

// --- сжатие ссылается на номер ---
[$compacted] = ContextCompactor::compact(
    [['role' => 'user', 'content' => 'x'],
     ['role' => 'assistant', 'content' => '', 'tool_calls' => [['id' => 'a', 'type' => 'function', 'function' => ['name' => 'read_file', 'arguments' => '{}']]]],
     ['role' => 'tool', 'tool_call_id' => 'a', 'content' => str_repeat('z', 3000)],
     ['role' => 'assistant', 'content' => 'ok']],
    2000, [10, 11, 12, 13],
);
$check(str_contains($compacted[2]['content'], 'read_chat_message(id=12)'), 'пометка сжатия называет номер для read_chat_message');

// --- последние ходы не сворачиваются ---
$agent3 = $newAgent();
$turn($agent3, 1);
$turn($agent3, 2);
$call($agent3, 'fold');
$check(count($agent3->history()) === 12 && $call($agent3, 'messages')[1]['role'] === 'user'
    && !str_starts_with((string) $call($agent3, 'messages')[1]['content'], ChatFolder::MARKER), 'два хода при keep_turns=2 — не сворачиваются');

// --- повторное сворачивание копит ход и номера ---
for ($n = 6; $n <= 10; $n++) {
    $turn($agent, $n);
}
$call($agent, 'fold');
$summary2 = (string) $call($agent, 'messages')[1]['content'];
$check(str_contains($summary2, 'сообщения #1–#') && str_contains($summary2, '#1 user:') && str_contains($summary2, 'вопрос 6'),
    'вторая партия дописывается к первой');

// --- откат неудачного вопроса ---
$agent4 = $newAgent();
$turn($agent4, 1);
$mark = $call($agent4, 'push', ['role' => 'user', 'content' => 'упадёт']);
$call($agent4, 'push', ['role' => 'assistant', 'content' => '...']);
$call($agent4, 'rollback', $mark);
$check(count($agent4->history()) === 6 && $agent4->archive()->get($mark) === null, 'откат убирает вопрос из истории и архива');
$check($call($agent4, 'push', ['role' => 'user', 'content' => 'снова']) === $mark, 'номера после отката продолжаются без дыр');

// --- итог от модели и его сбой ---
$archive = new ChatArchive();
$batchIds = [$archive->add(['role' => 'user', 'content' => 'сделай A']), $archive->add(['role' => 'assistant', 'content' => 'сделал A'])];
$batch = [$archive->get($batchIds[0]), $archive->get($batchIds[1])];
$folder = new ChatFolder(0.6, 0.3, 2, true);
$seen = '';
$error = $folder->absorb($batch, $batchIds, $archive, static function (string $prompt) use (&$seen): string {
    $seen = $prompt;
    return 'Пользователь просил A — сделано (#2).';
});
$check($error === null && str_contains((string) $folder->message()['content'], 'Пользователь просил A'), 'итог модели попадает в сводку');
$check(str_contains($seen, '#1 Пользователь: сделай A'), 'модели передаётся текст с номерами');
$folder2 = new ChatFolder(0.6, 0.3, 2, true);
$error = $folder2->absorb($batch, $batchIds, $archive, static fn () => throw new RuntimeException('модель недоступна'));
$check($error === 'модель недоступна' && str_contains((string) $folder2->message()['content'], '#1 user: «сделай A»'),
    'сбой модели — ошибка возвращается, ход всё равно в сводке');

// --- reset ---
$agent->reset();
$check($agent->history() === [] && $agent->archive()->count() === 0 && count($call($agent, 'messages')) === 1, 'reset очищает историю, архив и сводку');

$names = array_map(static fn ($t) => $t['function']['name'], $runner->apiTools());
$check(in_array('read_chat_message', $names, true) && in_array('search_chat', $names, true), 'read_chat_message и search_chat предлагаются модели');

echo $fail === 0 ? "\nALL OK\n" : "\nFAILURES: {$fail}\n";
exit($fail === 0 ? 0 : 1);
