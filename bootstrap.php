<?php
// Автозагрузка классов LocAI\* из src/ и чтение config.php.
// Использование: $config = require __DIR__ . '/bootstrap.php';

declare(strict_types=1);

if (PHP_VERSION_ID < 80100) {
    fwrite(STDERR, "Нужен PHP 8.1+\n");
    exit(1);
}
if (!extension_loaded('curl')) {
    fwrite(STDERR, "Нужно расширение php-curl\n");
    exit(1);
}

spl_autoload_register(static function (string $class): void {
    $prefix = 'LocAI\\';
    if (!str_starts_with($class, $prefix)) {
        return;
    }
    $file = __DIR__ . '/src/' . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
    if (is_file($file)) {
        require $file;
    }
});

return require __DIR__ . '/config.php';
