"use strict";
/**
 * Keep a machine-local file out of `git status` without touching any tracked
 * file: append an anchored entry to the enclosing repo's `info/exclude` (#5551).
 *
 * Used for files GSD writes under `.planning/` that are per-machine state, not
 * project content (the milestone claim). A copy that is already tracked is left
 * alone — an exclude entry never untracks, and migrating it is the user's call.
 *
 * Best-effort by contract: never throws. Ignoring is optional, so no failure
 * here (no git, read-only `.git`, odd path) may perturb the caller.
 *
 * #7891: nothing is written through a bare repository found from the folder: a clone
 * can plant one and link its `info/exclude` to any file. A link the user makes in a
 * normal repository stays in use (a clone cannot carry `.git/` contents).
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.NO_PLANTED_REPOSITORY = void 0;
exports.gitIgnoreState = gitIgnoreState;
exports.isIgnoredByGit = isIgnoredByGit;
exports.isInRepository = isInRepository;
exports.excludeFromGit = excludeFromGit;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const security_cjs_1 = require("./security.cjs");
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const text_lines_cjs_1 = require("./text-lines.cjs");
/** Refuse a bare repository that git finds from the folder. git 2.38 and later read this. */
exports.NO_PLANTED_REPOSITORY = ['-c', 'safe.bareRepository=explicit'];
/** Escape gitignore metacharacters so a directory or file name matches literally. */
function escapeGitignore(s) {
    return s.replace(/[\\*?[]/g, '\\$&');
}
/**
 * git's answer on `<dir>/<filename>`, by every rule it reads. A tracked file is
 * `not-ignored`. `no-answer` covers no repository, a git failure and no git.
 * git 2.38 and later only: an older git answers from a planted bare `dir`.
 */
function gitIgnoreState(dir, filename) {
    try {
        const { exitCode } = (0, shell_command_projection_cjs_1.execGit)([...exports.NO_PLANTED_REPOSITORY, 'check-ignore', '-q', '--', filename], { cwd: dir });
        if (exitCode === 0)
            return 'ignored';
        return exitCode === 1 ? 'not-ignored' : 'no-answer';
    }
    catch {
        return 'no-answer';
    }
}
/**
 * Whether git ignores `<dir>/<filename>`, by every rule it reads: a later pattern can take back what
 * `excludeFromGit` wrote, and an entry left behind can hide a path it was not written for (#7521).
 * False when git cannot answer.
 */
function isIgnoredByGit(dir, filename) {
    return gitIgnoreState(dir, filename) === 'ignored';
}
/**
 * Whether a `.git` entry is in `dir` or above its real folder. It reads the file
 * system only, so a git that fails does not look like a folder with no repository
 * (git gives exit 128 for both, and its message depends on the locale).
 */
function isInRepository(dir) {
    let current;
    try {
        current = node_fs_1.default.realpathSync(dir);
    }
    catch {
        return true; // unknown: the caller must not treat the folder as free of git
    }
    for (;;) {
        if (node_fs_1.default.existsSync(node_path_1.default.join(current, '.git')))
            return true;
        const parent = node_path_1.default.dirname(current);
        if (parent === current)
            return false;
        current = parent;
    }
}
/**
 * Exclude `<dir>/<filename>` from git via the repo-local `info/exclude`.
 * `dir` must already exist (it is the spawn cwd). Returns whether the entry is in place.
 */
function excludeFromGit(dir, filename) {
    try {
        // gitignore cannot express a line break in a pattern (what follows it would be a second pattern),
        // and git's line output could not be split.
        if (/[\r\n]/.test(dir) || /[\r\n]/.test(filename))
            return false;
        // #7891: git answers relative to the real folder. Through a linked `dir`, a `../` in that
        // answer would resolve against the link's parent, which is another folder.
        const realDir = node_fs_1.default.realpathSync(dir);
        // The prefix goes last: stdout is trimmed, and a non-empty prefix ends in `/`, so only an
        // empty prefix (dir is the git root) loses its line; a leading space survives.
        const revParse = (0, shell_command_projection_cjs_1.execGit)([...exports.NO_PLANTED_REPOSITORY, 'rev-parse', '--is-bare-repository', '--git-dir', '--git-path', 'info/exclude', '--show-prefix'], { cwd: dir });
        const [bare, gitDir, excludeRel, prefix = ''] = (0, text_lines_cjs_1.splitLines)(String(revParse.stdout));
        // Three checks on a planted repository: the option above refuses any bare one found from `dir`
        // (git 2.38 and later); the bare answer covers `core.bare=true` on an older git; a git folder
        // that is `dir` or a folder above it covers `core.bare=false` there.
        if (revParse.exitCode !== 0 || bare !== 'false' || !gitDir || !excludeRel)
            return false;
        // Both in the long form: git can answer with another name form of Windows than `dir` has.
        if ((0, security_cjs_1.isContainedIn)((0, security_cjs_1.realPathOf)(dir), (0, security_cjs_1.realPathOf)(node_path_1.default.resolve(realDir, gitDir))))
            return false;
        const exclude = node_path_1.default.resolve(realDir, excludeRel);
        // git drops a trailing space unless it is escaped.
        const name = escapeGitignore(filename).replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length));
        const entry = `/${escapeGitignore(prefix)}${name}`;
        const existing = node_fs_1.default.existsSync(exclude) ? node_fs_1.default.readFileSync(exclude, 'utf8') : '';
        if ((0, text_lines_cjs_1.splitLines)(existing).includes(entry))
            return true;
        (0, shell_command_projection_cjs_1.platformEnsureDir)(node_path_1.default.dirname(exclude));
        (0, shell_command_projection_cjs_1.platformAppendSync)(exclude, (existing && !existing.endsWith('\n') ? '\n' : '') + entry + '\n');
        return true;
    }
    catch {
        // advisory: see the module header.
        return false;
    }
}
