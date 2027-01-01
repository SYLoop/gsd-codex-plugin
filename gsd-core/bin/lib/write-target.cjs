"use strict";
/**
 * The one decision on a place that a `gsd_run` call writes to (#7875, ADR-7874 D7).
 *
 * The installer allows `gsd_run` without a permission prompt, so a model that a hostile text misleads
 * can call each of its verbs with each argument. A verb that takes the place it writes to from the
 * caller, or from the project config, asks this module first. `gsd_exec` has no allow rule and no
 * guard: it writes any path.
 *
 * `decideWriteTarget` is the decision; it takes the file system as a value. The guard below it holds
 * the call of this process.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.decideWriteTarget = decideWriteTarget;
exports.isWriteGuarded = isWriteGuarded;
exports.callAdvice = callAdvice;
exports.assertWriteAllowed = assertWriteAllowed;
exports.guardedPlaceReason = guardedPlaceReason;
exports.isRestoreBarred = isRestoreBarred;
exports.namesGitEntry = namesGitEntry;
exports.decideWrittenPath = decideWrittenPath;
exports.setWriteGuard = setWriteGuard;
exports.checkWriteTargets = checkWriteTargets;
exports.writeTargetsAllowed = writeTargetsAllowed;
const node_fs_1 = __importDefault(require("node:fs"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: io.cjs is an export= module; goes when it has named exports
const io = require("./io.cjs");
const { error, ERROR_REASON, printableArg } = io;
const security_cjs_1 = require("./security.cjs");
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const runtime_homes_cjs_1 = require("./runtime-homes.cjs");
const runtime_name_policy_cjs_1 = require("./runtime-name-policy.cjs");
const STANDARD_STREAMS = new Set(['/dev/stdout', '/dev/stderr', '/dev/null']);
const WINDOWS_NUL = /^(\\\\\.\\)?nul$/i;
const SETTINGS_NAMES = new Set(['settings.json', 'settings.local.json', 'managed-settings.json']);
// A runtime loads code from these too. The registry declares the folders that the installer fills.
const CODE_FOLDERS = ['hooks', 'plugins', 'extensions', 'gsd-core', 'scripts'];
// The registry declares no MCP server file, and a runtime starts the programs that one in its folder names.
const MCP_NAMES = ['mcp.json', '.mcp.json', 'mcp_config.json', 'mcp-config.json'];
// Hermes names its MCP servers in this file, directly in its folder.
const DIRECT_SETTINGS_NAME = 'config.yaml';
const PROFILE_FILE = ['gsd-core', 'USER-PROFILE.md'];
const SNAPSHOT_FILE = '.last-build-snapshot.json';
const PROJECT_MANIFESTS = [
    'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
    'Gemfile', 'composer.json',
];
const REFUSED = (reason) => ({ ok: false, reason });
const ALLOWED = { ok: true };
/** The comparisons of one environment: Windows paths do not differ by case. */
function comparisons(env) {
    const fold = (p) => (env.pathImpl.sep === '\\' ? p.toLowerCase() : p);
    const within = (target, root) => (0, security_cjs_1.isContainedIn)(fold(target), fold(root), env.pathImpl);
    const same = (a, b) => fold(a) === fold(b);
    const real = (dirs) => dirs.map((d) => env.resolve(d)).filter((d) => d !== null);
    return { fold, within, same, real };
}
/** The parts of a resolved path, lower case, as Windows reads them: trailing dots and spaces dropped. */
function partsOf(resolved, pathImpl) {
    return resolved.slice(pathImpl.parse(resolved).root.length).split(pathImpl.sep).filter(Boolean)
        .map((part) => part.toLowerCase().replace(/(?<![. ])[. ]+$/, ''));
}
const importRoot = (dir, pathImpl) => (pathImpl.basename(dir) === '.gsd' ? pathImpl.dirname(dir) : dir);
let settingsNames = null;
/** The settings files and program folders of each runtime, derived from what the registry declares. */
function runtimeSettingsNames() {
    if (settingsNames !== null)
        return settingsNames;
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: loaded on the first guarded write only; stays while it is lazy
    const { runtimes } = require('./capability-registry.cjs');
    const inFolder = new Set([...SETTINGS_NAMES, ...MCP_NAMES]);
    // `.mcp.json` is the MCP server file of a project.
    const inRoot = new Set(['.mcp.json']);
    const folders = new Set(CODE_FOLDERS);
    for (const { runtime = {} } of Object.values(runtimes)) {
        const surfaces = [runtime.hooksSurface ?? '', runtime.installSurface ?? ''];
        if (surfaces.some((s) => s.endsWith('-hooks-json')))
            inFolder.add('hooks.json');
        if (surfaces.some((s) => s.endsWith('-toml')))
            inFolder.add('config.toml');
        for (const { destSubpath } of Object.values(runtime.artifactLayout ?? {}).flatMap((entries) => entries ?? [])) {
            folders.add(destSubpath.split('/')[0].toLowerCase());
        }
        if (runtime.hostBehaviors?.sharedHooksDirName)
            folders.add(runtime.hostBehaviors.sharedHooksDirName.toLowerCase());
        if (runtime.permissionWriter) {
            for (const name of [`${runtime.permissionWriter}.json`, `${runtime.permissionWriter}.jsonc`]) {
                inFolder.add(name);
                inRoot.add(name);
            }
        }
    }
    settingsNames = { inFolder, inRoot, folders };
    return settingsNames;
}
/** A place that no kind opens: a `.git` folder, a runtime settings file, or a runtime's program folders. */
function protectedReason(resolved, env) {
    const parts = partsOf(resolved, env.pathImpl);
    if (parts.some((part) => part === '.git' || part === 'git~1'))
        return 'git_folder';
    if (env.pathImpl.sep === '\\' && parts.some((part) => part.includes(':')))
        return 'stream_name';
    const base = parts[parts.length - 1] ?? '';
    if (base === '.claude.json')
        return 'settings_file';
    // `.vscode` is no configuration folder of the registry, but VS Code starts the servers of this file.
    if (base === 'mcp.json' && parts[parts.length - 2] === '.vscode')
        return 'settings_file';
    const { real, same } = comparisons(env);
    const settings = runtimeSettingsNames();
    const parent = env.pathImpl.dirname(resolved);
    if (settings.inRoot.has(base) && real(env.roots).some((root) => same(parent, root)))
        return 'settings_file';
    const globals = real(env.globalConfigDirs).map((d) => partsOf(d, env.pathImpl));
    // `.clinerules` is no configuration folder, but Cline starts the programs in its `hooks` folder.
    const names = new Set([...configNames(env), '.clinerules']);
    // The index of each part that follows a configuration folder.
    const inside = parts.flatMap((part, i) => (names.has(part) ? [i + 1] : []));
    for (const dir of globals) {
        if (dir.length < parts.length && dir.every((part, i) => part === parts[i]))
            inside.push(dir.length);
    }
    // Hermes keeps a whole configuration folder for each profile in `profiles/<name>`.
    inside.push(...inside.filter((i) => parts[i] === 'profiles').map((i) => i + 2));
    if (inside.length > 0 && settings.inFolder.has(base))
        return 'settings_file';
    if (base === DIRECT_SETTINGS_NAME && inside.includes(parts.length - 1))
        return 'settings_file';
    const isProfile = (i) => parts.slice(i).join('/') === PROFILE_FILE.join('/').toLowerCase();
    if (inside.some((i) => settings.folders.has(parts[i] ?? '') && !isProfile(i)))
        return 'runtime_folder';
    return null;
}
const configNames = (env) => new Set(env.configDirNames.map((n) => n.toLowerCase()).filter((n) => n.startsWith('.')));
/**
 * True for a path inside a configuration folder of a runtime. In a project only a folder below the
 * root counts, so that a checkout below `.claude/worktrees` is none when it is the root.
 */
function inConfigFolder(target, root, env) {
    const { within, real } = comparisons(env);
    const names = configNames(env);
    return partsOf(target, env.pathImpl).slice(partsOf(root, env.pathImpl).length, -1).some((part) => names.has(part))
        || real(env.globalConfigDirs).some((dir) => within(target, dir));
}
/** The parts of a folder without each `.claude/worktrees/<name>`, which is no configuration folder. */
function partsOutsideWorktrees(dir, pathImpl) {
    const parts = partsOf(dir, pathImpl);
    for (let i = 0; i + 2 < parts.length;) {
        if (parts[i] === '.claude' && parts[i + 1] === 'worktrees')
            parts.splice(i, 3);
        else
            i += 1;
    }
    return parts;
}
/**
 * True for a root that is, or is below, a configuration folder of a runtime. With a `.git` entry the
 * names from the checkout folder down count; `.github` as the name of the checkout folder itself is
 * the name of a normal repository. Without one, the names of the whole path count. Limit: a `.github`
 * submodule is a checkout of that name, so it is accepted.
 */
function isConfigRoot(root, env) {
    const names = configNames(env);
    const checkout = env.checkoutOf(root);
    const parts = partsOutsideWorktrees(root, env.pathImpl);
    if (!env.hasGitEntry(checkout))
        return parts.some((part) => names.has(part));
    const from = Math.max(partsOutsideWorktrees(checkout, env.pathImpl).length - 1, 0);
    return parts.slice(from).some((part, i) => names.has(part) && !(i === 0 && part === '.github'));
}
/** The configuration folders, resolved. One of a project counts only when it stays in that project. */
function configFolders(env) {
    const { within, same, real } = comparisons(env);
    const globals = real(env.globalConfigDirs);
    return env.configDirs.flatMap((dir) => {
        const resolved = env.resolve(dir);
        if (resolved === null)
            return [];
        const leaves = env.roots.some((root) => {
            const at = env.resolve(root);
            return within(dir, root) && (at === null || !within(resolved, at));
        });
        return leaves && !globals.some((global) => same(global, resolved)) ? [] : [resolved];
    });
}
/** A linked `.planning` of the index, in any case: a file system can take each case for the folder. */
const TRACKED_LINK = /^120000 [0-9a-f]+ \d\t\.planning$/im;
/** True when the place that a linked `.planning` leads to reads as a planning store. */
function readsAsStore(root, planning, env) {
    const { within, real } = comparisons(env);
    const holdsHome = real(env.homes).some((home) => within(home, planning));
    return env.hasPlanningMarker(planning) && !env.holdsProject(planning) && !holdsHome && !within(root, planning);
}
/** Why git speaks against a linked `.planning`, or null. */
function trackedRefusal(root, env) {
    const listed = env.planningIndex(root);
    if (listed === null)
        return env.hasGitEntry(root) ? 'git_silent' : null;
    return TRACKED_LINK.test(listed) ? 'linked_store' : null;
}
/**
 * The planning folder of a root, or null when a linked one is no planning store: it leads somewhere
 * that holds no planning, the project tracks the link, so that the repository chose the place, or git
 * cannot say whether it does.
 */
function planningOf(root, env) {
    const { within } = comparisons(env);
    const planning = env.resolve(env.pathImpl.join(root, '.planning'));
    if (planning === null)
        return null;
    if (within(planning, root))
        return planning;
    return readsAsStore(root, planning, env) && trackedRefusal(root, env) === null ? planning : null;
}
/** Why the linked `.planning` of a root, which holds `target`, is no store that GSD takes, or null. */
function storeRefusal(target, env) {
    const { within, real } = comparisons(env);
    for (const root of real(env.roots)) {
        const planning = env.resolve(env.pathImpl.join(root, '.planning'));
        if (planning !== null && within(target, planning) && planningOf(root, env) === null) {
            return (readsAsStore(root, planning, env) ? trackedRefusal(root, env) : null) ?? 'linked_store';
        }
    }
    return null;
}
function isTemp(target, env) {
    const { within, same, real } = comparisons(env);
    const homes = real(env.homes);
    const inside = (dir) => env.pathImpl.dirname(dir) !== dir && within(target, dir);
    // A home folder strictly below a temp folder of the system keeps its own files out of that temp folder.
    const ofHome = (below) => homes.some((home) => within(target, home) && below(home));
    // A home folder that is such a temp folder keeps out its configuration folders alone.
    const inHomeConfig = real(env.globalConfigDirs)
        .some((dir) => within(target, dir) && homes.some((home) => within(dir, home)));
    const inSystemTemp = !inHomeConfig && (real(env.systemTempDirs).some((dir) => inside(dir) && !ofHome((home) => within(home, dir) && !same(home, dir)))
        || (env.inUserTemp(target) && !ofHome((home) => env.inUserTemp(env.pathImpl.dirname(home)))));
    return inSystemTemp
        || real(env.tempDirs).some((dir) => inside(dir) && !homes.some((home) => within(home, dir)));
}
function isPlanning(target, env) {
    const { within, real } = comparisons(env);
    return real(env.roots).some((root) => {
        const planning = planningOf(root, env);
        return planning !== null && within(target, planning);
    });
}
/**
 * The instruction file of a project, by its exact name. A root that is the home folder has one too:
 * `generate-claude-profile --global` writes that file.
 */
function isInstructionFile(target, env) {
    const { within, same, real } = comparisons(env);
    const globals = real(env.globalConfigDirs);
    return real(env.roots).some((root) => !globals.some((dir) => within(root, dir))
        && env.instructionFiles.some((name) => same(target, env.pathImpl.join(root, ...name.split('/')))));
}
/**
 * A `.md` file in a project. A project is a root with a planning folder. A root that is or holds a
 * home folder, or that is in a configuration folder, is none.
 */
function isProjectMarkdown(target, env) {
    const { within, real } = comparisons(env);
    const homes = real(env.homes);
    const globals = real(env.globalConfigDirs);
    return target.toLowerCase().endsWith('.md') && real(env.roots).some((root) => within(target, root)
        && !homes.some((home) => within(home, root)) && !globals.some((dir) => within(root, dir))
        && !isConfigRoot(root, env)
        && env.isFolder(env.pathImpl.join(root, '.planning')) && planningOf(root, env) !== null
        && !inConfigFolder(target, root, env));
}
function isAllowed(kind, target, env) {
    const { within, same, real } = comparisons(env);
    if (kind === 'graph-snapshot')
        return same(env.pathImpl.basename(target), SNAPSHOT_FILE);
    // `from-gsd2` writes beside a `.gsd` folder that the caller names, not below it.
    if (kind === 'project-root')
        return planningOf(importRoot(target, env.pathImpl), env) !== null;
    if (isTemp(target, env))
        return true;
    switch (kind) {
        case 'scratch':
            return isPlanning(target, env);
        case 'document':
            return isPlanning(target, env) || isInstructionFile(target, env);
        case 'markdown':
            return isPlanning(target, env) || isInstructionFile(target, env) || isProjectMarkdown(target, env);
        case 'profile':
            return isPlanning(target, env) || isInstructionFile(target, env)
                || configFolders(env).some((dir) => same(target, env.pathImpl.join(dir, ...PROFILE_FILE)));
        case 'worktree':
            return real(env.roots).some((root) => {
                const trees = env.resolve(env.pathImpl.join(root, '.claude', 'worktrees'));
                return trees !== null && within(trees, root) && within(target, trees) && !same(target, trees);
            });
        case 'config-dir':
            return configFolders(env).some((dir) => same(target, dir));
        default:
            return false;
    }
}
/** Decides one target. `base` is the folder that the handler resolves a relative target against. */
function decideWriteTarget(request, env) {
    const { kind, target, base } = request;
    const p = env.pathImpl;
    if (kind === 'never')
        return REFUSED('never');
    if (kind === 'name') {
        return /^[A-Za-z0-9._-]+$/.test(target) && target !== '.' && target !== '..' ? ALLOWED : REFUSED('not_a_name');
    }
    if (target === '' || target.includes('\0'))
        return REFUSED('not_a_path');
    if (STANDARD_STREAMS.has(target) || (p.sep === '\\' && WINDOWS_NUL.test(target)))
        return ALLOWED;
    // The file system follows a link before it applies `..`, and a lexical collapse does not.
    if (target.split(p.sep === '\\' ? /[\\/]/ : '/').includes('..'))
        return REFUSED('dot_dot');
    const resolved = env.resolve(p.resolve(base, target));
    if (resolved === null)
        return REFUSED('link');
    const barred = protectedReason(resolved, env);
    if (barred !== null)
        return { ok: false, reason: barred, resolved };
    if (isAllowed(kind, resolved, env))
        return ALLOWED;
    return { ok: false, reason: storeRefusal(resolved, env) ?? 'outside', resolved };
}
// ─── The file system of this process ─────────────────────────────────────────
function resolveReal(file, realpath = security_cjs_1.realPathOf) {
    const resolved = (0, security_cjs_1.validatePath)(file, node_path_1.default.parse(file).root, { allowAbsolute: true, realpath }).resolved;
    if (!resolved)
        return null;
    // A dangling link on the way stays in the answer of validatePath.
    for (let at = resolved; node_path_1.default.dirname(at) !== at; at = node_path_1.default.dirname(at)) {
        try {
            if (node_fs_1.default.lstatSync(at).isSymbolicLink())
                return null;
        }
        catch { /* absent: no link */ }
    }
    return resolved;
}
/** The first folder at or above `dir` that holds a `.git` entry, or null. */
function gitEntryRoot(dir) {
    for (let at = dir;; at = node_path_1.default.dirname(at)) {
        if (node_fs_1.default.existsSync(node_path_1.default.join(at, '.git')))
            return at;
        if (node_path_1.default.dirname(at) === at)
            return null;
    }
}
/** The folder of the repository that holds `dir`, or `dir` itself. */
const checkoutRoot = (dir) => gitEntryRoot(dir) ?? dir;
function attempt(read) {
    try {
        return [read()];
    }
    catch {
        return []; // a runtime with no configuration folder, or a host with no user entry
    }
}
/** macOS keeps one temp folder for each user, `/var/folders/<xx>/<yy>/T`. */
function inUserTemp(resolved) {
    const found = process.platform === 'darwin'
        ? /^\/private\/var\/folders\/[^/]+\/[^/]+\/T(?=\/|$)/.exec(resolved) : null;
    if (found === null)
        return false;
    try {
        return node_fs_1.default.statSync(found[0]).uid === process.getuid?.();
    }
    catch {
        return false;
    }
}
/** One answer of git for each root of this process. */
const planningIndexes = new Map();
/** Null without git, outside a repository and on each other failure of git. */
function planningIndex(root) {
    let listed = planningIndexes.get(root);
    if (listed === undefined) {
        // A literal pathspec of the environment would read `:(icase)` as a name.
        const result = (0, shell_command_projection_cjs_1.execGit)(['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit',
            'ls-files', '-s', '--', ':(icase).planning'], { cwd: root, env: { GIT_LITERAL_PATHSPECS: '0' } });
        listed = result.exitCode === 0 ? result.stdout : null;
        planningIndexes.set(root, listed);
    }
    return listed;
}
function processEnv(roots) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: loaded on the first guarded write only; stays while it is lazy
    const { runtimes } = require('./capability-registry.cjs');
    const ids = [...Object.keys(runtimes), 'grok'];
    const globalConfigDirs = ids.flatMap((id) => [
        ...attempt(() => (0, runtime_homes_cjs_1.getGlobalConfigDir)(id)), ...attempt(() => (0, runtime_homes_cjs_1.getDefaultGlobalConfigDir)(id)),
    ]);
    const configDirNames = ['.claude', ...ids.flatMap((id) => attempt(() => (0, runtime_name_policy_cjs_1.getDirName)(id)))]
        .filter((name) => name.startsWith('.'));
    // The install that this module runs from: <config>/gsd-core/bin/lib.
    const installDir = node_path_1.default.resolve(__dirname, '..', '..', '..');
    return {
        pathImpl: node_path_1.default,
        resolve: (file) => resolveReal(file),
        // The JavaScript realpath follows links and junctions and keeps short names; `.native` does not.
        follow: (file) => resolveReal(file, (at) => node_fs_1.default.realpathSync(at)),
        hasPlanningMarker: (dir) => ['PROJECT.md', 'STATE.md', 'ROADMAP.md'].some((f) => node_fs_1.default.existsSync(node_path_1.default.join(dir, f))),
        isFolder: (dir) => node_fs_1.default.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false,
        planningIndex,
        hasGitEntry: (dir) => gitEntryRoot(dir) !== null,
        checkoutOf: checkoutRoot,
        holdsProject: (dir) => PROJECT_MANIFESTS.some((f) => node_fs_1.default.existsSync(node_path_1.default.join(dir, f))),
        roots,
        systemTempDirs: process.platform === 'win32'
            ? attempt(() => node_path_1.default.join(node_os_1.default.userInfo().homedir, 'AppData', 'Local', 'Temp'))
            : ['/tmp', '/var/tmp'],
        inUserTemp,
        tempDirs: [node_os_1.default.tmpdir()],
        homes: [node_os_1.default.homedir(), ...attempt(() => node_os_1.default.userInfo().homedir)],
        configDirs: [
            ...globalConfigDirs,
            ...roots.flatMap((root) => configDirNames.map((name) => node_path_1.default.join(root, name))),
            ...(node_fs_1.default.existsSync(node_path_1.default.join(installDir, 'gsd-file-manifest.json')) ? [installDir] : []),
        ],
        globalConfigDirs,
        configDirNames,
        instructionFiles: ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md',
            ...ids.flatMap((id) => attempt(() => (0, runtime_name_policy_cjs_1.getProjectInstructionFile)(id)))],
    };
}
let guard = null;
function guardEnv() {
    const held = guard;
    held.env ??= processEnv([...new Set([
            held.roots.project, held.roots.cwd, held.roots.worktree, checkoutRoot(held.roots.invoking),
        ])]);
    return held.env;
}
function isWriteGuarded() {
    return guard !== null;
}
const WHY = {
    outside: 'it is outside the places that GSD writes',
    git_folder: 'it is in a .git folder',
    settings_file: 'it is a settings file of the runtime',
    runtime_folder: 'it is in a folder of the runtime for programs or instructions',
    link: 'its path holds a link that does not resolve',
    linked_file: 'it is a link to another file',
    dot_dot: 'its path holds ".."',
    stream_name: 'its name holds ":"',
    not_a_name: 'it is not a plain name',
    not_a_path: 'it is not a path',
    never: 'it writes a git hook or a settings file of the runtime',
    linked_store: '`.planning` is a link out of the project, to a folder that holds no PROJECT.md, STATE.md or '
        + 'ROADMAP.md, that holds the manifest of a project, or that git tracks as a link (to keep a store of '
        + 'your own, end the tracking with `git rm --cached .planning`)',
    git_silent: '`.planning` is a link out of the project and git gave no answer about it, in a folder with a `.git` entry',
};
/**
 * The end of a refusal that names the call to use; `keep` is its first word. A call that holds a
 * character which a terminal message cannot show as it is would be printed as a different call, so
 * then no call is printed (#7875).
 */
function callAdvice(keep, launcher, call) {
    return `${keep} the global flags of the call and ${printableArg(call) === call
        ? `use:\n  ${call}`
        : `run the same call with \`${launcher}\`.`}`;
}
/** `outcome` says what is true where the refusal is made: a handler can have written another file. */
function message(what, reason, outcome) {
    return `\`gsd_run\` does not ${what}: ${WHY[reason]}. ${outcome} `
        + `To do this on purpose, ${callAdvice('keep', 'gsd_exec', guard.execCall)}`;
}
function refuseTarget(kind, target, base, outcome) {
    const decision = decideWriteTarget({ kind, target, base }, guardEnv());
    if (decision.ok)
        return;
    const full = decision.resolved === undefined || decision.resolved === target ? '' : ` (full path ${printableArg(decision.resolved)})`;
    const what = kind === 'never' ? 'run this verb' : `write ${printableArg(target)}${full}`;
    error(message(what, decision.reason, outcome), ERROR_REASON.WRONG_LAUNCHER, undefined, 2);
}
/** Ends a `gsd_run` call that would write `target`, with exit 2. Without a guard it does nothing. */
function assertWriteAllowed(kind, target, base) {
    if (guard !== null)
        refuseTarget(kind, target, base, 'This file was not written.');
}
/**
 * Why `gsd_run` does not change `file`, when it is in a protected place, or null. Without a guard it
 * is null.
 */
function guardedPlaceReason(file) {
    if (guard === null)
        return null;
    const resolved = resolveReal(file);
    const reason = resolved === null ? 'link' : protectedReason(resolved, guardEnv());
    return reason === null ? null : WHY[reason];
}
/**
 * True when `gsd_run` restores no file at `file`: a protected place other than a runtime folder, which
 * holds the files that a restore puts back. Without a guard it is false.
 */
function isRestoreBarred(file) {
    if (guard === null)
        return false;
    const resolved = resolveReal(file);
    if (resolved === null)
        return true;
    const reason = protectedReason(resolved, guardEnv());
    return reason !== null && reason !== 'runtime_folder';
}
/** True for a path, also a relative one with `/`, that is a `.git` entry or is below one, in any letter case. */
function namesGitEntry(file) {
    return partsOf(node_path_1.default.normalize(file), node_path_1.default).some((part) => part === '.git' || part === 'git~1');
}
/**
 * A write to a fixed name in a project must not follow a link that the project carries out of it.
 * Writes outside each project root are not this check's business, unless the writer names the
 * configuration folder that they must stay in.
 */
function checkWrittenPath(file, place = {}) {
    if (guard === null)
        return;
    const reason = decideWrittenPath(file, place, guardEnv());
    if (reason !== null)
        throw new Error(message(`write through ${printableArg(file)}`, reason, 'This file was not written.'));
}
/** Why a write through the links of `file` is refused, or null. */
function decideWrittenPath(file, place, env) {
    const p = env.pathImpl;
    // A rename or a removal changes the folder that holds the entry, and writes through no link.
    const lexical = place.entry ? p.dirname(p.resolve(file)) : p.resolve(file);
    return (place.below === undefined ? linkOutOfRoots(lexical, env) : linkOutOfFolder(lexical, place.below, env))
        ?? (place.entry ? protectedEntry(p.resolve(file), place.below, env) : null);
}
/** `roots` are the resolved roots. On Windows one folder has a short and a long name. */
function belowARoot(lexical, roots, env) {
    const { within, same } = comparisons(env);
    if ([...env.roots, ...roots].some((root) => within(lexical, root)))
        return true;
    const p = env.pathImpl;
    if (p.sep !== '\\')
        return false;
    for (let at = lexical; p.dirname(at) !== at; at = p.dirname(at)) {
        const resolved = env.resolve(at);
        if (resolved !== null && roots.some((root) => same(resolved, root)))
            return true;
    }
    return false;
}
function linkOutOfRoots(lexical, env) {
    const { within, same, real } = comparisons(env);
    const roots = real(env.roots);
    if (!belowARoot(lexical, roots, env))
        return null;
    const followed = env.follow(lexical);
    const resolved = env.resolve(lexical);
    if (followed === null || resolved === null)
        return 'link';
    const inRoot = roots.some((root) => within(resolved, root));
    // A path without a link is where the caller asked, and the verb's own check covers that. A volume
    // that is mounted on a folder is no link, and only the long form shows it.
    if (inRoot && same(followed, lexical))
        return null;
    return protectedReason(resolved, env) ?? (inRoot
        || isTemp(resolved, env) || isPlanning(resolved, env) ? null
        : storeRefusal(resolved, env) ?? 'outside');
}
/** True for a path whose last part is a link that leads to a file. */
function isFileLink(file) {
    try {
        return node_fs_1.default.lstatSync(file).isSymbolicLink() && node_fs_1.default.statSync(file).isFile();
    }
    catch {
        return false; // absent
    }
}
/** True when a link below `folder` moves `lexical`. A link of `folder` itself, or above it, does not. */
function movedBelow(lexical, folder, env) {
    const { same } = comparisons(env);
    const p = env.pathImpl;
    const followed = env.follow(lexical);
    if (followed !== null && same(followed, lexical))
        return false;
    const at = p.resolve(folder);
    const followedFolder = env.follow(at);
    return followed === null || followedFolder === null || !same(followed, p.join(followedFolder, p.relative(at, lexical)));
}
/**
 * No link below `folder` leads out of it, to a protected place or stands for another file, and a
 * folder of a project stays in the project.
 */
function linkOutOfFolder(lexical, folder, env) {
    const { within, same, real } = comparisons(env);
    const at = env.pathImpl.resolve(folder);
    const resolvedFolder = env.resolve(at);
    const resolved = env.resolve(lexical);
    if (resolvedFolder === null || resolved === null)
        return 'link';
    if (!within(resolved, resolvedFolder))
        return 'outside';
    // On Windows `belowARoot` finds the folder below a root also when another form of the name is used.
    const isBelow = (root) => within(at, root)
        || (env.pathImpl.sep === '\\' && belowARoot(at, real([root]), { ...env, roots: [root] }));
    const leaves = env.roots.some((root) => isBelow(root) && !real([root]).some((dir) => within(resolvedFolder, dir)));
    if (leaves && !real(env.globalConfigDirs).some((dir) => same(dir, resolvedFolder)))
        return 'outside';
    const barred = movedBelow(lexical, at, env) ? protectedReason(resolved, env) : null;
    return barred ?? (isFileLink(lexical) ? 'linked_file' : null);
}
/**
 * A rename or a removal changes the entry itself. Through a linked folder it can reach a protected
 * entry in a folder that passes the check of the folder.
 */
function protectedEntry(file, below, env) {
    const { same, real } = comparisons(env);
    const p = env.pathImpl;
    const parent = p.dirname(file);
    if (below === undefined && !belowARoot(parent, real(env.roots), env))
        return null;
    const followed = env.follow(parent);
    const resolved = env.resolve(parent);
    if (followed === null || resolved === null)
        return 'link';
    if (below === undefined ? same(followed, parent) : !movedBelow(parent, below, env))
        return null;
    // The long name of the entry, unless it is a link: the call changes the link, not what it leads to.
    const entry = p.join(resolved, p.basename(file));
    const to = env.follow(entry);
    return protectedReason(to !== null && same(to, entry) ? env.resolve(entry) ?? entry : entry, env);
}
/**
 * Starts the guard of a `gsd_run` call, or ends it with null. A null guard is `gsd_exec` and each
 * caller of a module that is not the CLI.
 */
function setWriteGuard(next) {
    guard = next === null ? null : { ...next };
    (0, shell_command_projection_cjs_1.setWriteLinkGuard)(next === null ? null : checkWrittenPath);
}
/**
 * Checks each place that the declared targets of a verb name in `args`. Each occurrence of a flag is
 * checked, because a handler can take the first one or the last one.
 */
function checkWriteTargets(targets, args, processCwd) {
    if (guard === null)
        return;
    for (const { spec, target, base } of namedTargets(targets, args, processCwd)) {
        refuseTarget(spec.kind, target, base, 'Nothing was written.');
        // The imported project is a root of this call, as with `--cwd`: its links are checked at each write.
        if (spec.kind === 'project-root' && target !== '') {
            guard.env = processEnv([...guardEnv().roots, importRoot(node_path_1.default.resolve(base, target), node_path_1.default)]);
        }
    }
}
/** True when `checkWriteTargets` would refuse nothing. */
function writeTargetsAllowed(targets, args, processCwd) {
    return guard === null || [...namedTargets(targets, args, processCwd)]
        .every(({ spec, target, base }) => decideWriteTarget({ kind: spec.kind, target, base }, guardEnv()).ok);
}
/**
 * Each target that `args` name, with the base of its handler. A target that no flag and no word names
 * is the empty one, which only the kind decides.
 */
function* namedTargets(targets, args, processCwd) {
    const { roots } = guard;
    const base = { project: roots.project, cwd: roots.cwd, worktree: roots.worktree, process: processCwd };
    for (const spec of targets) {
        const named = [];
        if (spec.flag !== undefined) {
            const flag = `--${spec.flag}`;
            args.forEach((token, i) => {
                if (token === flag && args[i + 1] !== undefined)
                    named.push(args[i + 1]);
                else if (token.startsWith(`${flag}=`))
                    named.push(token.slice(flag.length + 1));
            });
        }
        else if (spec.word !== undefined) {
            if (args[spec.word] !== undefined)
                named.push(args[spec.word]);
        }
        else {
            yield { spec, target: '', base: base[spec.base] };
        }
        // An empty value reads as "not given" to the handlers, which then take their own fixed place.
        const given = named.filter((v) => v !== '');
        if (given.length === 0 && spec.fallback !== undefined)
            given.push(spec.fallback);
        for (const value of given) {
            const target = spec.tilde && /^~($|[\\/])/.test(value) ? node_os_1.default.homedir() + value.slice(1) : value;
            yield { spec, target, base: base[spec.base] };
        }
    }
}
