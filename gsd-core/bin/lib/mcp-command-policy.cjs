"use strict";
/**
 * The command policy of the MCP command tool (#7948).
 *
 * `resolveMcpCommand` reads the tokens of a client in the order in which `main()` of `gsd-tools.cjs` reads them. It
 * starts only a command that the registry declares with `mcp: true`, keeps the root of the call and each value that
 * is not declared as text inside the project, and gives back the command words first and the global flags after
 * them. The CLI then reads the command that was read here. Its only access to the machine is the read of real paths.
 *
 * `commandSettingRefusal` and `configWriteRefusal` keep the settings that hold a command out of reach of MCP. For
 * `from-gsd2 --force`, `commandSettingRefusal` also reads the config.json that the import replaces.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.FILE_WRITERS = exports.MCP_TEXT_FAMILIES = exports.MCP_PATH_FAMILIES = exports.MCP_TEXT_SETTINGS = exports.MCP_PATH_SETTINGS = void 0;
exports.resolveMcpCommand = resolveMcpCommand;
exports.configWriteRefusal = configWriteRefusal;
exports.commandSettingRefusal = commandSettingRefusal;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const cli_surface_cjs_1 = require("./cli-surface.cjs");
const command_arg_projection_cjs_1 = require("./command-arg-projection.cjs");
const configuration_cjs_1 = require("./configuration.cjs");
const security_cjs_1 = require("./security.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7948: the store is an `export =` module
const workstreamStore = require("./active-workstream-store.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7948: config-file-read exports through `export =`
const configFileRead = require("./config-file-read.cjs");
/** A refusal; `reason` is one sentence that names a command or a flag and no path of the machine. */
class Refusal extends Error {
}
function refuse(reason) {
    throw new Refusal(reason);
}
/** `text` when it can stand in a reason: a command or flag name, never a path. */
function named(text, fallback) {
    return /^-{0,2}[A-Za-z0-9_][A-Za-z0-9_.-]{0,60}$/.test(text) ? text : fallback;
}
/** Whether `main()` reads `token` as a global flag, or as the start of one, when it is before a bare `--`. */
function isGlobalFlag(token) {
    return [...cli_surface_cjs_1.GLOBAL_FLAGS.valueFlags, ...cli_surface_cjs_1.GLOBAL_FLAGS.booleanFlags].some((flag) => token === `--${flag}`)
        || cli_surface_cjs_1.GLOBAL_FLAGS.eqFlags.some((flag) => token.startsWith(`--${flag}=`));
}
function occurrences(args, flag) {
    return args.filter((arg) => arg === `--${flag}` || (cli_surface_cjs_1.GLOBAL_FLAGS.eqFlags.includes(flag) && arg.startsWith(`--${flag}=`))).length;
}
/**
 * Removes `--<flag> <value>` or `--<flag>=<value>` from `args` and gives the value back. A second occurrence is
 * refused: `main()` reads one of them, and which one depends on the position.
 */
function takeFlag(args, flag) {
    if (occurrences(args, flag) > 1)
        refuse(`--${flag} is given more than one time.`);
    const read = (0, cli_surface_cjs_1.readGlobalValue)(args, flag);
    if (read === null)
        return undefined;
    if (read.value === null)
        refuse(`--${flag} has no value.`);
    args.splice(read.at, read.count);
    return read.value;
}
/** The declared key of the command: the longest one that its words name, with the aliases of the routers. */
function declaredKey(command, sub, third) {
    const candidates = [];
    if (command === 'progress')
        candidates.push('progress.bar');
    else if (command === 'stats')
        candidates.push('stats.json');
    else if (command === 'state' && !sub)
        candidates.push('state.load');
    else {
        const verb = command === 'check' ? sub?.replaceAll('.', '-') : sub;
        if (verb && third)
            candidates.push(`${command}.${verb}.${third}`);
        if (verb)
            candidates.push(`${command}.${verb}`);
        candidates.push(command);
    }
    return candidates.find((key) => Object.hasOwn(cli_surface_cjs_1.CLI_SURFACE, key)) ?? null;
}
/** The indexes in `args` of the values that the verb declares as text. */
function textIndexes(args, key) {
    const spec = cli_surface_cjs_1.CLI_SURFACE[key];
    const text = new Set(spec.mcpText ?? []);
    const found = new Set();
    if (text.size === 0)
        return found;
    // Each word is replaced by its index, so the one reader of positional words also gives their places.
    const places = args.map((arg, i) => ((0, command_arg_projection_cjs_1.isFlagToken)(arg) ? arg : String(i)));
    const words = (0, command_arg_projection_cjs_1.positionalWords)(places, spec, key.split('.').length).map(Number);
    words.forEach((index, n) => {
        if (text.has('<1+>') || text.has(`<${n + 1}>`) || (n >= 1 && text.has('<2+>')))
            found.add(index);
    });
    for (let i = 0; i < args.length; i++) {
        if (!(0, command_arg_projection_cjs_1.isFlagToken)(args[i]))
            continue;
        const eqAt = args[i].indexOf('=');
        const name = args[i].slice(2, eqAt > 2 ? eqAt : undefined);
        const verbatim = spec.verbatimFlags?.includes(name) === true;
        if (eqAt > 2) {
            if (text.has(name) && spec.eqFlags?.includes(name))
                found.add(i);
        }
        else if (spec.multiwordFlags?.includes(name)) {
            if (text.has(name))
                for (let j = i + 1; j < args.length && !(0, command_arg_projection_cjs_1.isFlagToken)(args[j]); j++)
                    found.add(j);
        }
        else if (i + 1 < args.length && (verbatim || !(0, command_arg_projection_cjs_1.isFlagToken)(args[i + 1]))) {
            if (text.has(name))
                found.add(i + 1);
            // The value of a verbatim flag is never a flag itself.
            if (verbatim)
                i++;
        }
    }
    return found;
}
/** The strings of one token that a handler can use as a path. */
function pathCandidates(token) {
    const whole = [token];
    const eqAt = token.indexOf('=');
    if (eqAt !== -1)
        whole.push(token.slice(eqAt + 1));
    // A handler that splits a list at the commas can trim each part.
    return [...whole, ...whole.flatMap((value) => value.split(',').flatMap((part) => [part, part.trim()]))]
        .filter((value) => value !== '');
}
/**
 * Whether `target` is one of `folders` or is in one of them, by real path. On Windows the folder of the call can have a
 * short name (`RUNNER~1`) where git gives the long one, so the real path is the one of `realPathOnDisk`.
 */
function isInside(target, folders) {
    return folders.some((folder) => (0, security_cjs_1.validatePath)(target, folder, { allowAbsolute: true, realpath: security_cjs_1.realPathOnDisk }).safe);
}
/**
 * The folders of the project, and the folder of the call with each folder above it that is in them: a handler
 * resolves a value from one of these.
 */
function basesOf(folder, roots) {
    const bases = [...roots];
    for (let dir = folder; isInside(dir, roots) && node_path_1.default.dirname(dir) !== dir; dir = node_path_1.default.dirname(dir))
        bases.push(dir);
    return bases;
}
function staysInProject(token, bases, allowed) {
    return pathCandidates(token).every((value) => (!value.startsWith('~')
        && !value.includes('\0')
        // A `..` part is read after a link is followed by one reader and before it by another.
        && !value.split(/[\\/]/).includes('..')
        && bases.every((base) => isInside(node_path_1.default.resolve(base, value), allowed))));
}
// ─── Values of settings ──────────────────────────────────────────────────────
//
// The value of a text setting is not checked as a path. The value of a path setting, and of a name that no list holds,
// stays in the project. A test fails when a setting of the schema is in no group. `config-set` and the choices of
// `config-new-project` follow the same rule.
/** The settings whose value names a file or folder. */
exports.MCP_PATH_SETTINGS = Object.freeze([
    'agent_skills_security.trusted_global_roots', 'claude_md_path', 'external_job.artifact_dir', 'graphify.graph_path',
    'hooks.secret_read_exempt', 'planning.sub_repos', 'project_code', 'workflow.code_review_depth_overrides',
]);
/** The settings whose value is text, a number or a switch. An entry that ends in `.*` covers each name below it. */
exports.MCP_TEXT_SETTINGS = Object.freeze([
    'agent_tools', 'audit.enabled', 'autopause.enabled', 'autopause.pending_ttl_minutes',
    'autopause.request_interval_minutes', 'autopause.threshold_used_pct', 'brave_search',
    'capabilities.auto_update', 'capabilities.strict_known_registries', 'claude_md_assembly.mode',
    'claude_orchestration.enabled', 'claude_orchestration.execution_backend',
    'claude_orchestration.min_agent_sdk_version', 'code_quality.fallow.enabled', 'code_quality.fallow.mcp',
    'code_quality.fallow.profile', 'code_quality.fallow.scope', 'commit_docs', 'context', 'context_window',
    'effort.default', 'exa_search', 'executor.stall_detect_interval_minutes', 'executor.stall_threshold_minutes',
    'external_job.backend', 'external_job.enabled', 'external_job.poll_timeout_ms',
    'external_job.submit_timeout_ms', 'fast_mode.enabled', 'features.global_learnings',
    'features.thinking_partner', 'firecrawl', 'gates.confirm_milestone_scope', 'gates.confirm_transition',
    'gates.execute_next_plan', 'git.allow_default_branch_commits', 'git.base_branch', 'git.branching_strategy',
    'git.commit_timeout_ms', 'git.create_tag', 'git.milestone_branch_template', 'git.phase_branch_template',
    'git.protected_branches', 'git.quick_branch_template', 'git.repo_tagging', 'granularity',
    'graphify.auto_update', 'graphify.build_timeout', 'graphify.enabled', 'hooks.commit_types', 'hooks.community',
    'hooks.context_critical_threshold', 'hooks.context_warning_threshold', 'hooks.context_warnings',
    'hooks.workflow_guard', 'intel.enabled', 'jina', 'keenable_search', 'learnings.max_inject',
    'manager.flags.discuss', 'manager.flags.execute', 'manager.flags.plan', 'mempalace.auto_capture_hooks',
    'mempalace.capture_artifacts', 'mempalace.cross_project_tunnels', 'mempalace.diary_journal',
    'mempalace.enabled', 'mempalace.memory_mode', 'mempalace.mirror_kg', 'mempalace.recall_on_discuss',
    'mempalace.recall_on_plan', 'mempalace.wing', 'mode', 'model_policy.budget', 'model_policy.high',
    'model_policy.low', 'model_policy.medium', 'model_policy.provider', 'model_profile', 'parallelization',
    'perplexity', 'phase_id_convention', 'phase_naming', 'plan_review.source_grounding',
    'plan_review.source_grounding_authority', 'planner.stall_detect_interval_minutes',
    'planner.stall_detection_enabled', 'planner.stall_threshold_minutes', 'planning.chunked_parallel',
    'planning.commit_docs', 'planning.pr_strict', 'planning.search_gitignored', 'profile-pipeline.enabled',
    'ref_search', 'refactor.complexity_jump_delta', 'refactor.complexity_threshold', 'refactor.trigger_enabled',
    'refactor.trigger_strict', 'resolve_model_ids', 'response_language', 'review.context_window_tokens.*',
    'review.default_reviewers', 'review.effort.*', 'review.llama_cpp_host', 'review.lm_studio_host',
    'review.max_prompt_tokens', 'review.max_prompt_tokens_per_reviewer',
    'review.max_prompt_tokens_per_reviewer.*', 'review.models.*', 'review.ollama_host', 'review.parallel_lanes',
    'review.timeouts.*', 'runtime', 'search_gitignored', 'security.injection_blocking', 'serply_search',
    'ship.pr_body_sections', 'statusline.context_position', 'statusline.show_context_tokens',
    'statusline.show_git', 'statusline.show_last_command', 'statusline.show_state_freshness',
    'statusline.state_format', 'tavily_search', 'webrouter_search', 'workflow.advisor_prefilter',
    'workflow.agent_hint_routing', 'workflow.ai_integration_phase', 'workflow.api_coverage_gate',
    'workflow.assumption_delta', 'workflow.auto_advance', 'workflow.auto_prune_state', 'workflow.code_review',
    'workflow.code_review_depth', 'workflow.code_review_point', 'workflow.compact_content',
    'workflow.context_coverage_gate', 'workflow.context_drift_action', 'workflow.context_drift_precheck',
    'workflow.context_guard_mode', 'workflow.cross_ai_execution', 'workflow.cross_ai_timeout',
    'workflow.cross_runtime_execution', 'workflow.deep_verify', 'workflow.deep_verify_all_phases',
    'workflow.discuss_mode', 'workflow.drift_action', 'workflow.drift_threshold', 'workflow.human_verify_mode',
    'workflow.inline_plan_threshold', 'workflow.live_dom_uat', 'workflow.max_discuss_passes', 'workflow.mvp_mode',
    'workflow.node_repair', 'workflow.node_repair_budget', 'workflow.nyquist_validation',
    'workflow.pattern_mapper', 'workflow.plan_bounce', 'workflow.plan_bounce_passes', 'workflow.plan_check',
    'workflow.plan_chunked', 'workflow.plan_drift_precheck', 'workflow.plan_review_convergence',
    'workflow.post_merge_gate', 'workflow.post_planning_gaps', 'workflow.research',
    'workflow.research_before_questions', 'workflow.schema_drift_gate', 'workflow.schema_push_detection',
    'workflow.security_asvs_level', 'workflow.security_block_on', 'workflow.security_enforcement',
    'workflow.skip_discuss', 'workflow.smart_zone_tokens', 'workflow.specless_probe_fallback',
    'workflow.subagent_timeout', 'workflow.tdd_mode', 'workflow.test_gate_timeout', 'workflow.text_mode',
    'workflow.ui_interaction_capture', 'workflow.ui_phase', 'workflow.ui_review', 'workflow.ui_safety_gate',
    'workflow.use_worktrees', 'workflow.verifier', 'workflow.windows_enforce', 'workflow.worktree_skip_hooks',
]);
/** The name families of the schema, by their top level: an `agent_skills` value names skill folders. */
exports.MCP_PATH_FAMILIES = Object.freeze(['agent_skills']);
exports.MCP_TEXT_FAMILIES = Object.freeze([
    'agent_tools', 'claude_md_assembly', 'dynamic_routing', 'effort', 'execute', 'fast_mode', 'features', 'granularities',
    'model_overrides', 'model_policy', 'model_profile_overrides', 'models', 'phase_commit_docs', 'review',
]);
function isTextSetting(name) {
    const family = configuration_cjs_1.DYNAMIC_KEY_PATTERNS.find((pattern) => pattern.test(name))?.topLevel;
    return exports.MCP_TEXT_FAMILIES.includes(family)
        || exports.MCP_TEXT_SETTINGS.some((entry) => (entry.endsWith('.*') ? name.startsWith(entry.slice(0, -1)) : entry === name));
}
/** The strings of a parsed value, at any depth. */
function stringsOf(value, depth = 1) {
    if (typeof value === 'string')
        return [value];
    if (value === null || typeof value !== 'object')
        return [];
    if (depth > MAX_SETTING_DEPTH)
        refuse(TOO_DEEP);
    return Object.values(value).flatMap((item) => stringsOf(item, depth + 1));
}
/**
 * Refuses a value of a text setting of the `git.` section that holds a control character, or that starts with "-" after
 * blanks: GSD gives these values to git as arguments, and no branch name or template is so.
 */
function refuseUnsafeGitText(name, values) {
    if (!name.startsWith('git.'))
        return;
    if (values.some((value) => /[\x00-\x1f\x7f]/.test(value)))
        refuse(`A value of "${name}" must not hold a control character.`);
    if (values.some((value) => value.trimStart().startsWith('-')))
        refuse(`A value of "${name}" must not start with "-".`);
}
/** The strings that `config-set` can store for `value`: a JSON list or object is stored parsed, another text as it is. */
function storedStrings(value) {
    const parsed = parsedJson(value);
    const list = /^[[{]/.test(value) && parsed !== undefined;
    return list ? stringsOf(parsed) : [value, ...stringsOf(parsed)];
}
/**
 * The strings that the choices give a setting that is not a text one, each with the name of the setting. The strings
 * of a text one go through `refuseUnsafeGitText`.
 */
function choicePaths(choices, at = '', depth = 1) {
    if (depth > MAX_SETTING_DEPTH)
        refuse(TOO_DEEP);
    return Object.entries(choices).flatMap(([key, value]) => {
        const name = at === '' ? key : `${at}.${key}`;
        // A command setting is refused as one, by `commandSettingRefusal`.
        if ((0, configuration_cjs_1.isCommandConfigKey)(name))
            return [];
        if (isTextSetting(name)) {
            refuseUnsafeGitText(name, stringsOf(value, depth));
            return [];
        }
        if (isObject(value))
            return choicePaths(value, name, depth + 1);
        return stringsOf(value, depth).map((item) => [name, item]);
    });
}
function parsedJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
/** How the values of settings in `args` are checked. `config-set` reads a JSON value, so its strings count too. */
function settingValues(args, key) {
    if (key === 'config-set') {
        const [, name, value] = args;
        if (value === undefined || (0, configuration_cjs_1.isCommandConfigKey)(name))
            return { paths: [] };
        if (isTextSetting(name)) {
            refuseUnsafeGitText(name, storedStrings(value));
            return { text: 2, paths: [] };
        }
        return { paths: stringsOf(parsedJson(value)).map((item) => [name, item]) };
    }
    if (key === 'config-new-project') {
        const places = args.map((arg, i) => ((0, command_arg_projection_cjs_1.isFlagToken)(arg) ? arg : String(i)));
        const [at] = (0, command_arg_projection_cjs_1.positionalWords)(places, cli_surface_cjs_1.CLI_SURFACE[key]).map(Number);
        const choices = at === undefined ? undefined : parsedJson(args[at]);
        // The command refuses choices that are not a JSON object.
        if (isObject(choices))
            return { text: at, paths: choicePaths(choices) };
    }
    return { paths: [] };
}
/** `value`, read from `from`, as an absolute path, when it is a folder of the project. */
function folderInProject(value, flag, from, roots) {
    const folder = node_path_1.default.resolve(from, value);
    if (!isInside(folder, roots) || !node_fs_1.default.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
        refuse(`--${flag} must name the project root or a folder in it.`);
    }
    return folder;
}
function tokensOf(request) {
    const { family, subcommand, args = [] } = request;
    if (typeof family !== 'string' || family === '')
        refuse('The "family" must be a non-empty string.');
    if (subcommand !== undefined && typeof subcommand !== 'string')
        refuse('The "subcommand" must be a string.');
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
        refuse('The "args" must be a list of strings.');
    }
    return [family, ...(subcommand ? [subcommand] : []), ...args];
}
function resolve(request) {
    let args = tokensOf(request);
    // The order below is the order of main() in gsd-core/bin/gsd-tools.cjs.
    let passthrough = [];
    const owned = (0, cli_surface_cjs_1.ownedPassthroughAt)(args);
    if (owned !== -1)
        passthrough = args.splice(owned);
    // The dispatcher adds --json-errors and --raw to each call, so those of the client are not passed on. Only the
    // first --json-errors is removed, as main() removes it; a second one stays and is refused below.
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
    const jsonErrorsAt = args.indexOf('--json-errors');
    if (jsonErrorsAt !== -1)
        args.splice(jsonErrorsAt, 1);
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
    const contract = args.filter((arg) => arg.startsWith('--exit-contract='));
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
    args = args.filter((arg) => !arg.startsWith('--exit-contract='));
    const late = args.indexOf('--');
    if (passthrough.length === 0 && late !== -1)
        passthrough = args.splice(late);
    const from = request.cwd ?? request.root;
    const roots = request.checkout === undefined ? [request.root] : [request.root, request.checkout];
    const cwdValue = takeFlag(args, 'cwd');
    const cwd = cwdValue === undefined ? from : folderInProject(cwdValue, 'cwd', from, roots);
    const projectValue = takeFlag(args, 'project-dir');
    const projectDir = projectValue === undefined ? undefined : folderInProject(projectValue, 'project-dir', from, roots);
    // #7877: `--run` loads the record of a workflow run, which can be in another checkout. main() reads it here, before
    // `--ws`, so no reader below may take it as its value.
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7877: a global flag (GLOBAL_FLAGS), which MCP does not take
    if (args.some((arg) => arg === '--run' || arg.startsWith('--run=')))
        refuse('--run is not available from MCP.');
    if (occurrences(args, 'ws') > 1)
        refuse('--ws is given more than one time.');
    let workstream;
    try {
        ({ value: workstream, args } = workstreamStore.parseCliWorkstream(args));
    }
    catch {
        refuse('--ws has no value.');
    }
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
    args = args.filter((arg) => arg !== '--raw');
    const pick = takeFlag(args, 'pick');
    const fallback = takeFlag(args, 'default');
    if (args[0] === 'query')
        args.shift();
    const dotAt = args[0]?.indexOf('.') ?? -1;
    // Each part of a dotted name is a word: a part that is a flag would be read by main() and not here.
    if (dotAt !== -1 && [args[0].slice(0, dotAt), args[0].slice(dotAt + 1)].some((part) => part === '' || part.startsWith('-'))) {
        refuse('A part of a dotted command name is empty or starts with "-".');
    }
    args = (0, cli_surface_cjs_1.canonicalVerbWords)((0, cli_surface_cjs_1.splitDottedCommand)(args));
    if (args.some(isGlobalFlag))
        refuse('A global flag is left in the command. Give each global flag one time.');
    const [command, sub] = args;
    if (!command)
        refuse('The call names no command.');
    const key = declaredKey(command, sub, args[2]);
    // #7875: a `gsd_exec` command runs a program of the caller. The dispatcher starts `gsd-tools` as `gsd_run`.
    if (key !== null && cli_surface_cjs_1.CLI_SURFACE[key].launcher === 'gsd_exec') {
        refuse(`The command "${key}" runs only through gsd_exec, so it is not available from MCP.`);
    }
    if (key === null || cli_surface_cjs_1.CLI_SURFACE[key].mcp !== true) {
        const shown = key ?? [command, sub].map((word) => named(word ?? '', '')).filter(Boolean).join(' ');
        refuse(shown ? `The command "${shown}" is not available from MCP.` : 'The command is not available from MCP.');
    }
    const globals = [
        ...(projectDir === undefined ? [] : ['--project-dir', projectDir]),
        ...(workstream === null ? [] : ['--ws', workstream]),
        ...(pick === undefined ? [] : ['--pick', pick]),
        ...(fallback === undefined ? [] : ['--default', fallback]),
        ...contract,
    ];
    const folder = projectDir ?? cwd;
    const bases = basesOf(folder, roots);
    const store = typeof request.store === 'function' ? request.store(folder) : request.store;
    const allowed = store === undefined ? roots : [...roots, store];
    const verbArgs = [...args, ...passthrough];
    const text = textIndexes(verbArgs, key);
    const settings = settingValues(verbArgs, key);
    // The words of the command are declared names; each token after them is a value.
    for (let i = 1; i < verbArgs.length; i++) {
        if (text.has(i) || i === settings.text || staysInProject(verbArgs[i], bases, allowed))
            continue;
        const flag = [verbArgs[i], verbArgs[i - 1]].find((token) => token.startsWith('--'))?.split('=')[0] ?? '';
        const shown = named(flag, '');
        refuse(shown ? `A value of ${shown} is outside the project.` : `A value of "${key}" is outside the project.`);
    }
    for (const [name, value] of settings.paths) {
        if (!staysInProject(value, bases, allowed))
            refuse(`A value of "${named(name, key)}" is outside the project.`);
    }
    // `config-get` only prints its `--default`.
    const printed = key === 'config-get';
    for (const [flag, value] of [['--ws', workstream], ['--pick', pick], ['--default', printed ? null : fallback]]) {
        if (typeof value === 'string' && !staysInProject(value, bases, allowed))
            refuse(`The value of ${flag} is outside the project.`);
    }
    const rest = args.slice(1);
    const subcommand = rest[0] ? rest.shift() : undefined;
    const resolved = { ok: true, family: command, subcommand, args: [...rest, ...globals, ...passthrough], cwd };
    return projectDir === undefined ? resolved : { ...resolved, projectDir };
}
/**
 * The request that the dispatched argv of `call` makes: the dispatcher adds its flags before a bare `--`. The
 * dispatcher leaves out `--raw` with `--pick`; `resolve` removes each `--raw`, so both forms read the same.
 */
function dispatched(request, call) {
    const dashes = call.args.indexOf('--');
    const end = dashes === -1 ? call.args.length : dashes;
    const args = [...call.args.slice(0, end), '--cwd', call.cwd, '--raw', '--json-errors', ...call.args.slice(end)];
    return { ...request, family: call.family, subcommand: call.subcommand, args };
}
const formOf = (call) => JSON.stringify([call.family, call.subcommand, call.args, call.cwd, call.projectDir]);
function resolveMcpCommand(request) {
    try {
        const call = resolve(request);
        // What is dispatched must read back as what was examined here.
        if (call.ok && formOf(resolve(dispatched(request, call))) !== formOf(call)) {
            refuse('The call cannot be read in one way only.');
        }
        return call;
    }
    catch (err) {
        if (err instanceof Refusal)
            return { ok: false, reason: err.message };
        throw err;
    }
}
// ─── Settings that hold a command ────────────────────────────────────────────
//
// MCP does not change a setting whose value is run (`isCommandConfigKey`). A null is a value: in the file of a
// workstream it hides the value of the root file. A value that is not an object, at a section that holds a command
// setting, hides the section in the same way. The state tool writes no config.json.
/** The objects that the check of a config reads inside each other. No setting of GSD is this deep. */
const MAX_SETTING_DEPTH = 8;
/** The names that a refusal shows, and the characters of each. */
const SHOWN_NAMES = 5;
const SHOWN_LENGTH = 200;
/** The hops of a chain of links that are followed. */
const LINK_LIMIT = 40;
const IN_A_TERMINAL = 'with `gsd-tools config-set` in a terminal.';
const UNREADABLE_CONFIG = 'This config.json cannot be read and can hold a command setting, so MCP does not replace it. '
    + `Correct it in a terminal, and set command settings ${IN_A_TERMINAL}`;
const TOO_DEEP = `This config has more than ${MAX_SETTING_DEPTH} objects inside each other, so MCP does not use it.`;
const CONFIG_NOT_WRITTEN = 'gsd_write_state does not write config.json, or a file with a link that can lead to it. '
    + 'Change a setting with config-set or config-new-project. A setting that holds a command is set '
    + 'with gsd-tools in a terminal.';
const settingRefusal = (names) => {
    const shown = names.slice(0, SHOWN_NAMES)
        .map((name) => `"${name.length > SHOWN_LENGTH ? `...${name.slice(-SHOWN_LENGTH)}` : name}"`);
    const more = names.length > SHOWN_NAMES ? ` and ${names.length - SHOWN_NAMES} more` : '';
    return `${shown.join(', ')}${more}: GSD runs this setting, or a setting of this section, as a command, `
        + `so MCP does not change it. Set command settings ${IN_A_TERMINAL}`;
};
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** `commandSettingsIn` as MCP reads a config: a literal dotted key counts, and a config can be too deep. */
const heldSettings = (config) => (0, configuration_cjs_1.commandSettingsIn)(config, { maxDepth: MAX_SETTING_DEPTH, dottedKeys: true });
/** Whether the name of `file` is config.json on a file system that does not keep letter case or trailing dots. */
function namesConfig(file) {
    const name = node_path_1.default.basename(file).replace(/\p{Default_Ignorable_Code_Point}/gu, '').split(':')[0].replace(/[. ]+$/, '');
    return name.normalize('NFKC').toUpperCase().toLowerCase() === 'config.json';
}
/** The longest path that the check reads, in characters. */
const MAX_CHECKED_PATH = 4096;
/** A file that the check cannot read: a path that is too long, or a cause that is not an absent file. */
class UncheckedFile extends Error {
}
const UNCHECKED_FILE = 'GSD cannot check this file for a link to config.json, so MCP does not write it.';
/** Whether a file system call failed with one of `codes`. Another cause says nothing about the file. */
function failedWith(err, ...codes) {
    return codes.includes(err.code ?? '');
}
/**
 * Where a write to `file` goes: the end of its links, also when that file is not there. `null` when the chain is
 * longer than `LINK_LIMIT`. It reads a path as the write does, with `realPathOnDisk`, so a path above the path limit
 * of the native call names the same file for both. Throws `UncheckedFile` when a call cannot tell, and before any call
 * for a path of more than `MAX_CHECKED_PATH` characters: Windows has a limit of 32,767, and nothing shows which error
 * it gives above it. An "absent" error there would hide a broken link.
 */
function writeTarget(file) {
    if (file.length > MAX_CHECKED_PATH)
        throw new UncheckedFile();
    try {
        return (0, security_cjs_1.realPathOnDisk)(file);
    }
    catch (err) {
        if (!failedWith(err, 'ENOENT', 'ENOTDIR', 'ELOOP'))
            throw new UncheckedFile();
        let at = file;
        for (let hops = 0; hops <= LINK_LIMIT; hops++) {
            let link;
            try {
                link = node_fs_1.default.readlinkSync(at);
            }
            catch (notRead) {
                // EINVAL: the entry is not a link.
                if (failedWith(notRead, 'EINVAL', 'ENOENT', 'ENOTDIR', 'ELOOP'))
                    return at;
                throw new UncheckedFile();
            }
            // A relative link starts at the real folder of the link.
            let from = node_path_1.default.dirname(at);
            try {
                from = (0, security_cjs_1.realPathOnDisk)(from);
            }
            catch (notRead) {
                if (!failedWith(notRead, 'ENOENT', 'ENOTDIR', 'ELOOP'))
                    throw new UncheckedFile();
                // The folder is named as it is spelled.
            }
            at = node_path_1.default.resolve(from, link);
        }
        return null;
    }
}
/**
 * Whether `file` is a config.json, in any spelling of its path, or can be one through a link: a chain of links that
 * can end at one, or a file with a second hard link. Throws `UncheckedFile` when a call cannot tell.
 */
function isConfigFile(file) {
    if (namesConfig(file))
        return true;
    const target = writeTarget(file);
    if (target === null || namesConfig(target))
        return true;
    let stat;
    try {
        stat = node_fs_1.default.statSync(target, { throwIfNoEntry: false });
    }
    catch (err) {
        if (!failedWith(err, 'ENOENT', 'ENOTDIR'))
            throw new UncheckedFile();
    }
    return stat !== undefined && stat.isFile() && stat.nlink > 1;
}
/**
 * Why the state tool does not write `file` of `planningFolder`, or `null`. It writes no config.json, and no file
 * below a folder with that name.
 */
function configWriteRefusal(file, planningFolder) {
    try {
        const target = writeTarget(file) ?? file;
        let store = planningFolder;
        try {
            store = (0, security_cjs_1.realPathOnDisk)(planningFolder);
        }
        catch {
            // The folder is not there yet.
        }
        const parts = [node_path_1.default.relative(planningFolder, file), node_path_1.default.relative(store, target)].flatMap((at) => at.split(node_path_1.default.sep));
        return isConfigFile(file) || parts.some((part) => namesConfig(part)) ? CONFIG_NOT_WRITTEN : null;
    }
    catch (err) {
        if (err instanceof UncheckedFile)
            return UNCHECKED_FILE;
        throw err;
    }
}
/** The commands that write a file that the client names, and where each takes that name. */
exports.FILE_WRITERS = {
    'frontmatter set': (words) => words.slice(0, 1),
    'frontmatter merge': (words) => words.slice(0, 1),
    'uat complete-session': (words) => words.slice(0, 1),
    'intel patch-meta': (words) => words.slice(0, 1),
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: each value of the flag is examined, whichever one the command reads
    'review-scope append': (_words, args) => args.filter((_arg, i) => args[i - 1] === '--reviews-file'),
    // Its two output flags, each in both forms.
    'prompt-budget': (_words, args) => args.flatMap((arg, i) => (
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: each value of each flag is examined, whichever one the command reads
    /^--output-(prompt|metadata)$/.test(args[i - 1] ?? '') ? [arg] : /^--output-(?:prompt|metadata)=(.*)$/s.exec(arg)?.slice(1) ?? [])),
};
/** Why the accepted command is refused for what it would do to a command setting, or `null`. */
function commandSettingRefusal(call, projectFolder) {
    const { family, subcommand, args } = call;
    if (family === 'config-set') {
        return subcommand !== undefined && (0, configuration_cjs_1.isCommandConfigKey)(subcommand) ? settingRefusal([subcommand]) : null;
    }
    if (family === 'config-new-project') {
        // The choices are the first positional word: `--dry-run` can be before them.
        const [word] = (0, command_arg_projection_cjs_1.positionalWords)([family, ...(subcommand ? [subcommand] : []), ...args], cli_surface_cjs_1.CLI_SURFACE[family]);
        // The command refuses choices that are not JSON, and writes nothing.
        const chosen = heldSettings(parsedJson(word ?? ''));
        if (chosen === null)
            return TOO_DEEP;
        return chosen.length === 0 ? null : settingRefusal(chosen.map(([name]) => name));
    }
    // `prompt-budget` has no subcommand: its first word is a flag.
    const command = family === 'prompt-budget' ? family : `${family} ${subcommand ?? ''}`;
    const all = [family, ...(subcommand ? [subcommand] : []), ...args];
    const folders = [projectFolder, call.cwd];
    if (Object.hasOwn(exports.FILE_WRITERS, command)) {
        const spec = cli_surface_cjs_1.CLI_SURFACE[command.replace(' ', '.')];
        const named = exports.FILE_WRITERS[command]((0, command_arg_projection_cjs_1.positionalWords)(all, spec, 2), all);
        try {
            if (!named.some((file) => folders.some((folder) => isConfigFile(node_path_1.default.resolve(folder, file)))))
                return null;
        }
        catch (err) {
            if (err instanceof UncheckedFile)
                return UNCHECKED_FILE;
            throw err;
        }
        return `The command "${command}" does not write config.json from MCP, because it can remove a command setting. `
            + `Set command settings ${IN_A_TERMINAL}`;
    }
    // `from-gsd2 --force` replaces the config.json of the folder that it imports into.
    if (family !== 'from-gsd2')
        return null;
    // The words of the command end where the global flags start; main() takes those away.
    const words = [subcommand ?? '', ...args];
    const globalsAt = words.findIndex(isGlobalFlag);
    const own = globalsAt === -1 ? words : words.slice(0, globalsAt);
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: the two boolean flags of from-gsd2, read before the command starts
    if (!own.includes('--force') || own.includes('--dry-run'))
        return null;
    // As `cmdFromGsd2` reads it: the first `--path`, from the project folder; a `.gsd` folder stands for its parent.
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: the value of --path, read before the command starts
    const at = own.indexOf('--path');
    const source = node_path_1.default.resolve(projectFolder, (at === -1 ? undefined : own[at + 1]) ?? '');
    const folder = node_path_1.default.basename(source) === '.gsd' ? node_path_1.default.dirname(source) : source;
    const file = node_path_1.default.join(folder, '.planning', 'config.json'); // allow-adhoc-config-merge: one layer is examined for its command settings; no value is resolved
    let held;
    try {
        const text = configFileRead.readConfigFileBounded(file);
        held = text === null ? [] : heldSettings(JSON.parse(text));
    }
    catch {
        return UNREADABLE_CONFIG;
    }
    if (held === null)
        return TOO_DEEP;
    // The replaced file is the lowest one of its project: the removal of a null or of a section value shows nothing.
    const lost = held.filter(([name, value]) => value !== null && (0, configuration_cjs_1.isCommandConfigKey)(name)).map(([name]) => name);
    return lost.length === 0 ? null : settingRefusal(lost);
}
