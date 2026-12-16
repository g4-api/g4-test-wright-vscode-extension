/*
 * Tests the command line of the exported bot runner: the options a user adds to an exported script.
 */
import * as assert from 'node:assert/strict';

import { RunnerArguments } from '../../runner/runner-arguments';

describe('RunnerArguments.convertFromArguments', () => {
    it('reads every option, with the value as the next argument or after =', () => {
        const argumentsList = ['--export', 'e.json', '--environment=Staging', '--hub', 'http://hub:9944/', '--reports', 'out', '--parallel', '--no-report', '--no-open'];

        const { options, error } = RunnerArguments.convertFromArguments(argumentsList);

        assert.equal(error, '');
        assert.deepEqual(options, {
            exportPath: 'e.json',
            environment: 'Staging',
            hub: 'http://hub:9944',
            reportsFolder: 'out',
            isHelp: false,
            isOpenSkipped: true,
            isParallel: true,
            isReportSkipped: true,
            isSequential: false
        });
    });

    it('reads --sequential, which runs a parallel plan one bot at a time', () => {
        const { options, error } = RunnerArguments.convertFromArguments(['--export', 'e.json', '--sequential']);

        assert.equal(error, '');
        assert.equal(options?.isSequential, true);
        assert.equal(options?.isParallel, false);
    });

    it('keeps an empty environment, which runs without one', () => {
        const { options } = RunnerArguments.convertFromArguments(['--export', 'e.json', '--environment', '']);

        assert.equal(options?.environment, '');
    });

    it('answers help without an export file', () => {
        for (const helpOption of ['--help', '-h']) {
            const { options, error } = RunnerArguments.convertFromArguments([helpOption]);

            assert.equal(error, '');
            assert.equal(options?.isHelp, true);
        }
    });

    it('refuses unknown options, missing values, an option as a value, a switch with a value, and a missing export file', () => {
        const cases: [string[], RegExp][] = [
            [['--export', 'e.json', '--fast'], /Unknown option '--fast'/],
            [['--export', 'e.json', '--hub'], /'--hub' needs a value/],
            [['--export', 'e.json', '--environment', '--parallel'], /'--environment' needs a value/],
            [['--export', 'e.json', '--parallel=yes'], /'--parallel' takes no value/],
            [['--export', 'e.json', '--parallel', '--sequential'], /--parallel and --sequential cannot be used together/],
            [['--parallel'], /--export <export.json> is missing/]
        ];

        for (const [argumentsList, pattern] of cases) {
            const { options, error } = RunnerArguments.convertFromArguments(argumentsList);

            assert.equal(options, undefined);
            assert.match(error, pattern);
        }
    });

    it('refuses an engine address that is not http or https', () => {
        for (const hub of ['localhost:9944', 'ftp://hub', 'not a url']) {
            const { options, error } = RunnerArguments.convertFromArguments(['--export', 'e.json', '--hub', hub]);

            assert.equal(options, undefined);
            assert.match(error, /--hub needs an http or https address/);
        }
    });

    it('lists every option in the help text under the script name', () => {
        const helpText = RunnerArguments.getHelpText('run-smoke.cmd');

        assert.match(helpText, /^Usage: run-smoke\.cmd \[options\]/);

        for (const option of ['--environment', '--hub', '--parallel', '--no-report', '--no-open', '--sequential', '--reports', '--help']) {
            assert.ok(helpText.includes(option), option);
        }
    });
});
