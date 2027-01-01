"use strict";
/**
 * Run context (ADR-7874 D1 to D4, #7877): the one owner of the argument grammar of each workflow, of the run record,
 * and of the values that a read computes. A failure is a value with a reason; the router is what calls error().
 *
 * GRAMMARS is the one table of the grammars: the parser knows no workflow. A value that a call does not give is
 * `null` in the record and is refused as `@run:<key>`. A resume command carries each flag that is not dropped, with
 * its value, the subcommand and the positionals. A flag value that a command cannot carry is left out, and the run
 * keeps it; when the rest still cannot give the same values back, the command carries only `--ws` and `--run`.
 *
 * The typed state of a workflow is data that only its verbs write, through updateRunState. Each read checks it.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_util_1 = require("node:util");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: io.cjs is an export= CommonJS module
const io = require("./io.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: planning-workspace.cjs is an export= CommonJS module
const planningWorkspace = require("./planning-workspace.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-locator.cjs is an export= CommonJS module
const phaseLocator = require("./phase-locator.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-id.cjs is an export= CommonJS module
const phaseId = require("./phase-id.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: capability-ledger.cjs is an export= CommonJS module
const capabilityLedger = require("./capability-ledger.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: worktree-safety.cjs is an export= CommonJS module
const worktreeSafety = require("./worktree-safety.cjs");
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const runtime_homes_cjs_1 = require("./runtime-homes.cjs");
const runtime_slash_cjs_1 = require("./runtime-slash.cjs");
const workstream_name_policy_cjs_1 = require("./workstream-name-policy.cjs");
const review_lane_descriptor_cjs_1 = require("./review-lane-descriptor.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7878: the call reads loadRegistry from the module at each use
const capabilityLoader = require("./capability-loader.cjs");
const { ERROR_REASON, printableArg } = io;
const { planningDir, planningRoot, planningPaths, withConfigFileLock } = planningWorkspace;
const { resolvePhase, phaseDirectoryOptions } = phaseLocator;
const { normalizePhaseName, samePhaseReference, stripConfiguredProjectCodePrefix, isCustomPhaseId, isUnsafeFolderName } = phaseId;
const { readSmallRegularFile } = capabilityLedger;
const { parseWorktreeEntries } = worktreeSafety;
/** Flags of each grammar. */
const COMMON_FLAGS = Object.freeze({
    '--ws': { key: 'ws', type: 'value', onResume: 'keep' },
    '--run': { key: 'run', type: 'value', onResume: 'keep' },
});
const DESCRIPTION = { key: 'description', type: 'text', usage: '<description>' };
const PHASE = { key: 'phase', type: 'phase', usage: '<phase>' };
const FORCE = { key: 'force', type: 'boolean', default: false, onResume: 'keep' };
const SWITCH = (key) => ({ key, type: 'boolean', default: false, onResume: 'keep' });
const TASK = { key: 'task', type: 'text', usage: '<task description>', optional: true };
/** A phase, or the name of a folder or a batch: one token that is safe in a path. */
const PHASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A path or a name of the repository: one line. */
const isPathText = (value) => typeof value === 'string' && value !== '' && !/[\0\r\n]/.test(value) && Buffer.byteLength(value) <= 4096;
const isPathList = (value) => Array.isArray(value) && value.every(isPathText);
/** True when `value` is an object with exactly the keys of `checks`, each with a good value. */
const hasShape = (value, checks) => isPlainObject(value)
    && Object.keys(value).length === Object.keys(checks).length
    && Object.entries(checks).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]));
/** A commit id, with or without "^", or nothing. */
const isBase = (value) => typeof value === 'string' && /^([0-9a-f]{4,64}\^?)?$/.test(value);
/** The review scope of the run. The fixer commits, so a later computation gives another answer. */
const SCOPE_STATE = {
    check: (value) => hasShape(value, { source: isPathText, base: isBase, files: isPathList }),
    onContinue: 'keep',
};
/** The report path that the saved lane evidence is keyed by. A folder that became a link no longer gives it. */
const EVIDENCE_STATE = { check: isPathText, onContinue: 'keep' };
/** Where the fix loop stands, and the files of its re-review. */
const LOOP_STATE = {
    check: (value) => {
        if (!isPlainObject(value))
            return false;
        // `unmoved` is there only while `review.fix-start` has not yet moved the earlier report aside.
        const { unmoved, ...step } = value;
        return (unmoved === undefined || unmoved === true) && hasShape(step, {
            iteration: (n) => Number.isInteger(n) && n >= 0 && n <= 3,
            waiting: (w) => w === 'review' || w === 'fix' || w === 'done',
            files: isPathList,
        });
    },
    onContinue: 'keep',
};
/** The pass of the fix loop that did not get the result of its agent, or nothing. */
const isStopped = (value) => value === null || hasShape(value, {
    iteration: (n) => Number.isInteger(n) && n >= 0 && n <= 3,
    waiting: (w) => w === 'review' || w === 'fix',
});
const isFlag = (value) => typeof value === 'boolean';
/**
 * A fix was started and its `review.fix-finish` did not end. `stopped` is the pass that did not finish, and `report`
 * says that REVIEW-FIX.md is that of the pass.
 */
const OWED_STATE = {
    check: (value) => hasShape(value, { stopped: isStopped, report: isFlag }),
    onContinue: 'keep',
};
/** What `review.fix-finish` decided. With `owed` beside it, the finish was begun and is not done. */
const FINISHED_STATE = {
    check: (value) => hasShape(value, { stopped: isStopped, report: isFlag, failed: isFlag }),
    onContinue: 'keep',
};
/** Why the fields of a fix, each good by itself, are not a state that a verb writes, or null. */
function fixDisagreement(state) {
    const loop = state['loop'];
    const owed = state['owed'];
    const finished = state['finished'];
    if (finished && loop && loop.waiting !== 'done')
        return 'its state "finished" stands beside a loop that is not done';
    if (owed && finished && (owed.report !== finished.report || !(0, node_util_1.isDeepStrictEqual)(owed.stopped, finished.stopped))) {
        return 'its states "owed" and "finished" differ';
    }
    if (owed && !loop && !finished)
        return 'its state "owed" stands without a loop or a finish';
    return loop && !loop.unmoved && !owed && !finished ? 'its state "loop" stands without an owed or a done finish' : null;
}
const RUNTIME_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const GRAMMARS = Object.freeze({
    'add-backlog': { positionals: [DESCRIPTION], flags: {}, entryFlag: '--backlog', steps: {}, project: 'required', command: 'capture --backlog' },
    'add-phase': { positionals: [DESCRIPTION], flags: {}, steps: {}, project: 'required', command: 'phase' },
    'insert-phase': {
        positionals: [{ key: 'after', type: 'phase', usage: '<after-phase>' }, DESCRIPTION],
        flags: { '--sibling': SWITCH('sibling') },
        entryFlag: '--insert',
        steps: {},
        project: 'required',
        command: 'phase --insert',
    },
    'edit-phase': { positionals: [PHASE], flags: { '--force': FORCE }, entryFlag: '--edit', steps: {}, project: 'required', command: 'phase --edit' },
    'remove-phase': { positionals: [PHASE], flags: {}, entryFlag: '--remove', steps: { phase_name: null }, project: 'required', command: 'phase --remove' },
    'mvp-phase': {
        positionals: [PHASE],
        flags: { '--force': FORCE, '--text': SWITCH('text') },
        steps: { user_story: null },
        project: 'required',
        command: 'mvp-phase',
    },
    quick: {
        positionals: [TASK],
        subcommands: { resume: { key: 'resume', usage: '<slug>', pattern: /^[a-z0-9][a-z0-9-]{0,59}$/ } },
        flags: {
            '--discuss': SWITCH('discuss'),
            '--research': SWITCH('research'),
            '--validate': SWITCH('validate'),
            '--full': { ...SWITCH('full'), implies: ['--discuss', '--research', '--validate'] },
            '--text': SWITCH('text'),
        },
        steps: { task_text: null, task_dir_name: PHASE_RE },
        project: 'required',
        command: 'quick',
    },
    'quick-batch': {
        positionals: [{ key: 'tasks', type: 'lines', usage: '<task list>', optional: true }],
        flags: {
            '--file': { key: 'file', type: 'value', onResume: 'keep' },
            '--jobs': { key: 'jobs', type: 'value', onResume: 'keep', values: /^(auto|[1-9][0-9]*)$/ },
            '--validate': SWITCH('validate'),
            '--research': SWITCH('research'),
            '--resume': { key: 'resume', type: 'value', onResume: 'keep', conflicts: ['--file'] },
        },
        refused: {
            '--discuss': () => `quick-batch does not support --discuss in v1 — use ${(0, runtime_slash_cjs_1.runtimeCommand)(null, 'quick --discuss')} per item instead`,
            '--full': () => 'quick-batch does not support --full in v1',
        },
        flagsAt: 'edges',
        steps: { batch_id: PHASE_RE },
        project: 'required',
        command: 'quick-batch',
    },
    fast: { positionals: [TASK], flags: {}, steps: { task_text: null }, project: 'optional', command: 'fast' },
    'code-review': {
        positionals: [PHASE],
        flags: {
            '--fix': SWITCH('fix'),
            '--all': { ...SWITCH('all'), implies: ['--fix'], oneWay: true },
            '--auto': { ...SWITCH('auto'), implies: ['--fix'], oneWay: true },
            '--depth': { key: 'depth', type: 'value', onResume: 'keep' },
            '--files': { key: 'files', type: 'value', onResume: 'keep', dash: true },
        },
        laneFlags: true,
        steps: {},
        state: { scope: SCOPE_STATE, evidence: EVIDENCE_STATE, loop: LOOP_STATE, owed: OWED_STATE, finished: FINISHED_STATE },
        agrees: fixDisagreement,
        project: 'required',
        command: 'code-review',
    },
    'sync-skills': {
        positionals: [],
        flags: {
            '--from': { key: 'from', type: 'value', required: true, values: RUNTIME_ID_RE, onResume: 'keep' },
            '--to': { key: 'to', type: 'value', required: true, values: RUNTIME_ID_RE, onResume: 'keep' },
            '--dry-run': { ...SWITCH('dry_run'), conflicts: ['--apply'] },
            '--apply': { ...SWITCH('apply'), conflicts: ['--dry-run'] },
        },
        entryFlag: '--sync',
        steps: {},
        project: 'optional',
        command: 'update --sync',
    },
});
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ID_RE = new RegExp(`^(${Object.keys(GRAMMARS).join('|')})-[0-9a-f]{16}$`);
/** Step values that may start with "-": a shipped block writes them only inside a longer argument. */
const DASH_VALUES = new Set(['phase_name']);
function good(value) {
    return { ok: true, value };
}
function fail(reason, message) {
    return { ok: false, reason, message };
}
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const toPosix = (p) => p.split(node_path_1.default.sep).join('/');
function grammarOf(workflow) {
    return Object.hasOwn(GRAMMARS, workflow) ? GRAMMARS[workflow] : null;
}
const unknownWorkflow = (workflow) => fail(ERROR_REASON.UNKNOWN_WORKFLOW, `unknown workflow "${workflow}". Known: ${Object.keys(GRAMMARS).join(', ')}`);
function usageOf(workflow, grammar) {
    const subcommands = Object.entries(grammar.subcommands ?? {}).map(([word, sub]) => `[${word} ${sub.usage}]`);
    const positionals = grammar.positionals.map((p) => (p.optional ? `[${p.usage}]` : p.usage));
    const flags = Object.keys(grammar.flags).map((f) => `[${f}]`);
    return `Usage: ${workflow} ${[...subcommands, ...positionals, ...flags, '[--ws <name>]', '[--run <id>]'].join(' ')}`;
}
const missingFlag = (workflow, grammar, flag) => {
    const name = Object.keys(grammar.flags).find((f) => grammar.flags[f] === flag);
    return fail(ERROR_REASON.MISSING_ARGUMENT, `${name} is missing. ${usageOf(workflow, grammar)}`);
};
const permits = (values, value) => (values instanceof RegExp ? values.test(value) : values.includes(value));
const isQuote = (c) => c === '"' || c === "'";
/** The end of the quoted span that opens at `at`, or -1: a quote closes only before a space or the end. */
function closingQuote(text, at) {
    for (let i = text.indexOf(text[at], at + 1); i !== -1; i = text.indexOf(text[at], i + 1)) {
        if (i + 1 === text.length || text[i + 1] === ' ')
            return i;
    }
    return -1;
}
function unquote(word) {
    const quoted = word.length >= 2 && isQuote(word[0]) && word.endsWith(word[0]);
    return quoted ? word.slice(1, -1) : word;
}
function tokenize(text) {
    const tokens = [];
    let i = 0;
    while (i < text.length) {
        if (text[i] === ' ') {
            i++;
            continue;
        }
        const start = i;
        while (i < text.length && text[i] !== ' ') {
            const opens = isQuote(text[i]) && (i === start || (text[i - 1] === '=' && text.startsWith('--', start)));
            const end = opens ? closingQuote(text, i) : -1;
            i = end === -1 ? i + 1 : end + 1;
        }
        const raw = text.slice(start, i);
        tokens.push({ raw, plain: unquote(raw), at: start });
    }
    return tokens;
}
/** The text without the space around it, and without one pair of quotes around the whole of it. */
function unenclose(text) {
    const trimmed = text.trim();
    const first = trimmed[0] ?? '';
    const enclosed = trimmed.length >= 2 && isQuote(first) && trimmed.indexOf(first, 1) === trimmed.length - 1;
    return enclosed ? trimmed.slice(1, -1).trim() : trimmed;
}
/** Line breaks and tabs count as spaces; one pair of quotes around the whole text is removed. */
const normalizeText = (text) => unenclose(text.replace(/[\t\r\n]/g, ' '));
/** The tokens of a text that keeps its lines: no token and no quoted span crosses a line. */
function tokenizeLines(text) {
    return [...text.matchAll(/[^\r\n]+/g)].flatMap((line) => tokenize(line[0].replace(/\t/g, ' ')).map((token) => ({ ...token, at: line.index + token.at })));
}
function flagAt(tokens, i, grammar) {
    const token = tokens[i];
    const eq = token.plain.startsWith('--') ? token.plain.indexOf('=') : -1;
    const name = eq === -1 ? token.plain : token.plain.slice(0, eq);
    if (grammar.refused !== undefined && Object.hasOwn(grammar.refused, name))
        return { name, flag: null, eq, length: 1 };
    const flag = Object.hasOwn(COMMON_FLAGS, name)
        ? COMMON_FLAGS[name]
        : Object.hasOwn(grammar.flags, name) ? grammar.flags[name] : undefined;
    if (flag === undefined)
        return null;
    // Beside free text, "--run" is the flag only before a run id; a description may say it.
    if (flag.key === 'run' && grammar.positionals.some((p) => p.type !== 'phase')) {
        const id = eq === -1 ? tokens[i + 1]?.plain : unquote(token.plain.slice(eq + 1));
        if (id === undefined || !ID_RE.test(id))
            return null;
    }
    const takesNext = flag.type === 'value' && eq === -1 && i + 1 < tokens.length && !tokens[i + 1].plain.startsWith('--');
    return { name, flag, eq, length: takesNext ? 2 : 1 };
}
/** Takes the declared flags out of the tokens; what is left are the words. */
function readFlags(tokens, grammar) {
    const given = {};
    const words = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (i === 0 && token.raw === '--')
            return good({ given, words: tokens.slice(1) });
        const found = flagAt(tokens, i, grammar);
        if (found === null) {
            words.push(token);
            continue;
        }
        const { name, flag, eq } = found;
        if (flag === null)
            return fail(ERROR_REASON.INVALID_ARGUMENT, grammar.refused[name]());
        if (flag.type === 'boolean') {
            if (eq !== -1)
                return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} takes no value`);
            given[flag.key] = true;
            continue;
        }
        let value = eq === -1 ? undefined : unquote(token.plain.slice(eq + 1));
        if (found.length === 2)
            value = tokens[++i].plain;
        if (!value)
            return fail(ERROR_REASON.FLAG_NEEDS_VALUE, `${name} needs a value`);
        if (Object.hasOwn(given, flag.key))
            return fail(ERROR_REASON.FLAG_CONFLICT, `${name} is given more than one time`);
        given[flag.key] = value;
    }
    return good({ given, words });
}
function splitWords(text, grammar) {
    const tokens = tokenize(normalizeText(text));
    const total = tokens.length;
    if (grammar.entryFlag !== undefined && tokens[0]?.plain === grammar.entryFlag)
        tokens.shift();
    const flags = readFlags(tokens, grammar);
    return flags.ok ? good({ ...flags.value, lines: '', literal: tokens[0]?.raw === '--', total }) : flags;
}
/** `flagsAt: 'edges'`: flags count before the text and at its end. The text between keeps its lines. */
function splitEdges(text, grammar) {
    const body = unenclose(text);
    const tokens = tokenizeLines(body);
    let start = 0;
    let literal = false;
    while (start < tokens.length) {
        if (tokens[start].raw === '--') {
            literal = true;
            start++;
            break;
        }
        const found = flagAt(tokens, start, grammar);
        if (found === null)
            break;
        start += found.length;
    }
    const lead = tokens.slice(0, literal ? start - 1 : start);
    // The longest end of the tokens that is flags and their values only.
    let end = tokens.length;
    if (!literal) {
        const onlyFlags = new Set([tokens.length]);
        for (let i = tokens.length - 1; i >= start; i--) {
            const found = flagAt(tokens, i, grammar);
            if (found !== null && onlyFlags.has(i + found.length)) {
                onlyFlags.add(i);
                end = i;
            }
        }
    }
    const flags = readFlags([...lead, ...tokens.slice(end)], grammar);
    if (!flags.ok)
        return flags;
    const lines = start < end ? body.slice(tokens[start].at, tokens[end - 1].at + tokens[end - 1].raw.length) : '';
    return good({ given: flags.value.given, words: [], lines, literal, total: tokens.length });
}
/** The values of the grammar flags that a call gives, checked, with the flags that they imply. */
function flagValues(grammar, given) {
    const values = {};
    for (const [name, flag] of Object.entries(grammar.flags)) {
        if (!Object.hasOwn(given, flag.key))
            continue;
        const value = given[flag.key];
        const other = flag.conflicts?.find((f) => Object.hasOwn(given, grammar.flags[f].key));
        if (other !== undefined)
            return fail(ERROR_REASON.FLAG_CONFLICT, `${name} and ${other} cannot be given together`);
        if (typeof value === 'string') {
            const checked = textValue(name, value, flag.dash === true);
            if (!checked.ok)
                return checked;
            if (flag.values !== undefined && !permits(flag.values, value)) {
                return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} does not take "${value.slice(0, 80)}"`);
            }
        }
        values[flag.key] = value;
    }
    for (const flag of Object.values(grammar.flags)) {
        if (flag.implies === undefined)
            continue;
        const implied = flag.implies.map((name) => grammar.flags[name].key);
        if (values[flag.key] !== true && (flag.oneWay || !implied.every((key) => values[key] === true)))
            continue;
        for (const key of [flag.key, ...implied])
            values[key] = true;
    }
    // A switch that excludes another switch says that the other one is off.
    for (const flag of Object.values(grammar.flags)) {
        if (flag.type !== 'boolean' || values[flag.key] !== true)
            continue;
        for (const name of flag.conflicts ?? [])
            values[grammar.flags[name].key] = false;
    }
    return good(values);
}
const lanesOf = (lanes) => lanes.map((lane) => ({
    slug: String(lane.slug),
    flags: (Array.isArray(lane.flags) ? lane.flags : [])
        .filter((f) => typeof f === 'string' && /^--[a-z0-9][a-z0-9-]*$/.test(f)),
}));
/** The reviewer lanes, first party and installed overlay. `whole` is false when the overlay cannot be read. */
function laneRoster(cwd) {
    try {
        const registry = capabilityLoader.loadRegistry({ includeInstalled: true, cwd });
        return { lanes: lanesOf((0, review_lane_descriptor_cjs_1.mergeReviewerLanes)(review_lane_descriptor_cjs_1.REVIEWER_LANES, registry)), whole: true };
    }
    catch {
        return { lanes: lanesOf(review_lane_descriptor_cjs_1.REVIEWER_LANES), whole: false };
    }
}
/**
 * The words that are not lane flags, and the slugs of the lanes that the others name, in roster order. A flag of a
 * shipped lane needs no registry; the registry is read one time, at the first other flag.
 */
function takeLaneFlags(words, cwd, unknown) {
    const shipped = lanesOf(review_lane_descriptor_cjs_1.REVIEWER_LANES);
    let roster = null;
    const chosen = new Set();
    const rest = [];
    for (const word of words) {
        if (!word.plain.startsWith('--')) {
            rest.push(word);
            continue;
        }
        let lane = shipped.find((l) => l.flags.includes(word.plain));
        if (lane === undefined) {
            roster ??= laneRoster(cwd);
            lane = roster.lanes.find((l) => l.flags.includes(word.plain));
            if (lane === undefined) {
                const flags = roster.lanes.flatMap((l) => l.flags).join(', ');
                const partial = roster.whole ? '' : ' The reviewer roster cannot be read, so the lanes of installed capabilities are unknown.';
                return unknown(word.plain.slice(0, 80), ` Reviewer lane flags: ${flags}.${partial}`);
            }
        }
        chosen.add(lane.slug);
    }
    const order = (roster?.lanes ?? shipped).map((l) => l.slug).filter((slug) => chosen.has(slug));
    return good({ words: rest, reviewers: order.length === 0 ? null : order.join(',') });
}
function textValue(name, value, dash = DASH_VALUES.has(name)) {
    if (value.startsWith('-') && !dash) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} cannot start with "-": "${value.slice(0, 80)}"`);
    }
    if (Buffer.byteLength(value) > MAX_TEXT_BYTES) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} is longer than ${MAX_TEXT_BYTES} bytes`);
    }
    return good(value);
}
/**
 * The given values of one argument text. A missing positional is an error only without `--run`: with it, the run
 * keeps the stored value.
 */
function parseArguments(workflow, text, cwd = process.cwd()) {
    const grammar = grammarOf(workflow);
    if (grammar === null)
        return unknownWorkflow(workflow);
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `the arguments are longer than ${MAX_TEXT_BYTES} bytes`);
    }
    const split = grammar.flagsAt === 'edges' ? splitEdges(text, grammar) : splitWords(text, grammar);
    if (!split.ok)
        return split;
    const { given, lines, literal, total } = split.value;
    let words = split.value.words;
    const run = typeof given['run'] === 'string' ? given['run'] : null;
    const ws = typeof given['ws'] === 'string' ? given['ws'] : null;
    if (ws !== null && !(0, workstream_name_policy_cjs_1.validateActiveWorkstreamName)(ws).ok) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `invalid workstream name: "${ws}"`);
    }
    const flags = flagValues(grammar, given);
    if (!flags.ok)
        return flags;
    const values = flags.value;
    const unknownFlag = (word, more = '') => fail(ERROR_REASON.UNKNOWN_FLAG, `unknown flag ${word}. ${usageOf(workflow, grammar)}${more}`);
    if (grammar.laneFlags && !literal) {
        const lanes = takeLaneFlags(words, cwd, unknownFlag);
        if (!lanes.ok)
            return lanes;
        words = lanes.value.words;
        if (lanes.value.reviewers !== null)
            values['reviewers'] = lanes.value.reviewers;
    }
    for (const flag of Object.values(grammar.flags)) {
        if (flag.required && run === null && values[flag.key] === undefined)
            return missingFlag(workflow, grammar, flag);
    }
    let at = 0;
    let positionals = grammar.positionals;
    const first = literal ? undefined : words[0]?.plain;
    if (first !== undefined && grammar.subcommands !== undefined && Object.hasOwn(grammar.subcommands, first)) {
        const sub = grammar.subcommands[first];
        const word = words[1]?.plain;
        if (word === undefined) {
            return fail(ERROR_REASON.MISSING_ARGUMENT, `${sub.usage} is missing. ${usageOf(workflow, grammar)}`);
        }
        if (!sub.pattern.test(word)) {
            return fail(ERROR_REASON.INVALID_ARGUMENT, `not a ${sub.usage}: "${word.slice(0, 80)}". ${usageOf(workflow, grammar)}`);
        }
        values[sub.key] = word;
        at = 2;
        positionals = [];
    }
    for (const positional of positionals) {
        if (positional.type === 'lines') {
            if (!literal && lines.startsWith('--'))
                return unknownFlag(lines.split(/\s/, 1)[0]);
            if (lines !== '') {
                const checked = textValue(positional.usage, lines, true);
                if (!checked.ok)
                    return checked;
                values[positional.key] = checked.value;
                continue;
            }
        }
        else if (positional.type === 'phase') {
            if (words[at]?.plain.toLowerCase() === 'phase')
                at++;
            const word = words[at];
            if (word !== undefined) {
                if (word.plain.startsWith('--'))
                    return unknownFlag(word.plain);
                if (!PHASE_RE.test(word.plain)) {
                    return fail(ERROR_REASON.INVALID_ARGUMENT, `not a phase: "${word.plain}". ${usageOf(workflow, grammar)}`);
                }
                values[positional.key] = word.plain;
                at++;
                continue;
            }
        }
        else {
            const rest = words.slice(at);
            // A text that is one quoted span beside a flag or a phase loses that pair, as a quoted whole text does.
            const alone = rest.length === 1 && total > 1 ? rest[0].plain : rest.map((w) => w.raw).join(' ');
            const joined = alone.replace(/ {2,}/g, ' ').trim();
            at = words.length;
            if (joined !== '') {
                const checked = textValue(positional.usage, joined);
                if (!checked.ok)
                    return checked;
                values[positional.key] = checked.value;
                continue;
            }
        }
        if (run === null && !positional.optional) {
            return fail(ERROR_REASON.MISSING_ARGUMENT, `${positional.usage} is missing. ${usageOf(workflow, grammar)}`);
        }
    }
    const extra = words[at];
    if (extra !== undefined) {
        if (extra.plain.startsWith('--'))
            return unknownFlag(extra.plain);
        return fail(ERROR_REASON.UNEXPECTED_ARGUMENT, `unexpected argument "${extra.plain}". ${usageOf(workflow, grammar)}`);
    }
    return good({ values, ws, run });
}
function workstreamFolders(planning) {
    const folders = [{ dir: node_path_1.default.join(planning, 'runs'), ws: null }];
    let names = [];
    try {
        names = node_fs_1.default.readdirSync(node_path_1.default.join(planning, 'workstreams'));
    }
    catch { /* no workstreams */ }
    for (const name of names.sort()) {
        if ((0, workstream_name_policy_cjs_1.validateActiveWorkstreamName)(name).ok)
            folders.push({ dir: node_path_1.default.join(planning, 'workstreams', name, 'runs'), ws: name });
    }
    return folders;
}
const homeRunsFolder = () => ({ dir: node_path_1.default.join((0, runtime_homes_cjs_1.resolveGsdHome)(), '.gsd', 'runs'), ws: null });
/** ADR-7874 D4: this checkout, then the other checkouts of the repository, then the home folder. */
function* lookupFolders(ctx) {
    const planning = planningDir(ctx, null);
    yield* workstreamFolders(planning);
    if (ctx.gitCommonDir !== null) {
        const listed = (0, shell_command_projection_cjs_1.execGit)(['worktree', 'list', '--porcelain'], { cwd: ctx.worktreeRoot });
        if (listed.exitCode === 0) {
            const relative = node_path_1.default.relative(ctx.worktreeRoot, planning);
            for (const { path: checkout } of parseWorktreeEntries(listed.stdout)) {
                const other = node_path_1.default.resolve(checkout, relative);
                if (other !== planning)
                    yield* workstreamFolders(other);
            }
        }
    }
    yield homeRunsFolder();
}
function lstatOrNull(target) {
    try {
        return node_fs_1.default.lstatSync(target);
    }
    catch (error) {
        const code = error.code;
        if (code === 'ENOENT' || code === 'ENOTDIR')
            return null;
        throw error;
    }
}
const unusable = (file, why) => fail(ERROR_REASON.RUN_UNUSABLE, 
// `why` can quote the text of the record.
`the run record ${file} cannot be used: ${printableArg(why)}`);
/** The names in `dir` that git tracks, or null when git cannot say. A tracked record is content of the repository. */
function trackedNames(dir) {
    const result = (0, shell_command_projection_cjs_1.execGit)(['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', 'ls-files', '--', '.'], {
        cwd: node_fs_1.default.realpathSync(dir),
        env: { LC_ALL: 'C' },
    });
    if (result.exitCode === 0)
        return new Set(result.stdout.split('\n').filter(Boolean));
    if (result.exitCode === 127 || /not a git repository/i.test(result.stderr))
        return new Set();
    return null;
}
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const isText = (value, name = 'value') => typeof value === 'string' && value !== '' && textValue(name, value).ok;
/** Why `state` is not the state of a run of this grammar, or null. A record without state is valid. */
function stateFault(grammar, state) {
    if (state === undefined)
        return null;
    if (!isPlainObject(state))
        return 'its state is not an object';
    const fields = grammar.state ?? {};
    const bad = Object.keys(state).find((key) => !Object.hasOwn(fields, key) || !fields[key].check(state[key]));
    return bad === undefined ? grammar.agrees?.(state) ?? null : `its state "${bad.slice(0, 80)}" is not valid`;
}
/** Why `raw` is not the record of `id` in the folder of `ws`, or null when it is. */
function recordFault(raw, id, ws) {
    if (!isPlainObject(raw) || raw['schema'] !== 1)
        return 'its schema is not known';
    const workflow = raw['workflow'];
    const grammar = typeof workflow === 'string' ? grammarOf(workflow) : null;
    // The whole workflow part of the id: an id of quick-batch also starts with "quick-".
    if (grammar === null || raw['run'] !== id || id.slice(0, id.lastIndexOf('-')) !== workflow)
        return 'it names another run';
    if (raw['workstream'] !== ws)
        return 'it names another workstream';
    const { values, steps } = raw;
    if (!isPlainObject(values) || !isPlainObject(steps))
        return 'it holds no values';
    const flags = Object.values(grammar.flags);
    const subcommands = Object.values(grammar.subcommands ?? {});
    const keys = new Set([...grammar.positionals, ...flags, ...subcommands].map((entry) => entry.key));
    if (grammar.laneFlags) {
        keys.add('reviewers');
        const reviewers = values['reviewers'];
        const slugs = typeof reviewers === 'string' && reviewers.split(',').every((slug) => review_lane_descriptor_cjs_1.LANE_SLUG_RE.test(slug));
        if (reviewers !== null && !slugs)
            return 'its value "reviewers" is not valid';
    }
    if (Object.keys(values).some((key) => !keys.has(key)))
        return 'it holds a value that the workflow does not take';
    const oneLine = (value) => isText(value) && !/[\t\r\n]/.test(value);
    for (const positional of grammar.positionals) {
        const value = values[positional.key];
        if (value === null && positional.optional)
            continue;
        const fits = positional.type === 'lines'
            ? typeof value === 'string' && value !== '' && textValue(positional.key, value, true).ok
            : oneLine(value) && (positional.type !== 'phase' || PHASE_RE.test(value));
        if (!fits)
            return `its value "${positional.key}" is not valid`;
    }
    for (const flag of flags) {
        const value = values[flag.key];
        const fits = flag.type === 'boolean'
            ? typeof value === 'boolean'
            : (value === null && !flag.required) || ((flag.dash
                ? typeof value === 'string' && !/[\t\r\n]/.test(value) && textValue(flag.key, value, true).ok
                : oneLine(value)) && (flag.values === undefined || permits(flag.values, value)));
        if (!fits)
            return `its value "${flag.key}" is not valid`;
    }
    for (const sub of subcommands) {
        const value = values[sub.key];
        if (value !== null && !(typeof value === 'string' && sub.pattern.test(value)))
            return `its value "${sub.key}" is not valid`;
    }
    const stepFits = ([key, value]) => Object.hasOwn(grammar.steps, key) && isText(value, key) && (grammar.steps[key]?.test(value) ?? true);
    if (!Object.entries(steps).every(stepFits))
        return 'a step value is not valid';
    const state = stateFault(grammar, raw['state']);
    if (state !== null)
        return state;
    const folder = raw['phase_folder'];
    if (folder !== null && !(typeof folder === 'string' && folder !== '' && folder !== '.' && folder !== '..' && !/[/\\]/.test(folder))) {
        return 'its phase folder is not a folder name';
    }
    return isTime(raw['started']) && isTime(raw['changed']) ? null : 'its times are not valid';
}
/** The record `id` of one folder: null when the folder does not hold it. */
function loadRecord(folder, id, tracked) {
    const file = node_path_1.default.join(folder.dir, `${id}.json`);
    try {
        const dirStat = lstatOrNull(folder.dir);
        if (dirStat === null)
            return null;
        if (dirStat.isSymbolicLink())
            return node_fs_1.default.existsSync(file) ? unusable(file, 'its folder is a link') : null;
        const stat = lstatOrNull(file);
        if (stat === null)
            return null;
        if (!stat.isFile())
            return unusable(file, 'it is not a regular file');
        // Some disks open a name in another letter case. Only the listed name counts, as for the tracked check.
        if (!node_fs_1.default.readdirSync(folder.dir).includes(`${id}.json`))
            return null;
        const names = tracked === undefined ? trackedNames(folder.dir) : tracked;
        if (names === null)
            return unusable(file, 'git cannot say if it tracks the file');
        if (names.has(`${id}.json`))
            return unusable(file, 'git tracks it');
        const text = readSmallRegularFile(file, MAX_RECORD_BYTES);
        if (text === null)
            return null;
        const raw = JSON.parse(text);
        const fault = recordFault(raw, id, folder.ws);
        return fault === null ? good({ record: raw, dir: folder.dir, file }) : unusable(file, fault);
    }
    catch (error) {
        return unusable(file, messageOf(error));
    }
}
const notFound = (id) => fail(ERROR_REASON.RUN_NOT_FOUND, `no run record for "${id.slice(0, 80)}"`);
function readRun(ctx, id) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'readRun');
    if (!ID_RE.test(id))
        return notFound(id);
    for (const folder of lookupFolders(ctx)) {
        const loaded = loadRecord(folder, id);
        if (loaded !== null)
            return loaded;
    }
    return notFound(id);
}
/** Each usable record of the given folders, the newest change first. */
function usableRuns(folders) {
    const runs = new Map();
    for (const folder of folders) {
        let names = [];
        let tracked = null;
        try {
            if (!lstatOrNull(folder.dir)?.isDirectory())
                continue;
            names = node_fs_1.default.readdirSync(folder.dir);
            tracked = trackedNames(folder.dir);
        }
        catch {
            continue;
        }
        for (const name of names) {
            const id = name.slice(0, -'.json'.length);
            if (!name.endsWith('.json') || !ID_RE.test(id) || runs.has(id))
                continue;
            const loaded = loadRecord(folder, id, tracked);
            if (loaded?.ok)
                runs.set(id, loaded.value);
        }
    }
    return [...runs.values()].sort((a, b) => b.record.changed.localeCompare(a.record.changed) || a.record.run.localeCompare(b.record.run));
}
/** Runs `fn` under the folder lock of the folder that holds the records. */
function locked(dir, fn) {
    try {
        return withConfigFileLock(node_path_1.default.join(dir, 'record'), fn);
    }
    catch (error) {
        return fail(ERROR_REASON.LOCK_UNAVAILABLE, messageOf(error));
    }
}
const recordText = (record) => `${JSON.stringify(record, null, 2)}\n`;
function writeRecord(file, record) {
    // Atomic only: a reader without the lock must never see a part of a record.
    (0, shell_command_projection_cjs_1.platformWriteSync)(file, recordText(record), { atomic: true });
}
/** Reads the record again under its lock, applies `change`, and replaces the file in one step. */
function updateRecord(loaded, change) {
    const folder = { dir: loaded.dir, ws: loaded.record.workstream };
    return locked(loaded.dir, () => {
        const current = loadRecord(folder, loaded.record.run);
        if (current === null)
            return notFound(loaded.record.run);
        if (!current.ok)
            return current;
        try {
            const next = change(current.value.record);
            if (!next.ok)
                return next;
            // A larger record could not be read again.
            if (Buffer.byteLength(recordText(next.value)) > MAX_RECORD_BYTES) {
                return fail(ERROR_REASON.INVALID_ARGUMENT, `the run record would be longer than ${MAX_RECORD_BYTES} bytes`);
            }
            writeRecord(loaded.file, next.value);
            return next;
        }
        catch (error) {
            return unusable(loaded.file, messageOf(error));
        }
    });
}
// ─── Derived values ──────────────────────────────────────────────────────────
/** resolvePhase reads the workstream of the environment, so it is set for the one call. */
function resolveOfRun(ctx, ws, phase) {
    const before = process.env['GSD_WORKSTREAM'];
    if (ws === null)
        delete process.env['GSD_WORKSTREAM'];
    else
        process.env['GSD_WORKSTREAM'] = ws;
    try {
        // #7976: checkedPhaseDir checks the folder, so the refusal comes back as a result of the run.
        return resolvePhase(ctx, phase, { callerChecksFolder: true });
    }
    finally {
        if (before === undefined)
            delete process.env['GSD_WORKSTREAM'];
        else
            process.env['GSD_WORKSTREAM'] = before;
    }
}
/** The folder of the phase, or null. */
function phaseDirectory(ctx, ws, phase) {
    const resolution = resolveOfRun(ctx, ws, phase);
    const directory = resolution.status === 'directory' ? resolution.phase?.directory : undefined;
    return directory === undefined ? null : node_path_1.default.resolve(ctx.projectRoot, directory);
}
function phaseOf(record) {
    const key = grammarOf(record.workflow)?.positionals.find((p) => p.type === 'phase')?.key;
    return key === undefined ? '' : String(record.values[key]);
}
/** The phase folder of the run, checked: a safe name, and the same folder that the first read found. */
function checkedPhaseDir(ctx, record) {
    const phase = phaseOf(record);
    let found;
    try {
        found = phase === '' ? null : phaseDirectory(ctx, record.workstream, phase);
    }
    catch (error) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, printableArg(messageOf(error)));
    }
    if (found === null)
        return good({ dir: '', folder: record.phase_folder });
    const folder = node_path_1.default.basename(found);
    // #7976: the folders that contain the phase folder, such as an archive, go into the path too.
    const unsafe = node_path_1.default.relative(planningRoot(ctx), found).split(node_path_1.default.sep).find(isUnsafeFolderName);
    if (unsafe !== undefined) {
        return fail(ERROR_REASON.UNSAFE_PHASE_FOLDER, `the phase folder "${printableArg(unsafe)}" holds a character that a command cannot carry. Rename it.`);
    }
    if (record.phase_folder !== null && record.phase_folder !== folder) {
        return fail(ERROR_REASON.PHASE_MOVED, `phase ${phase} was in "${printableArg(record.phase_folder)}" and is now in "${printableArg(folder)}". Start a new run.`);
    }
    return good({ dir: toPosix(found), folder });
}
/** A flag value that a printed command cannot carry: it could end a quote, start a command or add a line. */
const UNCARRIABLE_RE = /["`\t\r\n]|\$\(/;
/** The words of the resume command. A value that they cannot carry is left out: the run keeps it. */
function resumeArguments(record, cwd) {
    const grammar = grammarOf(record.workflow);
    const reviewers = record.values['reviewers'];
    const roster = typeof reviewers === 'string' ? laneRoster(cwd).lanes : [];
    const laneFlags = typeof reviewers === 'string'
        ? reviewers.split(',').flatMap((slug) => roster.find((l) => l.slug === slug)?.flags.slice(0, 1) ?? [])
        : [];
    const left = new Set();
    const flags = Object.entries(grammar.flags).flatMap(([name, flag]) => {
        const value = record.values[flag.key];
        if (flag.onResume === 'drop')
            return [];
        if (typeof value === 'string') {
            if (!UNCARRIABLE_RE.test(value)) {
                const word = value.includes(' ') ? `"${value}"` : value;
                return value.startsWith('-') ? [`${name}=${word}`] : [name, word];
            }
            left.add(flag.key);
            return [];
        }
        return value === true ? [name] : [];
    });
    const subcommand = Object.entries(grammar.subcommands ?? {}).flatMap(([word, sub]) => {
        const value = record.values[sub.key];
        return typeof value === 'string' ? [word, value] : [];
    });
    const positionals = grammar.positionals.map((p) => record.values[p.key]).filter((v) => typeof v === 'string');
    const ws = record.workstream === null ? [] : ['--ws', record.workstream];
    const words = [...subcommand, ...positionals, ...flags, ...laneFlags, ...ws, '--run', record.run].join(' ');
    const again = parseArguments(record.workflow, words, cwd);
    // A command is one line, and it must give back exactly each value of the record that it carries.
    const carried = !/[\t\r\n]/.test(words)
        && again.ok
        && again.value.ws === record.workstream
        && again.value.run === record.run
        && Object.entries(record.values).every(([key, value]) => again.value.values[key] === value
            || (again.value.values[key] === undefined && (value === false || value === null || left.has(key))));
    return carried ? words : [...ws, '--run', record.run].join(' ');
}
/** The project code that the workstream `ws` configures, or null. */
function projectCodeOf(ctx, ws) {
    return phaseDirectoryOptions(ctx, undefined, '', ws).projectCode;
}
/**
 * The phase of the run, zero-padded as `init` pads it: from the number of its folder, so `3a` of the folder `03A-x`
 * is `03A` (#7878). Without a folder, from the typed value. A custom id stays whole.
 */
function paddedPhase(ctx, record) {
    const phase = phaseOf(record);
    if (phase === '')
        return '';
    const body = stripConfiguredProjectCodePrefix(phase, projectCodeOf(ctx, record.workstream));
    if (isCustomPhaseId(body))
        return body;
    const resolution = resolveOfRun(ctx, record.workstream, phase);
    return normalizePhaseName((resolution.status === 'directory' ? phaseNumberOf(resolution) : undefined) ?? body);
}
/** The phase number that a resolution gives. */
const phaseNumberOf = (resolution) => resolution.phase?.phase_number;
/**
 * The phase part of a file name of the phase: the `padded_phase` of `init`, from the same number (#7878). Empty where
 * `init` gives none. `phase_padded` names the phase in ROADMAP.md, and the two differ for a custom id.
 */
function phaseFilePrefix(ctx, record) {
    const phase = phaseOf(record);
    if (phase === '')
        return '';
    const number = phaseNumberOf(resolveOfRun(ctx, record.workstream, phase));
    return number ? normalizePhaseName(number) : '';
}
function resumeLine(ctx, record) {
    const [name, ...rest] = grammarOf(record.workflow).command.split(' ');
    return [(0, runtime_slash_cjs_1.runtimeCommand)(ctx.projectRoot, name), ...rest, resumeArguments(record, ctx.projectRoot)].join(' ');
}
const DERIVED = Object.freeze({
    planning_root: (ctx, record) => toPosix(planningDir(ctx, record.workstream)),
    roadmap_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).roadmap),
    state_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).state),
    phase_padded: paddedPhase,
    phase_file_prefix: phaseFilePrefix,
    workstream_args: (_ctx, record) => (record.workstream === null ? '' : ` --ws ${record.workstream}`),
    resume_command: resumeLine,
});
/**
 * One value of a run: stored, or computed now and never stored. The first read that finds the phase folder keeps
 * its name in the record.
 */
function valueOf(ctx, loaded, key) {
    const { record } = loaded;
    if (Object.hasOwn(record.values, key)) {
        const value = record.values[key];
        // Refused, so that no call gets an empty argument in its place.
        return value === null ? fail(ERROR_REASON.UNKNOWN_RUN_KEY, `the run ${record.run} was given no "${key}"`) : good(value);
    }
    if (Object.hasOwn(record.steps, key))
        return good(record.steps[key]);
    if (Object.hasOwn(DERIVED, key))
        return good((DERIVED[key])(ctx, record));
    if (key !== 'phase_dir')
        return fail(ERROR_REASON.UNKNOWN_RUN_KEY, `the run ${record.run} has no value "${key}"`);
    const checked = checkedPhaseDir(ctx, record);
    if (!checked.ok)
        return checked;
    if (checked.value.folder !== record.phase_folder) {
        const written = updateRecord(loaded, (current) => good({ ...current, phase_folder: checked.value.folder }));
        if (!written.ok)
            return written;
        record.phase_folder = checked.value.folder;
    }
    return good(checked.value.dir);
}
function allValues(ctx, loaded) {
    const derived = {};
    for (const key of [...Object.keys(DERIVED), 'phase_dir']) {
        const value = valueOf(ctx, loaded, key);
        if (!value.ok)
            return value;
        derived[key] = String(value.value);
    }
    return good({ values: { ...loaded.record.values, ...loaded.record.steps }, derived });
}
function summary(loaded) {
    const { run, workflow, workstream } = loaded.record;
    return { run, workflow, workstream };
}
function runValue(ctx, id, key) {
    const loaded = readRun(ctx, id);
    if (!loaded.ok)
        return loaded;
    if (key !== undefined)
        return valueOf(ctx, loaded.value, key);
    const all = allValues(ctx, loaded.value);
    return all.ok ? good({ ...summary(loaded.value), ...all.value }) : all;
}
/** `@run:<key>` in each typed argument, in one pass: a replaced value is not read again. */
function substituteRunRefs(ctx, loaded, args) {
    let failure = null;
    const replaced = args.map((arg) => arg.replace(/@run:([a-z_]+)/g, (match, key) => {
        let value = valueOf(ctx, loaded, key);
        // An empty prefix would make `-REVIEW.md` of a file name, an argument that reads as a flag (#7878).
        if (key === 'phase_file_prefix' && value.ok && value.value === '') {
            value = fail(ERROR_REASON.UNKNOWN_RUN_KEY, `the run ${loaded.record.run} has no value "${key}"`);
        }
        if (value.ok)
            return String(value.value);
        failure ??= value;
        return match;
    }));
    return failure ?? good(replaced);
}
/** The stored value of a flag that the call does not give. */
const unset = (flag) => (flag.type === 'value' ? null : flag.default ?? false);
/** Why the given arguments are not those of the run, or null. */
function resumeConflict(record, workflow, parsed, ws, code) {
    if (record.workflow !== workflow)
        return `it is a run of ${record.workflow}`;
    if (ws !== null && ws !== record.workstream)
        return 'the workstream differs';
    const grammar = grammarOf(workflow);
    for (const [key, value] of Object.entries(parsed.values)) {
        const positional = grammar.positionals.find((p) => p.key === key);
        const stored = record.values[key];
        const same = positional?.type === 'phase' ? samePhaseReference(String(value), String(stored), code) : value === stored;
        const kept = !Object.values(grammar.flags).some((f) => f.key === key && f.onResume !== 'keep');
        if (kept && !same)
            return `"${key}" differs`;
    }
    return null;
}
function continueRun(ctx, loaded, input, parsed, clock) {
    const code = projectCodeOf(ctx, loaded.record.workstream);
    const conflict = resumeConflict(loaded.record, input.workflow, parsed, parsed.ws ?? input.ws ?? null, code);
    if (conflict !== null) {
        return fail(ERROR_REASON.RESUME_CONFLICT, `the run ${loaded.record.run} cannot continue: ${conflict}`);
    }
    const grammar = grammarOf(input.workflow);
    const touched = updateRecord(loaded, (current) => {
        const values = { ...current.values };
        for (const flag of Object.values(grammar.flags)) {
            if (flag.onResume !== 'keep')
                values[flag.key] = parsed.values[flag.key] ?? unset(flag);
        }
        // The record is checked, so each field of its state is one of the grammar.
        const state = current.state === undefined ? undefined : Object.fromEntries(Object.entries(current.state).filter(([field]) => grammar.state?.[field]?.onContinue === 'keep'));
        return good({ ...current, values, ...(state === undefined ? {} : { state }), changed: new Date(clock.now()).toISOString() });
    });
    if (!touched.ok)
        return touched;
    const next = { ...loaded, record: touched.value };
    const all = allValues(ctx, next);
    return all.ok
        ? good({ ...summary(next), values: all.value.values, derived: all.value.derived, resumed: true, notices: [] })
        : all;
}
function isDirectory(dir) {
    try {
        return node_fs_1.default.statSync(dir).isDirectory();
    }
    catch {
        return false;
    }
}
/** The folder that a new run of this context writes to. `named` is the workstream that the call itself names. */
function newRunFolder(ctx, grammar, ws, named) {
    if (!isDirectory(planningRoot(ctx))) {
        if (grammar.project === 'optional') {
            return named === null ? good(homeRunsFolder()) : fail(ERROR_REASON.INVALID_ARGUMENT, `no workstream "${named}"`);
        }
        return fail(ERROR_REASON.USAGE, `no .planning folder here. Run ${(0, runtime_slash_cjs_1.runtimeCommand)(ctx.projectRoot, 'new-project')} first.`);
    }
    let planning;
    try {
        planning = planningDir(ctx, ws);
    }
    catch (error) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, messageOf(error));
    }
    if (ws !== null && !isDirectory(planning))
        return fail(ERROR_REASON.INVALID_ARGUMENT, `no workstream "${ws}"`);
    return good({ dir: node_path_1.default.join(planning, 'runs'), ws });
}
function removeOldRuns(folder, now) {
    for (const { record, file } of usableRuns([folder])) {
        if (now - Date.parse(record.changed) <= RETENTION_MS)
            continue;
        try {
            (0, shell_command_projection_cjs_1.platformRemoveSync)(file, {});
        }
        catch { /* another process removed it */ }
    }
}
/** `*` keeps each record out of git. An entry that is a link or says something else is replaced, not written through. */
function writeIgnoreFile(dir) {
    const file = node_path_1.default.join(dir, '.gitignore');
    const stat = lstatOrNull(file);
    if (stat?.isFile() && readSmallRegularFile(file, 64) === '*\n')
        return good(true);
    // A folder can hold the files of the user, so it is not removed.
    if (stat?.isDirectory())
        return fail(ERROR_REASON.RUN_UNUSABLE, `${file} is a folder and a file must be there. Move it, then start again.`);
    if (stat !== null)
        (0, shell_command_projection_cjs_1.platformRemoveSync)(file, {});
    (0, shell_command_projection_cjs_1.platformWriteSync)(file, '*\n');
    return good(true);
}
function createRun(ctx, input, parsed, clock) {
    const grammar = grammarOf(input.workflow);
    const ws = parsed.ws ?? input.ws ?? input.activeWs ?? null;
    const target = newRunFolder(ctx, grammar, ws, parsed.ws ?? input.ws ?? null);
    if (!target.ok)
        return target;
    const folder = target.value;
    const values = {};
    for (const flag of Object.values(grammar.flags)) {
        if (flag.required && parsed.values[flag.key] === undefined)
            return missingFlag(input.workflow, grammar, flag);
        values[flag.key] = parsed.values[flag.key] ?? unset(flag);
    }
    if (grammar.laneFlags)
        values['reviewers'] = parsed.values['reviewers'] ?? null;
    for (const sub of Object.values(grammar.subcommands ?? {}))
        values[sub.key] = parsed.values[sub.key] ?? null;
    for (const positional of grammar.positionals) {
        const value = parsed.values[positional.key];
        if (value === undefined && !positional.optional) {
            return fail(ERROR_REASON.MISSING_ARGUMENT, `${positional.usage} is missing. ${usageOf(input.workflow, grammar)}`);
        }
        values[positional.key] = value ?? null;
    }
    const now = clock.now();
    const time = new Date(now).toISOString();
    const run = `${input.workflow}-${node_crypto_1.default.randomBytes(8).toString('hex')}`;
    const record = {
        schema: 1, run, workflow: input.workflow, workstream: folder.ws, values, steps: {}, phase_folder: null, started: time, changed: time,
    };
    // Before the write: a folder that is refused leaves no record.
    const checked = checkedPhaseDir(ctx, record);
    if (!checked.ok)
        return checked;
    record.phase_folder = checked.value.folder;
    const file = node_path_1.default.join(folder.dir, `${run}.json`);
    let open;
    try {
        if (lstatOrNull(folder.dir)?.isSymbolicLink())
            return unusable(file, 'its folder is a link');
        (0, shell_command_projection_cjs_1.platformEnsureDir)(folder.dir);
        const written = locked(folder.dir, () => {
            const ignored = writeIgnoreFile(folder.dir);
            if (!ignored.ok)
                return ignored;
            removeOldRuns(folder, now);
            open = openRuns(ctx, folder, record);
            // Created private first: the replace keeps the mode of the file it replaces.
            node_fs_1.default.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
            writeRecord(file, record);
            return good(true);
        });
        if (!written.ok)
            return written;
    }
    catch (error) {
        return unusable(file, messageOf(error));
    }
    const all = allValues(ctx, { record, dir: folder.dir, file });
    if (!all.ok)
        return all;
    const notices = parsed.run === null ? [] : [`no record for ${parsed.run.slice(0, 80)}: a new run is started`];
    for (const other of open)
        notices.push(`open run ${other.record.run}: ${resumeLine(ctx, other.record)}`);
    return good({ run, workflow: input.workflow, workstream: folder.ws, values: all.value.values, derived: all.value.derived, resumed: false, notices });
}
/** The other runs of the same workflow and phase in the folder. A workflow without a phase has none. */
function openRuns(ctx, folder, record) {
    const phase = phaseOf(record);
    if (phase === '')
        return [];
    const code = projectCodeOf(ctx, record.workstream);
    return usableRuns([folder])
        .filter((other) => other.record.workflow === record.workflow && samePhaseReference(phaseOf(other.record), phase, code));
}
function startRun(ctx, input) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'startRun');
    const clock = input.clock ?? Date;
    const parsed = parseArguments(input.workflow, input.text, ctx.projectRoot);
    if (!parsed.ok)
        return parsed;
    const { ws, run } = parsed.value;
    if (ws !== null && input.ws && ws !== input.ws) {
        return fail(ERROR_REASON.FLAG_CONFLICT, `--ws is given as "${input.ws}" and as "${ws}"`);
    }
    if (run !== null) {
        const loaded = readRun(ctx, run);
        if (loaded.ok)
            return continueRun(ctx, loaded.value, input, parsed.value, clock);
        if (loaded.reason !== ERROR_REASON.RUN_NOT_FOUND)
            return loaded;
        // A record that is lost must not start a second run beside an open one of the same phase.
        const key = grammarOf(input.workflow).positionals.find((p) => p.type === 'phase')?.key;
        const phase = key === undefined ? undefined : parsed.value.values[key];
        if (typeof phase === 'string') {
            // A workstream that the call names has phases of its own.
            const named = ws ?? input.ws ?? null;
            const open = usableRuns(lookupFolders(ctx))
                .find((other) => other.record.workflow === input.workflow && (named === null || other.record.workstream === named)
                && samePhaseReference(phaseOf(other.record), phase, projectCodeOf(ctx, other.record.workstream)));
            if (open !== undefined) {
                return fail(ERROR_REASON.RUN_NOT_FOUND, `no run record for ${run.slice(0, 80)}. An open run of this phase is ${open.record.run}: ${printableArg(resumeLine(ctx, open.record))}`);
            }
        }
    }
    return createRun(ctx, input, parsed.value, clock);
}
function setRunValue(ctx, id, key, value, { clock = Date } = {}) {
    const loaded = readRun(ctx, id);
    if (!loaded.ok)
        return loaded;
    const { record } = loaded.value;
    const { steps } = grammarOf(record.workflow);
    if (!Object.hasOwn(steps, key)) {
        return fail(ERROR_REASON.UNKNOWN_RUN_KEY, `a run of ${record.workflow} stores no value "${key}"`);
    }
    const trimmed = value.trim();
    if (trimmed === '')
        return fail(ERROR_REASON.MISSING_ARGUMENT, `the value of "${key}" is empty`);
    const checked = textValue(key, trimmed);
    if (!checked.ok)
        return checked;
    if (steps[key]?.test(trimmed) === false) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `${key} does not take "${trimmed.slice(0, 80)}"`);
    }
    const written = updateRecord(loaded.value, (current) => good({
        ...current,
        steps: { ...current.steps, [key]: trimmed },
        changed: new Date(clock.now()).toISOString(),
    }));
    return written.ok ? good({ run: id, key, value: trimmed }) : written;
}
/**
 * The only writer of the typed state. `change` gets the newest state under the lock of the record, and its result
 * is checked as each read checks it. A refusal of `change`, or a bad result, leaves the file as it is.
 */
function updateRunState(ctx, id, change, { clock = Date } = {}) {
    const loaded = readRun(ctx, id);
    if (!loaded.ok)
        return loaded;
    const written = updateRecord(loaded.value, (current) => {
        const changed = change(current.state ?? {});
        if (!changed.ok)
            return changed;
        // Checked in the form that the file gives back.
        const state = JSON.parse(JSON.stringify(changed.value));
        const fault = stateFault(grammarOf(current.workflow), state);
        if (fault !== null)
            return fail(ERROR_REASON.INVALID_ARGUMENT, `the run ${id} is not changed: ${fault}`);
        return good({ ...current, state, changed: new Date(clock.now()).toISOString() });
    });
    return written.ok ? good(written.value.state) : written;
}
function listRuns(ctx) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'listRuns');
    return good(usableRuns(lookupFolders(ctx)).map(({ record }) => ({
        run: record.run,
        workflow: record.workflow,
        workstream: record.workstream,
        phase: phaseOf(record) || null,
        started: record.started,
        changed: record.changed,
        resume_command: resumeLine(ctx, record),
    })));
}
function endRun(ctx, id) {
    const loaded = readRun(ctx, id);
    if (!loaded.ok)
        return loaded;
    const { dir, file } = loaded.value;
    // Under the lock: a writer that has read the record would else write it again after the removal.
    return locked(dir, () => {
        try {
            (0, shell_command_projection_cjs_1.platformRemoveSync)(file, {});
        }
        catch (error) {
            return error.code === 'ENOENT' ? notFound(id) : unusable(file, messageOf(error));
        }
        return good({ run: id, ended: true });
    });
}
function resumeCommand(ctx, id) {
    const loaded = readRun(ctx, id);
    return loaded.ok ? good(resumeLine(ctx, loaded.value.record)) : loaded;
}
module.exports = {
    MAX_TEXT_BYTES,
    RETENTION_MS,
    parseArguments,
    startRun,
    readRun,
    runValue,
    setRunValue,
    updateRunState,
    listRuns,
    endRun,
    resumeCommand,
    substituteRunRefs,
    isDirectory,
};
