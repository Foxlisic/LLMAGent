<?php
/**
 * Офлайн-тест сетей песочницы (без модели и Docker): php test/sandbox_network.php
 *
 * B1: описание инструмента sandbox_start должно совпадать с правилами storage/docker.json.
 * Проверяет: разбор и проверку docker.json (недопустимые сети отвергаются сразу), явный
 * network_mode в генерируемом compose, что модель видит в описании ровно разрешённые сети,
 * и постоянство описания инструментов между запросами (инвариант 1).
 */

declare(strict_types=1);

$config = require dirname(__DIR__) . '/bootstrap.php';

use LocAI\Sandbox\SandboxManager;
use LocAI\Tools\SandboxTools;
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
$throws = static function (callable $fn, string $needle) use (&$check): void {
    try {
        $fn();
        $check(false, "ожидалась ошибка «{$needle}»");
    } catch (\LocAI\Sandbox\SandboxException $e) {
        $check(str_contains($e->getMessage(), $needle), "отказ с «{$needle}» (" . $e->getMessage() . ')');
    }
};

$root = dirname(__DIR__);
$tmp = sys_get_temp_dir() . '/locai-net-test-' . bin2hex(random_bytes(4));
mkdir($tmp, 0755, true);

/** Написать профиль с заданными сетями и вернуть менеджер */
$managerWith = static function (array $networkFields) use ($tmp): SandboxManager {
    $file = $tmp . '/docker-' . count(glob($tmp . '/docker-*.json')) . '.json';
    $profile = ['dockerfile' => 'docker/php', 'image' => 'img:{php}', 'php_versions' => ['8.3']] + $networkFields;
    file_put_contents($file, json_encode(['profiles' => ['php' => $profile]], JSON_UNESCAPED_UNICODE));
    return new SandboxManager($file, $tmp, $tmp . '/state');
};

// --- рабочий docker.json проекта: только проверяем, что он проходит валидацию ---
// (что в нём разрешено — решает пользователь; проверки ниже идут на собственном профиле теста)
$real = new SandboxManager($config['docker_file'], $root, $config['sandbox_dir']);
$check(in_array($real->networkOptions()['default'], $real->networkOptions()['allowed'], true), 'storage/docker.json проходит проверку сетей');

// --- профиль «только none» ---
$manager = $managerWith(['network' => 'none', 'network_allowed' => ['none']]);
$net = $manager->networkOptions();
$check($net['allowed'] === ['none'], 'профиль разрешает только сеть none');
$check($net['default'] === 'none', 'сеть по умолчанию — none');

// --- compose: режим сети всегда явный и только из NETWORK_MODES ---
$compose = (new ReflectionClass(SandboxManager::class))->getMethod('compose');
$compose->setAccessible(true);
$args = static fn (string $network): array => [
    'abcdef', ['name' => 'php', 'workspace' => '/tmp/workspace'], '8.3', 'img:8.3', $network, $tmp, 0,
];
foreach (['none', 'bridge'] as $network) {
    $yaml = $compose->invoke($manager, ...$args($network));
    $check(($yaml['services']['sandbox']['network_mode'] ?? null) === $network, "compose: network_mode {$network}");
    $check(($yaml['services']['sandbox']['labels']['locai.network'] ?? null) === $network, "compose: метка locai.network {$network}");
}
foreach (['none', 'bridge'] as $network) {
    $dangerous = array_intersect_key($compose->invoke($manager, ...$args($network))['services']['sandbox'],
        array_flip(['privileged', 'cap_add', 'devices', 'tmpfs']));
    $check($dangerous === [], "compose {$network}: нет privileged/cap_add/devices");
}

// --- правила docker.json проверяются при загрузке, а не при запуске ---
$throws(static fn () => $managerWith(['network_allowed' => ['host']]), 'сеть «host» недопустима');
$throws(static fn () => $managerWith(['network_allowed' => ['none', 'bridge', 'locai-net']]), 'сеть «locai-net» недопустима');
$throws(static fn () => $managerWith(['network_allowed' => []]), 'network_allowed — непустой список');
$throws(static fn () => $managerWith(['network' => 'bridge', 'network_allowed' => ['none']]), 'network «bridge» не входит в network_allowed');
$pick = (new ReflectionClass(SandboxManager::class))->getMethod('pick');
$pick->setAccessible(true);
$throws(static fn () => $pick->invoke($manager, 'bridge', ['none'], 'сеть'), 'Разрешено: none');

// --- описание для модели совпадает с правилами ---
$registry = new ToolRegistry($config['tools_file'], $config['allowed_commands']);
$runner = new ToolRunner($registry, $root, 5);
(new SandboxTools($manager, $root))->register($runner);

$tool = null;
foreach ($runner->apiTools() as $t) {
    if ($t['function']['name'] === 'sandbox_start') {
        $tool = $t;
    }
}
$check($tool !== null, 'sandbox_start предлагается модели');
$check($tool !== null && !str_contains($tool['function']['description'], 'bridge'),
    'описание инструмента не обещает bridge, когда он запрещён');
$networkDesc = (string) ($tool['function']['parameters']['properties']->network['description'] ?? '');
$check(str_contains($networkDesc, 'none'), 'описание network перечисляет none');
$check(str_contains($networkDesc, 'нельзя'), 'описание network честно говорит, что другие сети запрещены');
$check(!str_contains($networkDesc, 'с интернетом'), 'описание network не обещает интернет');

// инвариант 1: описание инструментов постоянно между запросами
$check(json_encode($runner->apiTools()) === json_encode($runner->apiTools()), 'apiTools одинаковы между запросами');
$props = $runner->apiTools()[0]['function']['parameters']['properties'] ?? null;
$check($props instanceof \stdClass, 'properties остаётся объектом (в JSON — {}, а не [])');

// --- профиль с bridge: описание обязано его показать ---
$bridgeManager = $managerWith(['network' => 'none', 'network_allowed' => ['none', 'bridge']]);
$bridgeRunner = new ToolRunner(new ToolRegistry($config['tools_file'], $config['allowed_commands']), $root, 5);
(new SandboxTools($bridgeManager, $root))->register($bridgeRunner);
foreach ($bridgeRunner->apiTools() as $t) {
    if ($t['function']['name'] !== 'sandbox_start') {
        continue;
    }
    $desc = $t['function']['description'];
    $netDesc = (string) ($t['function']['parameters']['properties']->network['description'] ?? '');
    $check(str_contains($desc, 'none, bridge'), 'описание инструмента перечисляет разрешённые сети');
    $check(str_contains($netDesc, 'bridge — с интернетом'), 'bridge описан честно');
    $check(str_contains($netDesc, 'по умолчанию none'), 'указана сеть по умолчанию');
    $check(!str_contains($netDesc, 'нельзя'), 'когда bridge разрешён, запрета в описании нет');
}
$check(SandboxManager::networkLabel('none') === 'без интернета', 'подпись none');
$check(str_contains(SandboxManager::networkLabel('bridge'), '127.0.0.1'), 'подпись bridge предупреждает про 127.0.0.1');

foreach (glob($tmp . '/*') ?: [] as $f) {
    is_dir($f) ? @rmdir($f) : unlink($f);
}
@rmdir($tmp);

echo $fail === 0 ? "\nALL OK\n" : "\nFAILURES: {$fail}\n";
exit($fail === 0 ? 0 : 1);
