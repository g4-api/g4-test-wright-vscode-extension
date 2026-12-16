/*
 * Entry file of the exported bot runner (dist/g4-bot-runner.js).
 *
 * An exported script runs `node g4-bot-runner.js --export <export.json> [options]` and passes the runner's exit code
 * on. Ctrl+C (or a termination signal) stops the run the way Test Wright's Stop does, so the bots end on the engine
 * and run.json still records them; a second Ctrl+C ends the runner at once. A Ctrl+C after the bots finished, while
 * the report is written, ends the runner with the run's own exit code.
 */
import { spawn } from 'node:child_process';

import {
    BotScriptRunner,
    EXIT_CODE_FAILED,
    EXIT_CODE_NOT_RUN
} from './bot-script-runner';

// The environment variable the exported script sets to its own file name, for the help text.
const SCRIPT_NAME_VARIABLE = 'G4_SCRIPT_NAME';

// The environment variable CI services set (GitHub Actions, Azure Pipelines, GitLab, Jenkins with the plugin); no one
// reads a browser there, so the report is not opened.
const CI_VARIABLE = 'CI';

// The script name the help text shows when the runner is called without its script.
const DEFAULT_SCRIPT_NAME = 'run-<name>';

/**
 * Opens a file with the program the system assigns to it: Explorer's file association on Windows, `open` on macOS, and
 * `xdg-open` on Linux.
 *
 * @param filePath - The file to open; the report page opens in the default browser.
 *
 * @remarks
 * The opener runs detached with no console, so closing the script's window leaves the browser open. A missing opener
 * is a warning only: the run already finished and the report path is printed.
 */
function openFile(filePath: string): void {
    // Pick the system's opener; each one hands the file to its default program and returns at once.
    const openers: Partial<Record<NodeJS.Platform, string>> = { darwin: 'open', win32: 'explorer.exe' };
    const opener = openers[process.platform] ?? 'xdg-open';

    // Start it apart from the runner, and report an opener that cannot start instead of failing the run.
    const child = spawn(opener, [filePath], { detached: true, stdio: 'ignore' });

    child.on('error', (error) => {
        process.stderr.write(`The Allure report could not be opened (${error.message}); open it from the path above.\n`);
    });
}

/**
 * Runs the runner with the process values and sets the process exit code.
 *
 * @remarks
 * Writes every console line straight to the process streams, so a CI log keeps them in order and in real time.
 */
function startRunner(): void {
    // Give the runner the real process: its console, its Node runtime, the folder the user ran the script from, and
    // whether a user is there to read the report (anywhere but a CI job).
    const ciValue = (process.env[CI_VARIABLE] ?? '').trim().toLowerCase();
    const isCi = ciValue !== '' && ciValue !== 'false' && ciValue !== '0';
    const runner = new BotScriptRunner({
        isInteractive: !isCi,
        nodePath: process.execPath,
        openFile,
        workingFolder: process.cwd(),
        writeErrorLine: (text) => process.stderr.write(`${text}\n`),
        writeLine: (text) => process.stdout.write(`${text}\n`)
    });

    // Count the stop signals: the first stops the run, the second quits.
    let stopRequestCount = 0;

    // Stops the run on the first signal and lets it finish its records. Quits at once on the second signal, after the
    // bots finished (with their exit code), or before any run started.
    const onStopSignal = (): void => {
        stopRequestCount++;

        // Quit at once on a second signal: the user does not want to wait for the records.
        if (stopRequestCount > 1) {
            process.exit(EXIT_CODE_FAILED);
        }

        // Quit with the run's own result when the bots already finished and only the report is being written.
        const finishedExitCode = runner.getFinishedExitCode();

        if (finishedExitCode !== null) {
            process.exit(finishedExitCode);
        }

        // Quit when nothing runs yet, because there is nothing to stop and nothing ran.
        if (!runner.stop()) {
            process.exit(EXIT_CODE_NOT_RUN);
        }

        process.stdout.write('Stopping the run: the bots in flight are stopped on the engine. Press Ctrl+C again to quit at once.\n');
    };

    // Hands the runner's exit code to the script.
    const onRunnerFinished = (exitCode: number): void => {
        process.exitCode = exitCode;
    };

    // Reports an unexpected failure; it ran nothing a caller can trust.
    const onRunnerFailed = (error: unknown): void => {
        const message = error instanceof Error ? error.message : 'Unknown error.';

        process.stderr.write(`The runner failed: ${message}\n`);
        process.exitCode = EXIT_CODE_NOT_RUN;
    };

    // Listen for Ctrl+C and termination before the run starts, so the first bot can already be stopped.
    process.on('SIGINT', onStopSignal);
    process.on('SIGTERM', onStopSignal);

    // Run the call with the script's own name for the help text.
    const scriptName = process.env[SCRIPT_NAME_VARIABLE] || DEFAULT_SCRIPT_NAME;

    runner.invoke(process.argv.slice(2), scriptName).then(onRunnerFinished, onRunnerFailed);
}

startRunner();
