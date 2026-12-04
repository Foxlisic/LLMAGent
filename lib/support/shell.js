// @ts-check

/**
 * escapeshellarg() из PHP: строка в одинарных кавычках для sh.
 * @param {string} s
 */
export function escapeShellArg(s) {
    return "'" + s.replaceAll("'", "'\\''") + "'";
}
