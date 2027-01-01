'use strict';
/**
 * Command Roster Module
 *
 * Read-only helper for discovering canonical commands/gsd command stems and
 * applying the shared GSD slash-command namespace transform.
 */
// The names ship with the compiled code (#6054): a local install holds no command file to list,
// and a rewrite with no names changes nothing. scripts/gen-command-names.cjs writes the module
// from commands/gsd/, and `--check` keeps it in step.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6054 generated .cjs, no typed import
const { COMMAND_NAMES } = require('./command-names.generated.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const slashCommandTransformer = require('../../../scripts/fix-slash-commands.cjs');
function readGsdCommandNames() {
    return [...COMMAND_NAMES];
}
module.exports = {
    readGsdCommandNames,
    transformContentToHyphen: slashCommandTransformer.transformContentToHyphen,
    transformContent: slashCommandTransformer.transformContent,
    buildPattern: slashCommandTransformer.buildPattern,
    buildColonPattern: slashCommandTransformer.buildColonPattern,
};
