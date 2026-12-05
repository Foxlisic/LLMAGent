// @ts-check
// Предварительный обзор проекта без модели: файлы и языки, дерево верхних папок, файлы сборки и зависимостей
// (с началом содержимого), кандидаты в точки входа, роутинг и слои (контроллеры, модели, сервисы).
// Это подсказка модели, с чего начать: дальше она смотрит файлы сама инструментами.
import fs from 'node:fs';
import path from 'node:path';

/** Не заходим: зависимости, сборка, служебные */
export const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', 'vendor', 'bower_components', 'dist', 'build',
    'out', 'target', 'coverage', '.idea', '.vscode', '__pycache__', '.venv', 'venv', '.tox', '.next', '.nuxt',
    '.cache', '.gradle', '.terraform', 'storage', 'tmp', 'log', 'logs']);

const MAX_FILES = 20000;

/** Расширение → язык */
const LANGS = {
    '.php': 'PHP', '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.jsx': 'JavaScript (JSX)',
    '.ts': 'TypeScript', '.tsx': 'TypeScript (TSX)', '.py': 'Python', '.rb': 'Ruby', '.go': 'Go', '.rs': 'Rust',
    '.java': 'Java', '.kt': 'Kotlin', '.scala': 'Scala', '.cs': 'C#', '.cpp': 'C++', '.cc': 'C++', '.hpp': 'C++',
    '.c': 'C', '.h': 'C/C++ (заголовки)', '.swift': 'Swift', '.m': 'Objective-C', '.dart': 'Dart', '.lua': 'Lua',
    '.pl': 'Perl', '.sh': 'Shell', '.bash': 'Shell', '.ps1': 'PowerShell', '.sql': 'SQL', '.vue': 'Vue',
    '.svelte': 'Svelte', '.html': 'HTML', '.twig': 'Twig', '.blade.php': 'Blade', '.css': 'CSS', '.scss': 'SCSS',
    '.less': 'LESS', '.bas': 'BASIC', '.ex': 'Elixir', '.exs': 'Elixir', '.erl': 'Erlang', '.clj': 'Clojure',
    '.hs': 'Haskell', '.r': 'R', '.jl': 'Julia', '.zig': 'Zig', '.nim': 'Nim',
};

/** Файлы сборки, зависимостей, запуска — показываем начало */
const MANIFESTS = ['README.md', 'README', 'readme.md', 'package.json', 'composer.json', 'go.mod', 'Cargo.toml',
    'pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile', 'Gemfile', 'pom.xml', 'build.gradle',
    'build.gradle.kts', 'Makefile', 'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml',
    'tsconfig.json', 'webpack.config.js', 'vite.config.js', 'vite.config.ts', 'artisan', 'manage.py', '.env.example',
    'CMakeLists.txt', 'mix.exs', 'deno.json'];

/** Точки входа по имени и месту */
const ENTRY_RE = [
    /^(index|main|app|server|cli|run|start|bootstrap)\.[a-z]+$/i,
    /^(public|web|www|htdocs|cmd|bin|cli|src)\/(index|main|app|server|cli)\.[a-z]+$/i,
    /^cmd\/[^/]+\/main\.go$/,
    /^bin\/[^/]+$/,
    /^(artisan|manage\.py|wsgi\.py|asgi\.py|yii|console|think)$/,
    /^src\/main\/java\/.+\/[A-Z][A-Za-z]*Application\.java$/,
];

/** Роутинг */
const ROUTE_RE = /(^|\/)(routes?|router|routing|urls)(\/|\.[a-z]+$)|(router|routes|routing|urls)\.[a-z]+$/i;

/** Слои: папки */
const LAYERS = ['controllers', 'controller', 'models', 'model', 'services', 'service', 'handlers', 'handler',
    'views', 'view', 'middleware', 'middlewares', 'repositories', 'repository', 'entities', 'entity', 'components',
    'commands', 'command', 'jobs', 'listeners', 'events', 'migrations', 'api', 'modules', 'actions', 'domain'];

/**
 * @typedef {{
 *   root: string, name: string, files: number, truncated: boolean,
 *   languages: {name: string, files: number}[],
 *   tree: string[],
 *   manifests: {path: string, head: string}[],
 *   entries: string[], routes: string[], layers: {path: string, files: number}[],
 * }} ProjectFacts
 */

/**
 * @param {string} root
 * @returns {ProjectFacts}
 */
export function scanProject(root) {
    /** @type {string[]} */
    const files = [];
    /** @type {Map<string, number>} папка → файлов (вглубь) */
    const dirFiles = new Map();
    let truncated = false;

    /** @param {string} rel */
    const walk = (rel) => {
        if (files.length >= MAX_FILES) {
            truncated = true;
            return;
        }
        let entries;
        try {
            entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
            const p = rel === '' ? e.name : `${rel}/${e.name}`;
            if (e.isDirectory()) {
                if (SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github')) continue;
                walk(p);
            } else if (e.isFile()) {
                if (files.length >= MAX_FILES) {
                    truncated = true;
                    return;
                }
                files.push(p);
                const parts = p.split('/');
                for (let i = 1; i < parts.length; i++) {
                    const d = parts.slice(0, i).join('/');
                    dirFiles.set(d, (dirFiles.get(d) ?? 0) + 1);
                }
            }
        }
    };
    walk('');

    /** @type {Map<string, number>} */
    const langs = new Map();
    for (const f of files) {
        const lower = f.toLowerCase();
        const lang = lower.endsWith('.blade.php') ? 'Blade' : LANGS[/** @type {keyof typeof LANGS} */ (path.extname(lower))];
        if (lang) langs.set(lang, (langs.get(lang) ?? 0) + 1);
    }

    // дерево: папки двух верхних уровней с числом файлов, файлы корня
    const tree = [];
    for (const f of files.filter((x) => !x.includes('/'))) tree.push(f);
    const top = [...dirFiles.keys()].filter((d) => d.split('/').length <= 2).sort();
    for (const d of top) tree.push(`${'  '.repeat(d.split('/').length - 1)}${d.split('/').pop()}/ (${dirFiles.get(d)})`);

    const manifests = [];
    for (const f of files) {
        const base = path.basename(f);
        if (f.split('/').length <= 2 && MANIFESTS.includes(base)) {
            manifests.push({ path: f, head: head(path.join(root, f), base.toLowerCase().startsWith('readme') ? 40 : 60) });
        }
        if (manifests.length >= 12) break;
    }

    const entries = files.filter((f) => ENTRY_RE.some((re) => re.test(f))).slice(0, 30);
    const routes = files.filter((f) => ROUTE_RE.test(f)).slice(0, 30);
    const layers = [...dirFiles.entries()]
        .filter(([d]) => LAYERS.includes(path.basename(d).toLowerCase()))
        .slice(0, 30)
        .map(([d, n]) => ({ path: d, files: n }));

    return {
        root, name: path.basename(path.resolve(root)), files: files.length, truncated,
        languages: [...langs.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, files: n })),
        tree: tree.slice(0, 150), manifests, entries, routes, layers,
    };
}

/**
 * Обзор текстом — в вопрос модели (до ~14 000 символов)
 * @param {ProjectFacts} f
 */
export function factsText(f) {
    const lines = [
        `Проект: ${f.name}`,
        `Файлов: ${f.files}${f.truncated ? ' (обход остановлен — проект большой)' : ''}; пропущены: ${[...SKIP_DIRS].join(', ')}`,
        `Языки (по числу файлов): ${f.languages.map((l) => `${l.name} ${l.files}`).join(', ') || '—'}`,
        '',
        'Дерево (файлы корня, папки двух уровней с числом файлов):',
        ...f.tree.map((t) => `  ${t}`),
        '',
        `Кандидаты в точки входа: ${f.entries.join(', ') || '—'}`,
        `Похоже на роутинг: ${f.routes.join(', ') || '—'}`,
        `Слои: ${f.layers.map((l) => `${l.path} (${l.files})`).join(', ') || '—'}`,
    ];
    for (const m of f.manifests) lines.push('', `--- ${m.path} (начало) ---`, m.head);
    const text = lines.join('\n');
    return text.length > 14000 ? text.slice(0, 14000) + '\n…(обрезано)' : text;
}

/**
 * @param {string} file
 * @param {number} lines
 */
function head(file, lines) {
    try {
        const text = fs.readFileSync(file, 'utf8');
        const out = text.split('\n').slice(0, lines).join('\n');
        return out.length > 3000 ? out.slice(0, 3000) + '\n…' : out;
    } catch {
        return '';
    }
}
