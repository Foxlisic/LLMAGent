<?php

declare(strict_types=1);

namespace LocAI\Tools;

/**
 * Список инструментов из storage/tool.json: чтение, проверка, сохранение,
 * описание для API (поле tools в /v1/chat/completions).
 *
 * Формат инструмента:
 *   name             — имя для модели: латиница, цифры, _
 *   description      — что делает (модель выбирает инструмент по описанию)
 *   disabled         — 1: инструмент сохранён, но модели не предлагается; 0 (или нет поля) — активен
 *   command          — argv команды; элемент "{param}" заменяется значением параметра.
 *                      Запускается без shell, поэтому ; | > и т.п. не работают
 *   handler          — вместо command: встроенный обработчик (см. HANDLERS), например sandbox.exec
 *   params           — {имя: {type: string|integer|path, description, required, default}}
 *   max_output_chars — сколько символов вывода отдавать модели (остальное обрезается)
 *   max_file_bytes   — (необязательно) не запускать, если файл в path-параметре больше
 */
final class ToolRegistry
{
    public const TYPES = ['string', 'integer', 'path'];
    /** Встроенные обработчики: регистрируются в ToolRunner::addHandler() */
    public const HANDLERS = ['sandbox.start', 'sandbox.exec', 'sandbox.stop', 'sandbox.put_file', 'sandbox.run', 'sandbox.export',
        'agent.note', 'agent.read_message', 'agent.search_chat', 'doc.outline', 'doc.section', 'pandoc.convert', 'memory.update'];
    public const DEFAULT_MAX_OUTPUT = 8000;

    /** @var array<string, array> name => инструмент */
    private array $tools = [];

    /**
     * @param string[] $allowedCommands какие программы можно запускать (только чтение)
     */
    public function __construct(
        private string $file,
        private array $allowedCommands,
    ) {
        $this->load();
    }

    /** @return array<string, array> все инструменты, включая отключённые */
    public function all(): array
    {
        return $this->tools;
    }

    public function get(string $name): ?array
    {
        return $this->tools[$name] ?? null;
    }

    public static function isEnabled(array $tool): bool
    {
        return empty($tool['disabled']);
    }

    /** @return string[] имена активных инструментов */
    public function names(): array
    {
        return array_keys(array_filter($this->tools, [self::class, 'isEnabled']));
    }

    /** Включить/выключить. false — такого инструмента нет */
    public function setEnabled(string $name, bool $enabled): bool
    {
        if (!isset($this->tools[$name])) {
            return false;
        }
        $this->tools[$name]['disabled'] = $enabled ? 0 : 1;
        $this->persist();
        return true;
    }

    public function allowedCommands(): array
    {
        return $this->allowedCommands;
    }

    /**
     * Добавить или заменить инструмент. $oldName — при переименовании.
     * @throws \InvalidArgumentException если инструмент некорректен
     */
    public function save(array $tool, ?string $oldName = null): void
    {
        $errors = $this->validate($tool, $oldName);
        if ($errors !== []) {
            throw new \InvalidArgumentException(implode("\n", $errors));
        }
        if ($oldName !== null && $oldName !== $tool['name']) {
            unset($this->tools[$oldName]);
        }
        $this->tools[$tool['name']] = $tool;
        $this->persist();
    }

    public function remove(string $name): bool
    {
        if (!isset($this->tools[$name])) {
            return false;
        }
        unset($this->tools[$name]);
        $this->persist();
        return true;
    }

    /** @return string[] список ошибок (пустой — всё в порядке) */
    public function validate(array $tool, ?string $oldName = null): array
    {
        $errors = [];
        $name = $tool['name'] ?? '';
        if (!preg_match('/^[a-z][a-z0-9_]{1,40}$/', $name)) {
            $errors[] = "Имя «{$name}»: только латиница в нижнем регистре, цифры и _, от 2 символов";
        } elseif ($name !== $oldName && isset($this->tools[$name])) {
            $errors[] = "Инструмент «{$name}» уже есть";
        }
        if (trim((string) ($tool['description'] ?? '')) === '') {
            $errors[] = 'Нужно описание — по нему модель выбирает инструмент';
        }
        if (!in_array($tool['disabled'] ?? 0, [0, 1, true, false], true)) {
            $errors[] = 'disabled: 0 или 1';
        }

        if (isset($tool['handler'])) {
            if (!in_array($tool['handler'], self::HANDLERS, true)) {
                $errors[] = "Неизвестный обработчик «{$tool['handler']}». Есть: " . implode(', ', self::HANDLERS);
            }
            if (isset($tool['command'])) {
                $errors[] = 'Нужно что-то одно: command или handler';
            }
            return [...$errors, ...$this->validateParams($tool['params'] ?? [], null), ...$this->validateLimits($tool)];
        }

        $command = $tool['command'] ?? [];
        if (!is_array($command) || $command === []) {
            $errors[] = 'Пустая команда';
            return $errors;
        }
        if (!in_array($command[0], $this->allowedCommands, true)) {
            $errors[] = "Программа «{$command[0]}» не в списке разрешённых: " . implode(', ', $this->allowedCommands)
                . ' (config.php → allowed_commands)';
        }

        $params = $tool['params'] ?? [];
        foreach (self::placeholders($command) as $p) {
            if (!isset($params[$p])) {
                $errors[] = "В команде есть {{$p}}, но нет параметра «{$p}»";
            }
        }
        return [...$errors, ...$this->validateParams($params, $command), ...$this->validateLimits($tool)];
    }

    /** @param string[]|null $command null — у обработчика нет команды, проверять использование не нужно */
    private function validateParams(array $params, ?array $command): array
    {
        $errors = [];
        foreach ($params as $p => $def) {
            if (!in_array($def['type'] ?? '', self::TYPES, true)) {
                $errors[] = "Параметр «{$p}»: тип должен быть " . implode('|', self::TYPES);
            }
            if ($command !== null && !in_array('{' . $p . '}', $command, true)) {
                $errors[] = "Параметр «{$p}» не используется в команде";
            }
        }
        return $errors;
    }

    private function validateLimits(array $tool): array
    {
        if ((int) ($tool['max_output_chars'] ?? self::DEFAULT_MAX_OUTPUT) < 100) {
            return ['max_output_chars должен быть не меньше 100'];
        }
        return [];
    }

    /** Описание активных инструментов для поля tools в запросе к модели */
    public function apiTools(): array
    {
        $result = [];
        foreach (array_filter($this->tools, [self::class, 'isEnabled']) as $tool) {
            $properties = [];
            $required = [];
            foreach ($tool['params'] ?? [] as $p => $def) {
                $description = (string) ($def['description'] ?? '');
                if (isset($def['default'])) {
                    $description .= " (по умолчанию: {$def['default']})";
                }
                $properties[$p] = [
                    'type'        => ($def['type'] ?? 'string') === 'integer' ? 'integer' : 'string',
                    'description' => $description,
                ];
                if (!empty($def['required'])) {
                    $required[] = $p;
                }
            }
            $result[] = [
                'type'     => 'function',
                'function' => [
                    'name'        => $tool['name'],
                    'description' => $tool['description'],
                    'parameters'  => [
                        'type'       => 'object',
                        'properties' => (object) $properties,
                        'required'   => $required,
                    ],
                ],
            ];
        }
        return $result;
    }

    /** @return string[] имена параметров из элементов вида "{name}" */
    public static function placeholders(array $command): array
    {
        $names = [];
        foreach ($command as $arg) {
            if (preg_match('/^\{([a-z][a-z0-9_]*)\}$/', (string) $arg, $m)) {
                $names[] = $m[1];
            }
        }
        return array_values(array_unique($names));
    }

    private function load(): void
    {
        if (!is_file($this->file)) {
            throw new \RuntimeException("Нет файла инструментов: {$this->file}");
        }
        $data = json_decode((string) file_get_contents($this->file), true);
        if (!is_array($data) || !is_array($data['tools'] ?? null)) {
            throw new \RuntimeException("{$this->file}: ожидается JSON вида {\"tools\": [...]}");
        }
        foreach ($data['tools'] as $tool) {
            $errors = $this->validate($tool);
            if ($errors !== []) {
                throw new \RuntimeException("{$this->file}, инструмент «" . ($tool['name'] ?? '?') . "»:\n" . implode("\n", $errors));
            }
            $this->tools[$tool['name']] = $tool;
        }
    }

    private function persist(): void
    {
        $json = json_encode(
            ['tools' => array_values($this->tools)],
            JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR,
        );
        $tmp = $this->file . '.tmp';
        file_put_contents($tmp, $json . "\n");
        rename($tmp, $this->file);
    }
}
