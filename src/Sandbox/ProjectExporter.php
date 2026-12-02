<?php

declare(strict_types=1);

namespace LocAI\Sandbox;

/**
 * Перенос файлов из песочницы в исходный проект: только добавление и замена, без удаления.
 *
 * Изоляция:
 *  - пути нормализуются, «..» и абсолютные пути запрещены — запись только внутри корня проекта;
 *  - запись через симлинки запрещена (ни папки, ни файл назначения не могут быть симлинком);
 *  - из песочницы берутся только обычные файлы (симлинки и спецфайлы пропускаются);
 *  - лимиты на число файлов и общий объём; пути и лимиты проверяются ДО записи;
 *  - запись атомарная (временный файл + rename), права заменяемого файла сохраняются.
 */
final class ProjectExporter
{
    private string $root;

    public function __construct(
        private SandboxManager $manager,
        string $projectRoot,
    ) {
        $real = realpath($projectRoot);
        if ($real === false || !is_dir($real)) {
            throw new SandboxException("Папка проекта не найдена: {$projectRoot}");
        }
        $this->root = $real;
    }

    /**
     * @param string $src файл или папка в песочнице (относительно workspace)
     * @param string|null $dest куда в проекте (относительно корня); null — тот же путь
     * @return array{added: string[], replaced: string[], unchanged: string[], bytes: int, excluded: string[]}
     */
    public function export(string $id, string $src, ?string $dest): array
    {
        $info = $this->manager->describe($id) ?? throw new SandboxException("Песочницы {$id} нет");
        $profile = $this->manager->profile($info['profile']);
        $maxFiles = (int) ($profile['export_max_files'] ?? 300);
        $maxBytes = (int) ($profile['export_max_bytes'] ?? 10_485_760);
        $exclude = $profile['export_exclude'] ?? ['.git', 'node_modules', 'vendor'];

        $src = self::normalize(self::stripWorkspace($src, $info['workspace']), 'путь в песочнице');
        $dest = $dest === null || trim($dest) === '' ? $src : self::normalize($dest, 'путь в проекте');

        $files = $this->manager->listFiles($id, $src, $exclude);
        if ($files === []) {
            throw new SandboxException("В {$src} нет файлов для переноса (исключаются: " . implode(', ', $exclude) . ')');
        }
        if (count($files) > $maxFiles) {
            throw new SandboxException(sprintf('Слишком много файлов: %d (лимит %d) — перенеси папку поуже', count($files), $maxFiles));
        }
        $total = array_sum(array_column($files, 'size'));
        if ($total > $maxBytes) {
            throw new SandboxException(sprintf('Слишком большой объём: %d байт (лимит %d)', $total, $maxBytes));
        }

        // План: куда пишется каждый файл. Все проверки путей — до первой записи
        $plan = [];
        foreach ($files as $f) {
            $target = self::targetPath($src, $dest, $f['path']);
            $this->checkTarget($target);
            $plan[$f['path']] = $target;
        }

        $result = ['added' => [], 'replaced' => [], 'unchanged' => [], 'bytes' => 0, 'excluded' => $exclude];
        foreach ($plan as $from => $to) {
            $content = $this->manager->readFile($id, $from, $maxBytes + 1);
            $status = $this->write($to, $content);
            $result[$status][] = $to;
            if ($status !== 'unchanged') {
                $result['bytes'] += strlen($content);
            }
        }
        return $result;
    }

    /** Путь назначения файла $file (из песочницы) при переносе $src → $dest */
    private static function targetPath(string $src, string $dest, string $file): string
    {
        if ($src === '.') {
            $rel = $file;
        } elseif ($file === $src) {
            return $dest; // перенос одного файла
        } else {
            $rel = substr($file, strlen($src) + 1);
        }
        return $dest === '.' ? $rel : $dest . '/' . $rel;
    }

    /** Проверка, что запись в $rel останется внутри проекта и не пойдёт через симлинк */
    private function checkTarget(string $rel): void
    {
        self::normalize($rel, 'путь в проекте');
        $cur = $this->root;
        $parts = explode('/', $rel);
        $file = array_pop($parts);
        foreach ($parts as $part) {
            $cur .= '/' . $part;
            if (is_link($cur)) {
                throw new SandboxException("Папка {$part} в пути {$rel} — симлинк, запись через него запрещена");
            }
            if (file_exists($cur) && !is_dir($cur)) {
                throw new SandboxException("В проекте {$part} — файл, а нужна папка (путь {$rel})");
            }
        }
        $target = $cur . '/' . $file;
        if (is_link($target)) {
            throw new SandboxException("{$rel} в проекте — симлинк, заменять его нельзя");
        }
        if (is_dir($target)) {
            throw new SandboxException("{$rel} в проекте — папка, а переносится файл");
        }
    }

    /** @return string added|replaced|unchanged */
    private function write(string $rel, string $content): string
    {
        $this->checkTarget($rel); // ещё раз прямо перед записью
        $target = $this->root . '/' . $rel;
        $dir = dirname($target);
        if (!is_dir($dir) && !mkdir($dir, 0775, true) && !is_dir($dir)) {
            throw new SandboxException("Не удалось создать папку для {$rel}");
        }

        $exists = is_file($target);
        if ($exists && sha1_file($target) === sha1($content)) {
            return 'unchanged';
        }

        $tmp = $target . '.locai-' . bin2hex(random_bytes(4)) . '.tmp';
        if (file_put_contents($tmp, $content) === false) {
            throw new SandboxException("Не удалось записать {$rel}");
        }
        if ($exists) {
            @chmod($tmp, fileperms($target) & 0777);
        }
        if (!rename($tmp, $target)) {
            @unlink($tmp);
            throw new SandboxException("Не удалось заменить {$rel}");
        }
        return $exists ? 'replaced' : 'added';
    }

    /** /tmp/workspace/x → x (модель может указать абсолютный путь внутри контейнера) */
    private static function stripWorkspace(string $path, string $workspace): string
    {
        $path = trim($path);
        $ws = rtrim($workspace, '/');
        if ($path === $ws) {
            return '.';
        }
        if (str_starts_with($path, $ws . '/')) {
            return substr($path, strlen($ws) + 1);
        }
        if (str_starts_with($path, '/')) {
            throw new SandboxException("Переносить можно только из {$ws}: {$path}");
        }
        return $path;
    }

    /** a/./b// → a/b; «..», абсолютные пути и нулевые байты запрещены; '' → '.' */
    private static function normalize(string $path, string $what): string
    {
        $path = trim($path);
        if (str_starts_with($path, '/') || str_contains($path, "\0") || str_contains($path, '\\')) {
            throw new SandboxException("Недопустимый {$what}: {$path}");
        }
        $parts = [];
        foreach (explode('/', $path) as $part) {
            if ($part === '' || $part === '.') {
                continue;
            }
            if ($part === '..') {
                throw new SandboxException("Недопустимый {$what} (выход за пределы через ..): {$path}");
            }
            $parts[] = $part;
        }
        return $parts === [] ? '.' : implode('/', $parts);
    }
}
