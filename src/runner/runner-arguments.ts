/*
 * Reads the command line of the exported bot runner.
 *
 * The exported script passes `--export <export.json>` and then every argument the user typed, so the options below
 * are what a user can add to the script. Each option takes its value as the next argument or after `=`, as in
 * `--environment Staging` or `--environment=Staging`.
 */
import { BotScriptRunnerOptions } from '../models/bot-script-models';

// Options that take a value, by option name; the value is the option's field in the runner options.
const VALUE_OPTIONS: Readonly<Record<string, 'environment' | 'exportPath' | 'hub' | 'reportsFolder'>> = {
    '--environment': 'environment',
    '--export': 'exportPath',
    '--hub': 'hub',
    '--reports': 'reportsFolder'
};

// Options that switch a behavior on, by option name; the value is the option's field in the runner options.
const SWITCH_OPTIONS: Readonly<Record<string, 'isHelp' | 'isOpenSkipped' | 'isParallel' | 'isReportSkipped' | 'isSequential'>> = {
    '--help': 'isHelp',
    '--no-open': 'isOpenSkipped',
    '--no-report': 'isReportSkipped',
    '--parallel': 'isParallel',
    '--sequential': 'isSequential',
    '-h': 'isHelp'
};

// Trailing slashes of an engine address, removed so routes join cleanly.
// Linear: one character with a single quantifier, anchored at the end.
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Converts runner command lines into runner options.
 */
export class RunnerArguments {
    /**
     * Reads the runner options from a command line.
     *
     * @param argumentsList - The command-line arguments after the runner file.
     * @returns The options, or the reason the command line is not valid.
     */
    public static convertFromArguments(argumentsList: string[]): RunnerArgumentsResult {
        const options: BotScriptRunnerOptions = {
            exportPath: '',
            isHelp: false,
            isOpenSkipped: false,
            isParallel: false,
            isReportSkipped: false,
            isSequential: false
        };

        // Walk the arguments: a switch sets its flag, a value option takes the text after = or the next argument.
        for (let index = 0; index < argumentsList.length; index++) {
            const argument = argumentsList[index];
            const separatorIndex = argument.indexOf('=');
            const name = separatorIndex > 0 ? argument.slice(0, separatorIndex) : argument;
            const switchField = SWITCH_OPTIONS[name];
            const valueField = VALUE_OPTIONS[name];

            // A switch takes no value, so `--parallel=yes` is refused instead of silently read.
            const isSwitch = switchField !== undefined;

            if (isSwitch && separatorIndex > 0) {
                return { error: `The option '${name}' takes no value.` };
            }

            if (isSwitch) {
                options[switchField] = true;

                continue;
            }

            // Anything else must be a known value option.
            if (valueField === undefined) {
                return { error: `Unknown option '${argument}'. Run the script with --help to list the options.` };
            }

            // Take the inline value, or the next argument when it is not another option.
            const isInline = separatorIndex > 0;
            const nextArgument = argumentsList[index + 1];
            const isNextValue = nextArgument !== undefined && !nextArgument.startsWith('--');

            if (!isInline && !isNextValue) {
                return { error: `The option '${name}' needs a value.` };
            }

            // Step past the value argument, so the loop does not read it as an option.
            if (!isInline) {
                index++;
            }

            options[valueField] = isInline ? argument.slice(separatorIndex + 1) : nextArgument;
        }

        // Help needs nothing else; a run needs its export file and a valid engine address.
        if (options.isHelp) {
            return { options, error: '' };
        }

        return RunnerArguments.testOptions(options);
    }

    /**
     * Returns the help text of an exported script.
     *
     * @param scriptName - The script file name, as the user calls it.
     * @returns The usage line and one line per option.
     */
    public static getHelpText(scriptName: string): string {
        return [
            `Usage: ${scriptName} [options]`,
            '',
            'Runs the exported bots and writes run.json, one report per bot or data row, and an Allure report.',
            '',
            'Options:',
            '  --environment <name>  Run under another environment than the one chosen at export ("" for none).',
            '  --hub <url>           Send the bots to another engine than the manifest names.',
            '  --parallel            Run the bots with one worker per CPU.',
            '  --sequential          Run the bots one after another, even when the exported plan runs them in parallel.',
            '  --no-report           Write the Allure results but skip the HTML report.',
            '  --no-open             Leave the HTML report closed; by default it opens in the browser at the end.',
            '  --reports <folder>    Write the run folders to another folder than reports/ beside the script.',
            '  --help                Show this help.',
            '',
            'Exit codes: 0 every bot passed (warnings included), 1 a bot failed, broke, or was stopped, 2 nothing ran.'
        ].join('\n');
    }

    // Checks the options of a run: the export file is required, and an engine address must be an http(s) URL. A
    // valid address loses its trailing slashes, so routes join cleanly.
    private static testOptions(options: BotScriptRunnerOptions): RunnerArgumentsResult {
        // The script always passes --export; a missing one means the runner was called by hand.
        if (options.exportPath.trim() === '') {
            return { error: 'The option --export <export.json> is missing; run the exported script instead of the runner.' };
        }

        // A run is either parallel or one bot at a time; asking for both is a typo, not a choice.
        if (options.isParallel && options.isSequential) {
            return { error: 'The options --parallel and --sequential cannot be used together.' };
        }

        // A run without an engine override is complete.
        if (options.hub === undefined) {
            return { options, error: '' };
        }

        // Accept only an http or https address, so a typo fails here instead of as a broken bot per test.
        let protocol = '';

        try {
            protocol = new URL(options.hub).protocol;
        } catch {
            // Not a URL; reported below with the protocol check.
        }

        if (protocol !== 'http:' && protocol !== 'https:') {
            return { error: `The option --hub needs an http or https address, such as http://localhost:9944; got '${options.hub}'.` };
        }

        options.hub = options.hub.replace(TRAILING_SLASHES_PATTERN, '');

        return { options, error: '' };
    }
}

// Compile-time contracts stay after the executable code, interfaces precede type aliases, and
// local dependency chains take priority over A-Z sorting.

/**
 * The result of reading a command line: the options, or the reason the command line is not valid.
 */
export interface RunnerArgumentsResult {
    /** The options read; undefined when the command line is not valid. */
    options?: BotScriptRunnerOptions;

    /** The reason the command line is not valid; empty when it is. */
    error: string;
}
