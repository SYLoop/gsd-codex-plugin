"use strict";
/**
 * Run command router (#7877): `gsd_run run <verb>`. It reads the arguments and standard input, calls
 * run-context.cjs, and is what turns a failure value into error().
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: io.cjs is an export= CommonJS module
const io = require("./io.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: command-routing-hub.cjs is an export= CommonJS module
const commandRoutingHub = require("./command-routing-hub.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: cjs-command-router-adapter.cjs is an export= CommonJS module
const cjsCommandRouterAdapter = require("./cjs-command-router-adapter.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: command-arg-projection.cjs is an export= CommonJS module
const projection = require("./command-arg-projection.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: cli-surface.cjs is an export= CommonJS module
const cliSurface = require("./cli-surface.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: run-context.cjs is an export= CommonJS module
const runContext = require("./run-context.cjs");
const { output, ERROR_REASON } = io;
const { makeInvalidArgs } = commandRoutingHub;
const { routeHubCommandFamily } = cjsCommandRouterAdapter;
const { parseNamedArgsOrExit, positionalWords } = projection;
const { specFor } = cliSurface;
/** Reads no more than the limit and a little over, so that a longer text is refused and not held. */
function readBounded() {
    const chunk = Buffer.alloc(8192);
    const parts = [];
    let size = 0;
    while (size <= runContext.MAX_TEXT_BYTES + 1) {
        let read;
        try {
            read = node_fs_1.default.readSync(0, chunk, 0, chunk.length, null);
        }
        catch (error) {
            const code = error.code;
            if (code === 'EAGAIN')
                continue;
            if (code === 'EOF')
                break;
            throw error;
        }
        if (read === 0)
            break;
        parts.push(Buffer.from(chunk.subarray(0, read)));
        size += read;
    }
    return Buffer.concat(parts).toString('utf8');
}
function routeRunCommand({ args, cwd, raw, error, ctx, workstreamContext, _stdin }) {
    const context = ctx;
    const invalid = (reason, message) => makeInvalidArgs('run', message, reason);
    const flagsOf = (verb) => parseNamedArgsOrExit(args, specFor(`run.${verb}`), error);
    const wordOf = (verb) => positionalWords(args, specFor(`run.${verb}`), 2)[0];
    const stdinText = () => {
        const stdin = _stdin ?? { isTTY: process.stdin.isTTY };
        if (stdin.isTTY)
            return null;
        // The one line break that a heredoc adds is not part of the text.
        return (stdin.read ?? readBounded)().replace(/\r?\n$/, '');
    };
    /** A verb of one existing run: refuses without `--run`, or with a global `--ws` that is not the run's. */
    const ofRun = (verb, body) => {
        const flags = flagsOf(verb);
        const id = workstreamContext?.runId;
        if (!id)
            return invalid(ERROR_REASON.MISSING_ARGUMENT, `run ${verb} requires --run <id>`);
        if (workstreamContext?.source === 'cli') {
            const loaded = runContext.readRun(context, id);
            if (loaded.ok && loaded.value.record.workstream !== workstreamContext.ws) {
                return invalid(ERROR_REASON.FLAG_CONFLICT, `--ws "${String(workstreamContext.ws)}" is not the workstream of the run ${id}`);
            }
        }
        return body(id, flags);
    };
    /** The refusal of a global `--run` by a verb that has no run yet. */
    const noRun = (verb) => invalid(ERROR_REASON.INVALID_ARGUMENT, `run ${verb} takes no global --run: a run id belongs in the text of the arguments (--stdin, or after --)`);
    function emit(result, shape) {
        return result.ok ? shape(result.value) : invalid(result.reason, result.message);
    }
    routeHubCommandFamily({
        family: 'run',
        args,
        subcommands: ['start', 'get', 'set', 'resume-command', 'list', 'end'],
        handlers: {
            start: () => {
                if (workstreamContext?.runId)
                    return noRun('start');
                const flags = flagsOf('start');
                const workflow = wordOf('start');
                if (workflow === undefined)
                    return invalid(ERROR_REASON.MISSING_ARGUMENT, 'Usage: run start <workflow> --stdin | -- <arguments>');
                const words = flags['--'];
                const text = flags['stdin'] === true ? stdinText() : words.join(' ');
                if (text === null)
                    return invalid(ERROR_REASON.MISSING_ARGUMENT, '--stdin reads a pipe or a heredoc, and standard input is a terminal');
                const cli = workstreamContext?.source === 'cli';
                return emit(runContext.startRun(context, {
                    workflow,
                    text,
                    ws: cli ? workstreamContext?.ws : null,
                    activeWs: cli ? null : workstreamContext?.ws,
                }), (value) => output(value, raw));
            },
            get: () => ofRun('get', (id) => {
                const key = wordOf('get');
                return emit(runContext.runValue(context, id, key), (value) => output(value, raw || key !== undefined, String(value)));
            }),
            set: () => ofRun('set', (id, flags) => {
                const key = flags['key'];
                if (typeof key !== 'string' || key === '')
                    return invalid(ERROR_REASON.MISSING_ARGUMENT, 'run set requires --key <key>');
                const given = typeof flags['value'] === 'string' ? flags['value'] : null;
                if (given !== null && flags['stdin'] === true)
                    return invalid(ERROR_REASON.FLAG_CONFLICT, 'run set takes --value or --stdin, not both');
                const value = given ?? (flags['stdin'] === true ? stdinText() : null);
                if (value === null)
                    return invalid(ERROR_REASON.MISSING_ARGUMENT, 'run set requires --value <v> or --stdin from a pipe');
                return emit(runContext.setRunValue(context, id, key, value), (written) => output(written, raw));
            }),
            'resume-command': () => ofRun('resume-command', (id) => emit(runContext.resumeCommand(context, id), (line) => output(line, true, line))),
            list: () => {
                if (workstreamContext?.runId)
                    return noRun('list');
                flagsOf('list');
                return emit(runContext.listRuns(context), (runs) => output({ runs }, raw));
            },
            end: () => ofRun('end', (id) => emit(runContext.endRun(context, id), (value) => output(value, raw))),
        },
        unknownMessage: (subcommand, available) => `Unknown run subcommand. Available: ${available.join(', ')}`,
        error,
        cwd,
        raw,
    });
}
module.exports = {
    routeRunCommand,
};
