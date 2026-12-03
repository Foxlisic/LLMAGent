<?php
// Общие настройки агента.
// Модели (адреса, ключи, параметры) — в storage/llm.json, выбранная — в storage/config.json.
// Переменные LOCAI_BASE_URL / LOCAI_MODEL / LOCAI_API_KEY переопределяют поля выбранной модели.

return [
    'llm_file'        => __DIR__ . '/storage/llm.json',
    'config_file'     => __DIR__ . '/storage/config.json',

    // Таймауты по умолчанию, секунды (модель в llm.json может задать свои timeout/connect_timeout).
    // Генерация на MoE с выгрузкой в RAM бывает долгой.
    'connect_timeout' => 5,
    'timeout'         => 600,

    // Контекст: окно модели по умолчанию (context_tokens в llm.json важнее)
    // и доля, после которой инструменты больше не вызываются
    'context_tokens'  => 128000,
    'context_fill'    => 0.8,

    // SOCKS5-прокси для запросов к модели по умолчанию: 'socks5h://[user:pass@]host:port' или
    // 'host:port'; '' — работать напрямую. Модель в llm.json может задать свой proxy,
    // LOCAI_PROXY переопределяет оба.
    'proxy'           => '',

    // Инструменты
    'tools_file'       => __DIR__ . '/storage/tool.json',
    // Корень, внутри которого инструменты видят файлы (по умолчанию — текущая папка; или --root=...)
    'tools_root'       => getenv('LOCAI_TOOLS_ROOT') ?: getcwd(),
    'tool_timeout'     => 20,   // секунд на один вызов
    'max_tool_steps'   => 64,   // раундов вызовов на один вопрос (песочнице нужно больше шагов)
    // Сжатие контекста: результаты инструментов длиннее этого (символов) видны модели один шаг,
    // затем убираются из истории (модель сохраняет нужное через note). 0 — не сжимать
    'compact_tool_chars' => 2000,
    // Сворачивание диалога: когда контекст больше chat_fold_at от лимита (context_tokens × context_fill),
    // ранние ходы партией заменяются сводкой, пока не останется около chat_fold_to.
    // chat_keep_turns последних ходов (с текущим) не сворачиваются. chat_fold_llm — итог сводки пишет
    // модель (один запрос на партию); false — только заметки и ход по номерам #N. chat_fold_at 0 — выключено.
    'chat_fold_at'     => 0.6,
    'chat_fold_to'     => 0.3,
    'chat_keep_turns'  => 2,
    'chat_fold_llm'    => true,
    // Программы, которые можно объявлять инструментами. Только чтение — записи пока не даём
    'allowed_commands' => ['rg', 'cat', 'head', 'tail', 'wc', 'ls', 'file'],

    // Память проекта: MEMORY.md в корне дописывается к системному промпту при старте агента
    'memory_file'      => 'MEMORY.md',
    'memory_max_bytes' => 32768,   // байт в системном промпте; 0 — не подгружать память
    // Что модель может править инструментом memory_update (только в корне проекта)
    'memory_edit_files' => ['MEMORY.md', 'ISSUE.md', 'JOURNAL.md', 'INTERNALS.md'],

    // Песочницы в Docker: правила — в storage/docker.json, compose-файлы запущенных — в sandbox_dir
    'docker_file'      => __DIR__ . '/storage/docker.json',
    'sandbox_dir'      => __DIR__ . '/storage/sandboxes',

    // Тесты: php bin/chat.php test
    'tests_file'       => __DIR__ . '/storage/tests.json',
    'test_results_dir' => __DIR__ . '/storage/test-results',
    // Конвертация документов (pandoc_convert): php bin/chat.php pandoc check
    // mode: docker — одноразовый контейнер из образа песочницы (docker.json, профиль по умолчанию;
    //       проект только на чтение, без сети), собрать: make sandbox-build;
    //       host — pandoc из PATH хоста (менее изолировано, для машин без Docker).
    // css — файл стилей для PDF/HTML; pdf_engine — движок PDF ('' — движок по умолчанию у pandoc)
    'pandoc' => [
        'mode'       => 'docker',
        'bin'        => 'pandoc',
        'css'        => __DIR__ . '/storage/pandoc.css',
        'pdf_engine' => 'weasyprint',
        'timeout'    => 60,
        'max_files'  => 10,
    ],
];
