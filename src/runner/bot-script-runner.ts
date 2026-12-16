/*
 * Runs the bots of an exported script, the way Test Wright runs them.
 *
 * The exported script (run-<name>.cmd or .sh) starts this runner on the sandbox Node with its export.json. The runner
 * finds the export's bots as Test Wright lists them, runs them through the shared RunEngine (data rows, reports,
 * run.json, Allure results), generates an air-gapped single-file Allure report with the Allure CLI of the sandbox
 * Node folder, and ends with an exit code a CI job or a scheduler can act on.
 *
 * Nothing here uses VS Code: the runner is bundled into dist/g4-bot-runner.js and copied into every export.
 */
import * as path from 'node:path';

import { existsSync } from 'node:fs';

import { G4Client } from '../clients/g4-client';

import { JsonReader } from '../extensions/json-reader';
import { ProjectLayout } from '../extensions/project-layout';

import {
    BotScriptExport,
    BotScriptPlan,
    BotScriptRunnerOptions
} from '../models/bot-script-models';
import {
    BotTest,
    RunRequest,
    RunSummary,
    RunTest
} from '../models/test-wright-models';

import { AllureCli } from '../services/allure-cli';
import { AllureConverter } from '../services/allure-converter';
import { BotsDiscoveryService } from '../services/bots-discovery-service';
import { BrandingService } from '../services/branding-service';
import { RunEngine } from '../services/run-engine';

import { RunnerArguments } from './runner-arguments';

/**
 * The exit code when every bot passed; warnings count as passed, as in Test Wright.
 */
export const EXIT_CODE_PASSED = 0;

/**
 * The exit code when a bot or data row failed, broke, or was stopped.
 */
export const EXIT_CODE_FAILED = 1;

/**
 * The exit code when nothing ran: a bad command line or export, no bots, or an engine that does not answer.
 */
export const EXIT_CODE_NOT_RUN = 2;

// The file type the export command writes into export.json.
const EXPORT_FILE_TYPE = 'g4-test-wright-export';

// The export.json fields the runner reads as text; a file without one of them is refused as damaged.
const EXPORT_TEXT_FIELDS = ['botsFolder', 'environment', 'environmentsFolder', 'manifestPath', 'mode', 'name', 'target'];

// The plan item fields the runner reads as text; an item without one of them makes the plan damaged.
const PLAN_ITEM_TEXT_FIELDS = ['id', 'key', 'name', 'path', 'suite'];

// Where the Allure CLI sits next to the Node runtime: in the Node folder on Windows, under lib on Linux and macOS.
const ALLURE_CLI_CANDIDATES = [
    path.join('node_modules', 'allure', 'cli.js'),
    path.join('..', 'lib', 'node_modules', 'allure', 'cli.js')
];

/**
 * Runs one exported script call.
 */
export class BotScriptRunner {
    // The run engine of the current run; null before the run starts, so a stop before then has nothing to end.
    private _engine: RunEngine | null = null;

    // The exit code of the finished run; null until the run has ended, while the report may still be written.
    private _finishedExitCode: number | null = null;

    // The host values the runner uses: its console, the Node runtime, and the folder the user ran the script from.
    private readonly _host: BotScriptRunnerHost;

    /**
     * Creates a runner.
     *
     * @param host - The console, the Node runtime, and the working folder of this call.
     */
    constructor(host: BotScriptRunnerHost) {
        this._host = host;
    }

    /**
     * Finds the Allure 3 CLI that ships beside a Node runtime.
     *
     * @param nodePath - The Node executable that runs the runner.
     * @returns The CLI entry file, or an empty string when the Node folder holds none.
     */
    public static findAllureCli(nodePath: string): string {
        // Look in the Node folder layouts of every platform, first match wins.
        const nodeFolder = path.dirname(nodePath);
        const candidates = ALLURE_CLI_CANDIDATES.map((candidate) => path.resolve(nodeFolder, candidate));

        return candidates.find((candidate) => existsSync(candidate)) ?? '';
    }

    /**
     * Picks the bots an export runs from the bots its bots root holds.
     *
     * @param tests - The bots of the bots root, sorted as Test Wright lists them.
     * @param exportFile - The export, which names its bot or folder relative to the bots root.
     * @returns The exported bot, or the bots of the exported folder and its subfolders, in the same order.
     */
    public static findExportedTests(tests: BotTest[], exportFile: BotScriptExport): BotTest[] {
        // An export of the whole bots root runs every bot.
        const target = exportFile.target;

        if (target === '') {
            return tests;
        }

        // A folder runs every bot below it; a bot file runs alone.
        const folderPrefix = `${target}/`;

        return exportFile.isFolder
            ? tests.filter((test) => test.id.startsWith(folderPrefix))
            : tests.filter((test) => test.id === target);
    }

    /**
     * Maps a run summary to the runner's exit code.
     *
     * @param summary - The summary of a finished run.
     * @returns 0 when every execution passed (warnings included), 1 when one failed, broke, or was stopped, and 2 when
     * the run itself failed before it could record its bots.
     */
    public static getExitCode(summary: RunSummary): number {
        // A run without its run.json never recorded its bots.
        if (summary.runFile === '') {
            return EXIT_CODE_NOT_RUN;
        }

        // A failed, broken, or stopped execution fails the call; warnings pass, as Test Wright counts them.
        const { tally } = summary;
        const isProblemCounted = tally.failed + tally.broken + tally.canceled > 0;
        const isProblem = isProblemCounted || summary.canceled;

        return isProblem ? EXIT_CODE_FAILED : EXIT_CODE_PASSED;
    }

    /**
     * Returns whether a run goes parallel: --parallel or --sequential decide, otherwise the exported plan's Parallel
     * Tests toggle; a bot or folder export runs one bot at a time by default.
     *
     * @param options - The options of this call.
     * @param exportFile - The export, whose plan carries the toggle.
     * @returns True to run the bots with one worker per CPU.
     */
    public static getParallel(options: BotScriptRunnerOptions, exportFile: BotScriptExport): boolean {
        // The command line wins over the export, so a parallel plan can still run one bot at a time.
        if (options.isParallel || options.isSequential) {
            return options.isParallel;
        }

        return exportFile.plan?.parallel === true;
    }

    /**
     * Builds the run request of an exported plan, as the panel's Run builds it: the items in plan order with their
     * positions and data rows, and the plan iterations.
     *
     * @param exportFolder - The folder that holds export.json; relative item paths belong to it.
     * @param options - The options of this call (environment and parallel run).
     * @param exportFile - The plan export (its plan, bots root, default environment, and name).
     * @returns The run request of the plan; a request with no items when the export holds no plan.
     *
     * @remarks
     * Compute-only: the request is built from the arguments, so a test checks it without an engine.
     */
    public static newPlanRunRequest(exportFolder: string, options: BotScriptRunnerOptions, exportFile: BotScriptExport): RunRequest {
        // Copy each item with its bot file resolved, so a self-contained export runs its own copies.
        const plan: BotScriptPlan = exportFile.plan ?? { items: [], iterations: [], parallel: false };
        const runTests: RunTest[] = plan.items.map((item) => ({
            key: item.key,
            id: item.id,
            path: BotScriptRunner.resolveExportPath(exportFolder, item.path),
            name: item.name,
            suite: item.suite,
            tags: [...item.tags],
            position: item.position,
            data: item.data.map((row) => ({ ...row }))
        }));

        // Keep every iteration with its include flag, so each item's rows stay in step with the iteration numbers.
        return {
            runId: 1,
            tests: runTests,
            iterations: plan.iterations.map((iteration) => ({ include: iteration.include !== false })),
            folderPath: exportFile.botsFolder,
            environment: options.environment ?? exportFile.environment,
            parallel: BotScriptRunner.getParallel(options, exportFile),
            collectAllure: true,
            label: exportFile.name
        };
    }

    /**
     * Builds the run request of an export's bots, as Test Wright builds it for a plan of the same bots.
     *
     * @param tests - The bots to run, in order.
     * @param options - The options of this call (environment and parallel run).
     * @param exportFile - The export (its bots root and default environment).
     * @returns A run request with one plan item per bot and no plan iterations.
     */
    public static newRunRequest(tests: BotTest[], options: BotScriptRunnerOptions, exportFile: BotScriptExport): RunRequest {
        // Number the bots as plan positions, so report file names match the panel's (name.p1.r1.g4rpt).
        const runTests: RunTest[] = tests.map((test, index) => ({
            key: test.id,
            id: test.id,
            path: test.path,
            name: test.name,
            suite: test.suite,
            tags: test.tags,
            position: index + 1
        }));

        // Collect the Allure results always; --no-report only skips the HTML report.
        return {
            runId: 1,
            tests: runTests,
            folderPath: exportFile.botsFolder,
            environment: options.environment ?? exportFile.environment,
            parallel: BotScriptRunner.getParallel(options, exportFile),
            collectAllure: true,
            label: exportFile.name
        };
    }

    /**
     * Resolves a path an export names: absolute paths stay, relative ones belong to the export folder.
     *
     * @param exportFolder - The folder that holds export.json.
     * @param value - The path from the export, or an empty string.
     * @returns The absolute path, or an empty string for an empty value.
     */
    public static resolveExportPath(exportFolder: string, value: string): string {
        return value === '' ? '' : path.resolve(exportFolder, value);
    }

    /**
     * Tests whether a parsed file is a complete export file: the export type and every field the runner reads.
     *
     * @param value - The parsed export.json, or null.
     * @returns True when the runner can run the export.
     */
    public static testExportFile(value: any): value is BotScriptExport {
        // Refuse anything that is not an export, so a wrong file never runs bots by accident.
        const isExport = value !== null && typeof value === 'object' && value.type === EXPORT_FILE_TYPE;

        if (!isExport) {
            return false;
        }

        // Require the text fields as text and the folder flag as a flag, so a damaged file fails here, clearly.
        const isTextComplete = EXPORT_TEXT_FIELDS.every((field) => typeof value[field] === 'string');
        const isComplete = isTextComplete && typeof value.isFolder === 'boolean';

        // A plan export must carry a whole plan, because its items are all the runner runs.
        return isComplete && (value.plan === undefined || BotScriptRunner.testPlan(value.plan));
    }

    /**
     * Tests whether the runner opens the report at the end of a run.
     *
     * @param reportPath - The generated report page; empty when no report was generated.
     * @param options - The command-line options; --no-open skips the open.
     * @param isInteractive - False in a CI job, where no one reads a browser.
     * @returns True when a report exists, the command line allows it, and a user can see it.
     *
     * @remarks
     * Compute-only, so the default (open) and every reason to skip it are tested without starting a browser.
     */
    public static testReportOpen(reportPath: string, options: BotScriptRunnerOptions, isInteractive: boolean): boolean {
        return reportPath !== '' && !options.isOpenSkipped && isInteractive;
    }

    /**
     * Returns the exit code of the run when it has finished, for a stop request that arrives while the report is
     * being written.
     *
     * @returns The run's exit code, or null while no run has finished.
     */
    public getFinishedExitCode(): number | null {
        return this._finishedExitCode;
    }

    /**
     * Runs one script call: reads the command line and the export, runs the bots, and writes the report.
     *
     * @param argumentsList - The command-line arguments after the runner file.
     * @param scriptName - The exported script's file name, for the help text.
     * @returns The exit code.
     */
    public async invoke(argumentsList: string[], scriptName: string): Promise<number> {
        // Read the command line; a bad one runs nothing, help lists the options.
        const { options, error } = RunnerArguments.convertFromArguments(argumentsList);

        if (options === undefined) {
            this._host.writeErrorLine(error);

            return EXIT_CODE_NOT_RUN;
        }

        if (options.isHelp) {
            this._host.writeLine(RunnerArguments.getHelpText(scriptName));

            return EXIT_CODE_PASSED;
        }

        // Read the export and everything it names; any missing part runs nothing.
        const exportPath = path.resolve(this._host.workingFolder, options.exportPath);
        const run = await this.readRun(exportPath, options);

        if (run === null) {
            return EXIT_CODE_NOT_RUN;
        }

        // Run the bots through the shared engine, and keep the exit code, so a stop during the report keeps it.
        const summary = await this.invokeRun(run, options);

        this._finishedExitCode = BotScriptRunner.getExitCode(summary);

        // Write the HTML report of a recorded run, unless the command line skips it.
        const isReportWanted = summary.runFile !== '' && !options.isReportSkipped;

        if (!isReportWanted) {
            return this._finishedExitCode;
        }

        const reportPath = await this.writeReport(summary.runFolder);

        // Open the report for a user at the console, unless --no-open skips it; a CI job has no one to read it.
        if (BotScriptRunner.testReportOpen(reportPath, options, this._host.isInteractive)) {
            this._host.writeLine('Opening the Allure report in the default browser...');
            this._host.openFile(reportPath);
        }

        return this._finishedExitCode;
    }

    /**
     * Stops the run in flight, as Test Wright's Stop does: the bots are stopped on the engine and unstarted bots are
     * recorded as canceled.
     *
     * @returns True when a run was in flight.
     */
    public stop(): boolean {
        // Nothing runs yet, or any more.
        const isRunning = this._engine !== null && this._engine.activeRunCount > 0;

        if (!isRunning) {
            return false;
        }

        this._engine?.stopAllRuns();

        return true;
    }

    // Lists the export's bots from its bots root and prints the files the scan skipped; prints the reason when no
    // bot is left.
    private async findTests(exportFile: BotScriptExport): Promise<BotTest[]> {
        // Scan the bots root, as Test Wright does, so ids and suites match the panel's.
        const discovery = await BotsDiscoveryService.findTests(exportFile.botsFolder);

        if (discovery.error !== undefined) {
            this._host.writeErrorLine(discovery.error);

            return [];
        }

        // Keep the exported bot or folder, and report the skipped files that belong to it: a warning starts with the
        // file id and a colon, so a folder matches its own files only, never a sibling folder with a longer name.
        const tests = BotScriptRunner.findExportedTests(discovery.tests, exportFile);
        const warningPrefix = BotScriptRunner.getWarningPrefix(exportFile);
        const warnings = discovery.warnings.filter((warning) => warning.startsWith(warningPrefix));

        for (const warning of warnings) {
            this._host.writeErrorLine(warning);
        }

        // Explain an export that names no bot, so the caller knows why nothing ran.
        if (tests.length === 0) {
            const targetText = exportFile.target === '' ? exportFile.botsFolder : exportFile.target;

            this._host.writeErrorLine(`No bot to run: '${targetText}' holds no bot file with a 'stages' array.`);
        }

        return tests;
    }

    // Runs the export's bots through the run engine. The engine's console lines go to the console; its panel events
    // have no panel to go to, and its diagnostics go to the error stream.
    private async invokeRun(run: PreparedRun, options: BotScriptRunnerOptions): Promise<RunSummary> {
        // Wire the engine to the console before the run, so Stop can reach it from the first bot on.
        this._engine = new RunEngine({
            updateActiveRuns: () => { /* No status pill outside VS Code. */ },
            writeError: (message, error) => this._host.writeErrorLine(`${message} ${BotScriptRunner.getErrorMessage(error)}`),
            writeEvent: () => { /* No panel outside VS Code; the console lines carry the same results. */ },
            writeLog: (text) => this._host.writeLine(text),
            writeWarning: (message) => this._host.writeErrorLine(message)
        });

        // Run like the panel does, with relative data source files sent as absolute paths (the bots moved).
        const reportsFolder = options.reportsFolder === undefined
            ? path.join(run.exportFolder, 'reports')
            : path.resolve(this._host.workingFolder, options.reportsFolder);

        return this._engine.invokeRun(run.request, {
            engine: run.engine,
            environmentsFolder: run.environmentsFolder,
            isDataSourceResolved: true,
            manifest: run.manifest,
            reportsFolder
        });
    }

    // Builds the run request of a bot or folder export: its bots as Test Wright lists them in the bots root. Returns
    // null when no bot is left; findTests printed why.
    private async newFolderRunRequest(exportFile: BotScriptExport, options: BotScriptRunnerOptions): Promise<RunRequest | null> {
        // Find the exported bots as Test Wright lists them, and say which files were skipped.
        const tests = await this.findTests(exportFile);

        return tests.length === 0 ? null : BotScriptRunner.newRunRequest(tests, options, exportFile);
    }

    // Builds the run request of a plan export. Returns null, and says why, when the plan would run nothing: it holds no
    // item, or every iteration is excluded, as the panel refuses to run.
    private newPlanRequest(exportFile: BotScriptExport, exportFolder: string, options: BotScriptRunnerOptions): RunRequest | null {
        // An empty plan runs nothing; the export never writes one, so the file was edited by hand.
        const items = exportFile.plan?.items ?? [];

        if (items.length === 0) {
            this._host.writeErrorLine('No bot to run: the exported plan holds no item. Export the plan again.');

            return null;
        }

        // A plan whose iterations are all excluded runs nothing either, so it ends as not run instead of passed.
        const iterations = exportFile.plan?.iterations ?? [];
        const isAllExcluded = iterations.length > 0 && iterations.every((iteration) => iteration.include === false);

        if (isAllExcluded) {
            const message = 'No bot to run: every iteration of the exported plan is excluded. Include one and export again.';

            this._host.writeErrorLine(message);

            return null;
        }

        return BotScriptRunner.newPlanRunRequest(exportFolder, options, exportFile);
    }

    // Reads the export file and everything a run needs from it: the branding, the manifest, the engine address, and the
    // bots. Prints the reason and returns null when the run cannot start.
    private async readRun(exportPath: string, options: BotScriptRunnerOptions): Promise<PreparedRun | null> {
        // Read the export file and refuse anything else, or a damaged one, so a wrong file never runs bots.
        const exportFile = await BotScriptRunner.readJson(exportPath);

        if (!BotScriptRunner.testExportFile(exportFile)) {
            this._host.writeErrorLine(`'${exportPath}' is not a complete Test Wright export file (export.json). Export the bots again.`);

            return null;
        }

        // Resolve the export's paths and apply its branding, so the report carries the extension's labels.
        const exportFolder = path.dirname(exportPath);
        const botsFolder = BotScriptRunner.resolveExportPath(exportFolder, exportFile.botsFolder);
        const manifestPath = BotScriptRunner.resolveExportPath(exportFolder, exportFile.manifestPath);

        BrandingService.setSettings(exportFile.branding);

        // Read the manifest the export names: it holds the token, the driver, and the engine address.
        const isManifestNamed = manifestPath !== '';
        const manifest = isManifestNamed ? await BotScriptRunner.readJson(manifestPath) : null;
        const isManifestMissing = isManifestNamed && manifest === null;

        if (isManifestMissing) {
            this._host.writeErrorLine(`The manifest '${manifestPath}' cannot be read, so the bots cannot be sent.`);

            return null;
        }

        // Compose the run: a plan export runs its items; a bot or folder export finds its bots as Test Wright lists them.
        const resolvedExport = { ...exportFile, botsFolder };
        const request = exportFile.plan === undefined
            ? await this.newFolderRunRequest(resolvedExport, options)
            : this.newPlanRequest(resolvedExport, exportFolder, options);

        if (request === null) {
            return null;
        }

        // Check the engine before the run, so an engine that is down runs nothing instead of breaking every bot.
        const engine = options.hub ?? ProjectLayout.getEngineEndpoint(manifest);
        const isEngineAnswering = await new G4Client(engine).ping();

        if (!isEngineAnswering) {
            this._host.writeErrorLine(`The engine at ${engine} does not answer. Start it, or name another with --hub <url>.`);

            return null;
        }

        // Say what runs, then hand the run over.
        const environmentsFolder = BotScriptRunner.resolveExportPath(exportFolder, exportFile.environmentsFolder);
        const contentText = exportFile.plan === undefined
            ? `${request.tests.length} bot(s) from ${botsFolder}`
            : `a plan of ${request.tests.length} item(s)`;

        this._host.writeLine(`Export ${exportFile.name} (${exportFile.mode}): ${contentText}.`);

        return { engine, environmentsFolder, exportFolder, manifest, request };
    }

    // Generates the air-gapped single-file Allure report of a run beside its results, prints where it is, and returns
    // the page path. A report that cannot be generated is a warning: the bots ran, their results stay, and the path is
    // empty.
    private async writeReport(runFolder: string): Promise<string> {
        // Find the Allure CLI next to the Node runtime; without it the run keeps its results only.
        const cliPath = BotScriptRunner.findAllureCli(this._host.nodePath);

        if (cliPath === '') {
            const message = 'The Allure CLI is not next to this Node runtime, so no HTML report was generated; the Allure results are kept.';

            this._host.writeErrorLine(message);

            return '';
        }

        // Generate a single-file report, which opens straight from the disk in any browser.
        const outputFolder = AllureConverter.getReportFolder(runFolder);
        const configPath = await AllureCli.writeConfig(AllureConverter.getAllureFolder(runFolder), true);
        const reportName = `${BrandingService.getText('{product}')} Run ${path.basename(runFolder)}`;

        this._host.writeLine('Generating the Allure report...');

        const error = await AllureCli.generateReport({
            cliPath,
            configPath,
            environment: {},
            nodePath: this._host.nodePath,
            outputFolder,
            reportName,
            resultsFolders: [AllureConverter.getResultsFolder(runFolder)],
            writeOutput: () => { /* The CLI's progress output adds nothing to the run's console. */ }
        });

        // Print the result: the page to open, or why there is none.
        if (error !== null) {
            this._host.writeErrorLine(`The Allure report was not generated: ${error}`);

            return '';
        }

        const reportPath = path.join(outputFolder, 'index.html');

        this._host.writeLine(`Allure report: ${reportPath}`);

        return reportPath;
    }

    // Reads a readable message from a thrown value, without default object stringification: an Error's message, a
    // text as it is, and a JSON form of anything else.
    private static getErrorMessage(error: unknown): string {
        if (error instanceof Error) {
            return error.message;
        }

        if (typeof error === 'string') {
            return error;
        }

        // Any other thrown value gets a readable JSON form; a value JSON cannot write gets a fixed text.
        try {
            return JSON.stringify(error) ?? 'Unknown error.';
        } catch {
            return 'Unknown error.';
        }
    }

    // Returns the start of the discovery warnings that belong to an export: every warning for the whole root, the
    // folder's own files for a folder, and the file's own warning for a bot file.
    private static getWarningPrefix(exportFile: BotScriptExport): string {
        if (exportFile.target === '') {
            return '';
        }

        return exportFile.isFolder ? `${exportFile.target}/` : `${exportFile.target}:`;
    }

    // Reads a JSON file; a missing or invalid file reads as null.
    private static async readJson(filePath: string): Promise<any> {
        try {
            return await JsonReader.readFile(filePath);
        } catch {
            return null;
        }
    }

    // Tests whether a parsed plan section is whole: items with the fields a run sends, iterations, and the parallel
    // flag. A damaged plan fails the export file, so it never runs half a plan.
    private static testPlan(plan: any): boolean {
        // Require the plan's own shape first: its item and iteration lists, and the parallel flag.
        const isObject = plan !== null && typeof plan === 'object';
        const isListed = isObject && Array.isArray(plan.items) && Array.isArray(plan.iterations);
        const isShaped = isListed && typeof plan.parallel === 'boolean';
        const testRow = (row: unknown): boolean => row !== null && typeof row === 'object';

        if (!isShaped || !plan.iterations.every(testRow)) {
            return false;
        }

        // Require every item to name its key, bot, and file, its position, its tags, and its rows as objects.
        const testItem = (item: any): boolean => {
            const isItemObject = item !== null && typeof item === 'object';
            const isTextComplete = isItemObject && PLAN_ITEM_TEXT_FIELDS.every((field) => typeof item[field] === 'string');
            const isPlaced = isTextComplete && typeof item.position === 'number' && Array.isArray(item.tags);

            return isPlaced && Array.isArray(item.data) && item.data.every(testRow);
        };

        return plan.items.every(testItem);
    }
}

// Compile-time contracts stay after the executable code, interfaces precede type aliases, and
// local dependency chains take priority over A-Z sorting.

/**
 * The values of the process a runner call runs in.
 *
 * @remarks
 * The entry file passes the real process values; tests pass their own console and folders.
 */
export interface BotScriptRunnerHost {
    /**
     * True when a user may read the report; false in a CI job (the `CI` variable is set), so the report is not opened
     * where no one can see it.
     */
    isInteractive: boolean;

    /** The Node executable that runs the runner; the Allure CLI is looked up beside it. */
    nodePath: string;

    /** Opens a file with the program the system assigns to it; the report page opens in the default browser. */
    openFile: (filePath: string) => void;

    /** The folder the script was started from; relative command-line paths resolve against it. */
    workingFolder: string;

    /** Writes one line to the error stream: problems, skipped files, and warnings. */
    writeErrorLine: (text: string) => void;

    /** Writes one line to the console: progress and results. */
    writeLine: (text: string) => void;
}

/**
 * Everything a run needs, read from the export before the run starts.
 */
interface PreparedRun {
    /** The engine address the bots go to. */
    engine: string;

    /** The environments folder the selected environment is read from; empty when the export names none. */
    environmentsFolder: string;

    /** The folder that holds export.json; the default reports folder sits in it. */
    exportFolder: string;

    /** The parsed manifest, or null when the export names none. */
    manifest: any;

    /** The run request with one plan item per exported bot. */
    request: RunRequest;
}
