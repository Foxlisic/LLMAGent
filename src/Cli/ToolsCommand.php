<?php

declare(strict_types=1);

namespace LocAI\Cli;

use LocAI\Tools\ToolRegistry;

/**
 * Управление storage/tool.json из консоли:
 *   tools list | add | edit NAME | remove NAME | enable NAME | disable NAME
 */
final class ToolsCommand
{
    private bool $tty;

    public function __construct(private ToolRegistry $registry)
    {
        $this->tty = function_exists('posix_isatty') && posix_isatty(STDOUT);
    }

    public function run(array $args): int
    {
        $action = $args[0] ?? 'list';
        $name = $args[1] ?? null;

        return match ($action) {
            'list'    => $this->list(),
            'add'     => $this->edit(null),
            'edit'    => $name !== null ? $this->edit($name) : $this->usage(),
            'remove'  => $name !== null ? $this->remove($name) : $this->usage(),
            'enable'  => $name !== null ? $this->toggle($name, true) : $this->usage(),
            'disable' => $name !== null ? $this->toggle($name, false) : $this->usage(),
            default   => $this->usage(),
        };
    }

    private function usage(): int
    {
        echo "php bin/chat.php tools list           список инструментов (зелёные — активные, серые — отключённые)\n",
             "php bin/chat.php tools add            добавить (вопрос-ответ)\n",
             "php bin/chat.php tools edit NAME      изменить\n",
             "php bin/chat.php tools remove NAME    удалить\n",
             "php bin/chat.php tools enable NAME    включить\n",
             "php bin/chat.php tools disable NAME   отключить (остаётся в списке, модели не предлагается)\n";
        return 1;
    }

    private function list(): int
    {
        $tools = $this->registry->all();
        if ($tools === []) {
            echo "Инструментов нет. Добавить: php bin/chat.php tools add\n";
            return 0;
        }
        foreach ($tools as $t) {
            $on = ToolRegistry::isEnabled($t);
            $title = $t['name'] . ($on ? '' : ' (отключён)');
            echo "\n", $this->color($title, $on ? '32' : '90'), "\n"; // 32 — зелёный, 90 — серый
            echo '  ', $t['description'], "\n";
            echo isset($t['handler'])
                ? "  обработчик: {$t['handler']} (встроенный)\n"
                : '  команда:  ' . self::joinCommand($t['command']) . "\n";
            foreach ($t['params'] ?? [] as $p => $def) {
                $flags = !empty($def['required']) ? 'обязательный' : 'необязательный';
                if (isset($def['default'])) {
                    $flags .= ", по умолчанию {$def['default']}";
                }
                echo "  {{$p}}: {$def['type']}, {$flags} — {$def['description']}\n";
            }
            $limits = 'вывод до ' . ($t['max_output_chars'] ?? ToolRegistry::DEFAULT_MAX_OUTPUT) . ' симв.';
            if (!empty($t['max_file_bytes'])) {
                $limits .= ", файл до {$t['max_file_bytes']} байт";
            }
            echo "  лимиты:   {$limits}\n";
        }
        echo "\nРазрешённые программы: ", implode(', ', $this->registry->allowedCommands()), "\n";
        return 0;
    }

    /** Добавление ($name = null) или редактирование: Enter оставляет текущее значение */
    private function edit(?string $name): int
    {
        $current = null;
        if ($name !== null) {
            $current = $this->registry->get($name);
            if ($current === null) {
                echo "Инструмента «{$name}» нет\n";
                return 1;
            }
            echo "Редактирование «{$name}». Enter — оставить как есть.\n";
        } else {
            echo "Новый инструмент. Ctrl+C — отмена.\n";
        }

        $tool = [];
        $tool['name'] = self::ask('Имя (латиница, цифры, _)', $current['name'] ?? null);
        $tool['description'] = self::ask('Описание для модели', $current['description'] ?? null);
        $tool['disabled'] = self::yes('Активен?', $current === null || ToolRegistry::isEnabled($current)) ? 0 : 1;

        if (isset($current['handler'])) {
            // Встроенный инструмент: команду не спрашиваем, параметры — те же, что были
            $tool['handler'] = $current['handler'];
            $paramNames = array_keys($current['params'] ?? []);
        } else {
            echo "Команда: программа и аргументы, параметры в фигурных скобках, например:\n",
                 "  rg --line-number -- {pattern} {path}\n";
            while (true) {
                $line = self::ask('Команда', isset($current['command']) ? self::joinCommand($current['command']) : null);
                $tool['command'] = self::splitCommand($line);
                if ($tool['command'] !== []) {
                    break;
                }
            }
            $paramNames = ToolRegistry::placeholders($tool['command']);
        }

        $tool['params'] = [];
        $hasPath = false;
        foreach ($paramNames as $p) {
            $old = $current['params'][$p] ?? [];
            echo "Параметр {{$p}}:\n";
            do {
                $type = self::ask('  тип (' . implode('|', ToolRegistry::TYPES) . ')', $old['type'] ?? 'string');
            } while (!in_array($type, ToolRegistry::TYPES, true));
            $def = [
                'type'        => $type,
                'description' => self::ask('  описание', $old['description'] ?? null),
                'required'    => self::yes('  обязательный?', $old['required'] ?? true),
            ];
            if (!$def['required']) {
                $default = self::ask('  значение по умолчанию (пусто — без него)', $old['default'] ?? '', true);
                if ($default !== '') {
                    $def['default'] = $default;
                }
            }
            $tool['params'][$p] = $def;
            $hasPath = $hasPath || $type === 'path';
        }

        $tool['max_output_chars'] = (int) self::ask(
            'Сколько символов вывода отдавать модели',
            (string) ($current['max_output_chars'] ?? ToolRegistry::DEFAULT_MAX_OUTPUT),
        );
        if ($hasPath) {
            $max = (int) self::ask(
                'Максимальный размер файла в байтах (0 — не проверять)',
                (string) ($current['max_file_bytes'] ?? 0),
            );
            if ($max > 0) {
                $tool['max_file_bytes'] = $max;
            }
        }

        $errors = $this->registry->validate($tool, $name);
        if ($errors !== []) {
            echo "\nНе сохранено:\n  ", implode("\n  ", $errors), "\n";
            return 1;
        }

        echo "\n", json_encode($tool, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), "\n";
        if (!self::yes('Сохранить?', true)) {
            echo "Отменено\n";
            return 0;
        }
        $this->registry->save($tool, $name);
        echo "Сохранено\n";
        return 0;
    }

    private function remove(string $name): int
    {
        if ($this->registry->get($name) === null) {
            echo "Инструмента «{$name}» нет\n";
            return 1;
        }
        if (!self::yes("Удалить «{$name}»?", false)) {
            echo "Отменено\n";
            return 0;
        }
        $this->registry->remove($name);
        echo "Удалено\n";
        return 0;
    }

    private function toggle(string $name, bool $enabled): int
    {
        if (!$this->registry->setEnabled($name, $enabled)) {
            echo "Инструмента «{$name}» нет\n";
            return 1;
        }
        echo $enabled ? "«{$name}» включён\n" : "«{$name}» отключён\n";
        return 0;
    }

    // --- ввод-вывод ---

    private function color(string $text, string $code): string
    {
        return $this->tty ? "\e[{$code}m{$text}\e[0m" : $text;
    }

    private static function ask(string $question, ?string $default = null, bool $allowEmpty = false): string
    {
        while (true) {
            echo $question, $default !== null && $default !== '' ? " [{$default}]" : '', ': ';
            $line = fgets(STDIN);
            if ($line === false) {
                echo "\nВвод закончился — отменено\n";
                exit(1);
            }
            $line = trim($line);
            if ($line !== '') {
                return $line;
            }
            if ($default !== null && ($default !== '' || $allowEmpty)) {
                return $default;
            }
        }
    }

    private static function yes(string $question, bool $default): bool
    {
        $answer = mb_strtolower(self::ask($question . ($default ? ' (Y/n)' : ' (y/N)'), $default ? 'y' : 'n'));
        return in_array($answer, ['y', 'yes', 'д', 'да'], true);
    }

    /** "rg -n -- {pattern} 'a b'" → ['rg', '-n', '--', '{pattern}', 'a b'] */
    private static function splitCommand(string $line): array
    {
        preg_match_all('/"([^"]*)"|\'([^\']*)\'|(\S+)/u', $line, $m, PREG_SET_ORDER | PREG_UNMATCHED_AS_NULL);
        return array_map(static fn ($x) => $x[3] ?? $x[2] ?? $x[1] ?? '', $m);
    }

    private static function joinCommand(array $argv): string
    {
        return implode(' ', array_map(
            static fn ($a) => $a === '' || preg_match('/[\s"\']/', $a) ? "'" . $a . "'" : $a,
            $argv,
        ));
    }
}
