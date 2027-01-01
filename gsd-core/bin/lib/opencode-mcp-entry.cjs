"use strict";
/**
 * The MCP server entry GSD's installer writes: `mcp.gsd` (or the 2.x native `mcp.servers.gsd`) of OpenCode, and
 * `mcpServers.gsd` of the hosts that use that key. One owner for "is this entry ours" and for "what it must be now",
 * so install, uninstall and migration 011 cannot drift apart (#5333, #5338; epic #5331, #7875).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.GSD_MCP_NO_PROMPTS_FLAG = void 0;
exports.isGsdMcpEntry = isGsdMcpEntry;
exports.isGsdMcpServerEntry = isGsdMcpServerEntry;
exports.nextGsdMcpCommand = nextGsdMcpCommand;
exports.hasNoPromptsFlag = hasNoPromptsFlag;
exports.withNoPromptsFlag = withNoPromptsFlag;
const package_identity_cjs_1 = require("./package-identity.cjs");
/** Withholds the MCP prompt catalog: OpenCode turns MCP prompts into `<server>:<prompt>` slash commands. */
exports.GSD_MCP_NO_PROMPTS_FLAG = '--no-prompts';
// The installer writes the absolute path of node; a bare or relative `node` is an entry of the user.
// A version manager or a distribution can put the version in the name: node22, node-22, node-v22.1.0.
const NODE_RUNNER_RE = /^(?:\/|[A-Za-z]:\/)(?:.*\/)?node(?:js|(?:-v?)?\d+(?:\.\d+)*)?(?:\.exe)?$/i;
const INSTALLED_SERVER_RE = /^(?:\/|[A-Za-z]:\/).*\/gsd-core\/bin\/gsd-mcp-server\.cjs$/;
const slashed = (value) => (typeof value === 'string' ? value.replace(/\\/g, '/') : '');
/** The `npx` form: `npx -y -p <package>[@<version>] gsd-mcp-server`. */
function isNpxForm(argv) {
    const [bin, yes, pick, pkg, name, ...rest] = argv;
    return (bin === 'npx' && yes === '-y' && pick === '-p' && name === 'gsd-mcp-server' &&
        typeof pkg === 'string' && (pkg === package_identity_cjs_1.PACKAGE_NAME || pkg.startsWith(`${package_identity_cjs_1.PACKAGE_NAME}@`)) && isFlagTail(rest));
}
/** The installed form: `<node> <configuration folder>/gsd-core/bin/gsd-mcp-server.cjs`. */
function isInstalledForm(argv) {
    const [runner, server, ...rest] = argv;
    return NODE_RUNNER_RE.test(slashed(runner)) && INSTALLED_SERVER_RE.test(slashed(server)) && isFlagTail(rest);
}
function isFlagTail(rest) {
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the server command line GSD writes, not argv
    return rest.length === 0 || (rest.length === 1 && rest[0] === exports.GSD_MCP_NO_PROMPTS_FLAG);
}
/**
 * True when `argv` is a command line the installer writes, in one of its two forms and with nothing added. A
 * command the user edited or defined does not match.
 */
function isGsdMcpCommand(argv) {
    return isNpxForm(argv) || isInstalledForm(argv);
}
/**
 * True when `entry` is the OpenCode entry the installer writes. Recognizes both generations' shapes (`enabled` on
 * 1.x, `disabled` on 2.x) because it keys only on `type` and `command`.
 */
function isGsdMcpEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        return false;
    const e = entry;
    return e.type === 'local' && Array.isArray(e.command) && isGsdMcpCommand(e.command);
}
/** True when `entry` is the `mcpServers.gsd` entry (`command` and `args`) the installer writes. */
function isGsdMcpServerEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        return false;
    const e = entry;
    return typeof e.command === 'string' && Array.isArray(e.args) && isGsdMcpCommand([e.command, ...e.args]);
}
/**
 * The command line an install must write, or null when it must write nothing.
 *
 * `existing` is the command of an entry GSD wrote, or null when there is no entry. A global install starts the
 * installed server: `installed` is `[node, server file]`, or null where the install has no server file, and then
 * the entry stays as it is. A local install keeps `npx`, because a shared project holds the entry. A
 * `--no-prompts` of the entry stays.
 */
function nextGsdMcpCommand(existing, { isGlobal, installed, noPrompts }) {
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the server command line GSD writes, not argv
    const flag = noPrompts || (existing !== null && existing.includes(exports.GSD_MCP_NO_PROMPTS_FLAG));
    const flags = flag ? [exports.GSD_MCP_NO_PROMPTS_FLAG] : [];
    let next;
    if (isGlobal) {
        next = installed === null ? null : [...installed, ...flags];
    }
    else if (existing !== null && isNpxForm(existing)) {
        next = null;
    }
    else {
        next = ['npx', '-y', '-p', package_identity_cjs_1.PACKAGE_NAME, 'gsd-mcp-server', ...flags];
    }
    const unchanged = next !== null && existing !== null && next.length === existing.length && next.every((a, i) => a === existing[i]);
    return unchanged ? null : next;
}
/** True when the entry already carries the no-prompts flag. */
function hasNoPromptsFlag(entry) {
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the server command line GSD writes, not argv
    return entry.command.includes(exports.GSD_MCP_NO_PROMPTS_FLAG);
}
/** The entry with `--no-prompts` appended to its command (other fields untouched). */
function withNoPromptsFlag(entry) {
    return hasNoPromptsFlag(entry) ? entry : { ...entry, command: [...entry.command, exports.GSD_MCP_NO_PROMPTS_FLAG] };
}
