"use strict";
/**
 * Private temporary folders — the one owner of every GSD folder below the
 * temporary directory of the system.
 *
 * A folder is used when lstat shows a real folder, the owner is the current
 * user, and users other than the owner and the group cannot write to it; its
 * mode is then 0700. Windows (and a host with no getuid) has no owner or mode
 * to check: the folder keeps its name and no check is made. A temporary
 * directory that others can write to, with no sticky bit, is not used.
 * os.tmpdir() is resolved on each call, never once at load (#6333).
 * hooks/lib/private-temp.js is the copy for hooks. Both copies have
 * privateTempDir, usePrivateDir, ownFileState and unusableFolderMessage, held
 * to one table by tests/private-temp.test.cjs. contextTempDir and the context
 * file functions are in the hook copy only; ownFileRefusal is in this copy only.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
function currentUid() {
    return process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;
}
function lstatOrNull(target) {
    try {
        return node_fs_1.default.lstatSync(target);
    }
    catch {
        return null;
    }
}
/** Whether `dir` is a private folder of `uid`. An accepted folder is set to mode 0700. */
function isPrivate(dir, uid) {
    let st = lstatOrNull(dir);
    if (!st || !st.isDirectory() || st.uid !== uid || (st.mode & 0o002) !== 0)
        return false;
    if ((st.mode & 0o777) !== 0o700) {
        try {
            node_fs_1.default.chmodSync(dir, 0o700);
        }
        catch {
            return false;
        }
        st = lstatOrNull(dir);
    }
    return st !== null && st.isDirectory() && st.uid === uid && (st.mode & 0o777) === 0o700;
}
/**
 * Whether the folder `dir` can be used. With `create`, an absent one is made
 * with mode 0700; its parent must be there.
 */
function usePrivateDir(dir, { create = true } = {}) {
    const uid = currentUid();
    if (uid === null) {
        if (create)
            node_fs_1.default.mkdirSync(dir, { recursive: true });
        return true;
    }
    if (create) {
        try {
            node_fs_1.default.mkdirSync(dir, { mode: 0o700 });
        }
        catch (err) {
            // Something is there, perhaps made by a second process just now: check it.
            if (err.code !== 'EEXIST')
                throw err;
        }
    }
    return isPrivate(dir, uid);
}
function unusableFolderMessage(dirs) {
    return `GSD cannot use ${dirs.join(' or ')}: a temporary folder of GSD must be a real folder of the current user ` +
        'that other users cannot write to. Remove or rename what is there, or set TMPDIR to a folder of your own ' +
        'on a file system that keeps file modes.';
}
/**
 * Whether other users can replace an entry of the folder `dir`: they can write
 * to it and it has no sticky bit. A link is judged by its target.
 */
function entriesCanBeReplaced(dir) {
    try {
        const { mode } = node_fs_1.default.statSync(dir);
        return (mode & 0o002) !== 0 && (mode & 0o1000) === 0;
    }
    catch {
        return false;
    }
}
function unusableTmpMessage(tmp) {
    return `GSD cannot use ${tmp}: other users can write to it and it has no sticky bit. ` +
        'Set TMPDIR to a folder of your own on a file system that keeps file modes.';
}
function privateTempDir(name, { create = true } = {}) {
    const tmp = node_os_1.default.tmpdir();
    const plain = node_path_1.default.join(tmp, name);
    const uid = currentUid();
    if (uid === null) {
        if (create)
            node_fs_1.default.mkdirSync(plain, { recursive: true });
        return plain;
    }
    if (create)
        node_fs_1.default.mkdirSync(tmp, { recursive: true });
    if (entriesCanBeReplaced(tmp)) {
        if (create)
            throw new Error(unusableTmpMessage(tmp));
        return null;
    }
    const own = node_path_1.default.join(tmp, `${name}-${uid}`);
    if (isPrivate(own, uid))
        return own;
    if (!create)
        return isPrivate(plain, uid) ? plain : null;
    if (usePrivateDir(plain))
        return plain;
    if (usePrivateDir(own))
        return own;
    throw new Error(unusableFolderMessage([plain, own]));
}
/** What is at `file`: nothing, a regular file of the current user, or something else. */
function ownFileState(file) {
    const st = lstatOrNull(file);
    if (!st)
        return 'absent';
    const uid = currentUid();
    if (uid === null)
        return 'own';
    return st.isFile() && st.uid === uid ? 'own' : 'other';
}
/** Whether lstat shows a real folder of `uid` at `dir`, whatever its mode. */
function isOwnFolder(dir, uid) {
    const st = lstatOrNull(dir);
    return st !== null && st.isDirectory() && st.uid === uid;
}
/**
 * Why a file of the current user at `<name>-<uid>/<sub>/<file>` or
 * `<name>/<sub>/<file>` below the temporary directory is refused, or null. With
 * no such file there is nothing to refuse. A file behind a link, or in a folder
 * of another user, is no such file.
 */
function ownFileRefusal(name, sub, file) {
    const uid = currentUid();
    if (uid === null)
        return null;
    const tmp = node_os_1.default.tmpdir();
    for (const base of [node_path_1.default.join(tmp, `${name}-${uid}`), node_path_1.default.join(tmp, name)]) {
        const dir = node_path_1.default.join(base, sub);
        if (!isOwnFolder(base, uid) || !isOwnFolder(dir, uid) || ownFileState(node_path_1.default.join(dir, file)) !== 'own')
            continue;
        if (entriesCanBeReplaced(tmp))
            return unusableTmpMessage(tmp);
        const refused = [base, dir].find((folder) => !isPrivate(folder, uid));
        if (refused !== undefined)
            return unusableFolderMessage([refused]);
    }
    return null;
}
module.exports = {
    usePrivateDir,
    privateTempDir,
    ownFileState,
    ownFileRefusal,
    unusableFolderMessage,
};
