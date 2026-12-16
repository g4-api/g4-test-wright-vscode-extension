/*
 * Runs bots against the G4 engine and records the run.
 *
 * A run executes its plan items one after another, or with a worker pool sized to the CPU count when
 * Parallel Tests is on. Every plan item runs on its own, even when several items point at the same
 * bot. When the plan has iterations, the whole suite runs once per included iteration, and each item
 * sends its row of that iteration as a one-row data source. Each finished execution is saved as a
 * Base64 .g4rpt (the G4 Studio report format) inside the run folder
 * `<reports>/<yyyyMMdd-HHmmss>/`, next to run.json. When Allure collection is on, the results go
 * to `<reports>/<run>-allure/results/` beside the run folder.
 *
 * The engine needs no VS Code: the extension's RunService and the exported bot runner (src/runner)
 * both run bots through it, so a bot run from a script behaves exactly like a run from the panel.
 * The host supplies the project values (manifest, engine address, folders) and receives the run
 * events, console lines, and diagnostics through hooks.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { existsSync } from 'node:fs';

import { G4Client } from '../clients/g4-client';

import { JsonReader } from '../extensions/json-reader';
import { ProjectLayout } from '../extensions/project-layout';

import {
    RunEvent,
    RunRecord,
    RunRequest,
    RunSummary,
    RunTally,
    RunTest,
    TestRecord,
    TestStatus
} from '../models/test-wright-models';

import { AllureConverter } from './allure-converter';
import { BotRequestBuilder } from './bot-request-builder';
import { BotsDiscoveryService } from './bots-discovery-service';
import { DataSetService } from './data-set-service';
import { DisabledStepsFilter } from './disabled-steps-filter';
import {
    ResponseSplitter,
    RowResponse
} from './response-splitter';
import { ResultEvaluator } from './result-evaluator';

/**
 * Executes runs and tracks the active ones so they can be stopped.
 */
export class RunEngine {
    // Active runs by id: the bots in flight and whether Stop was requested.
    private readonly _activeRuns = new Map<number, RunEntry>();

    // Run folders of the active runs, so two runs started in the same millisecond never share one.
    private readonly _activeRunFolders = new Set<string>();

    // The host's receivers of run events, console lines, active run counts, and diagnostics.
    private readonly _hooks: RunEngineHooks;

    /**
     * Creates the run engine.
     *
     * @param hooks - The host's receivers of what a run reports.
     */
    constructor(hooks: RunEngineHooks) {
        this._hooks = hooks;
    }

    /** Number of runs in flight. */
    public get activeRunCount(): number {
        return this._activeRuns.size;
    }

    /**
     * Runs a set of bots and writes the run folder.
     *
     * @param request - The bots and options of the run.
     * @param settings - The project values of the run: manifest, engine address, and folders.
     * @returns The run summary once every bot finished (or was canceled).
     */
    public async invokeRun(request: RunRequest, settings: RunEngineSettings): Promise<RunSummary> {
        const runEntry: RunEntry = { canceled: false, invocations: new Map<AbortController, Invocation>() };
        const startedAt = new Date();
        const { runName, runFolder } = this.newRunFolder(startedAt, settings.reportsFolder);
        const { manifest, engine } = settings;
        const client = new G4Client(engine);
        const usedReportNames = new Set<string>();
        // Send each console line to the host as a run event and as a log line, so a run started with no panel open
        // (for example a scheduled run) is still logged.
        const log = (text: string, kind = 'muted'): void => {
            this._hooks.writeEvent({ runId: request.runId, type: 'log', text, kind });
            this._hooks.writeLog(text, kind);
        };

        // Name the run the same way in every console line: its folder name, plus the schedule label for
        // a scheduled run, so the start, finish, cancel, and failure lines of one run are easy to match.
        const runTitle = RunEngine.getRunTitle(runName, request);

        // One pass per included iteration (or one pass without data), and one record per plan item in
        // each pass, so every item runs on its own, even when several items point at the same bot.
        const passes = RunEngine.getPasses(request);
        const records: TestRecord[] = passes.flatMap((pass) => request.tests.map((test) => RunEngine.newTestRecord(test, pass)));

        // A bot that ran its own multi-row data source is split into one record per row; the run's
        // results list those row records in place of the plan item's record, in plan order.
        const rowRecords = new Map<TestRecord, TestRecord[]>();
        const getResultRecords = (): TestRecord[] => records.flatMap((record) => rowRecords.get(record) ?? [record]);

        this._activeRuns.set(request.runId, runEntry);
        this._hooks.updateActiveRuns(this._activeRuns.size);

        try {
            await fs.mkdir(runFolder, { recursive: true });

            const iterationsText = passes[0]?.number > 0 ? `, ${passes.length} iteration(s)` : '';
            log(`Starting run ${runTitle}: ${request.tests.length} plan item(s)${iterationsText} on ${engine}` +
                `${request.environment ? `, environment '${request.environment}'` : ''}.`, 'info');

            await RunEngine.updateEnvironment({ client, environment: request.environment, folderPath: settings.environmentsFolder, log });

            // Run the passes one after another: the next iteration starts only after every item of the
            // current one finished, so the whole suite runs once per iteration, in plan order.
            const { isDataSourceResolved } = settings;
            const context: TestContext = { client, manifest, runFolder, runEntry, usedReportNames, rowRecords, isDataSourceResolved, log };

            for (const pass of passes) {
                if (runEntry.canceled) {
                    break;
                }

                if (pass.number > 0) {
                    log(`Iteration ${pass.number} (${passes.indexOf(pass) + 1} of ${passes.length}).`, 'info');
                }

                const passRecords = records.filter((record) => (record.iteration ?? 0) === pass.number);

                await this.invokeRecords(request, passRecords, context);
            }

            // Bots never started because of Stop are recorded as canceled, and reported like any other result,
            // so their rows show the reason and the console has a line for each.
            for (const record of records.filter((candidate) => candidate.status === 'queued')) {
                record.status = 'canceled';
                record.message = 'Canceled before it started.';

                this._hooks.writeEvent({
                    runId: request.runId,
                    type: 'result',
                    id: record.key,
                    iteration: record.iteration,
                    outcome: record.status,
                    text: record.message
                });
                log(`${RunEngine.getStatusText(record.status)} ${RunEngine.getRecordLabel(record)} - ${record.message}`,
                    RunEngine.getLogKind(record.status));
            }

            // Count and save the executions: one per data row for a bot that ran its own data source.
            const resultRecords = getResultRecords();
            const finishedAt = new Date();
            const tally = RunEngine.newTally(resultRecords);
            const runRecord: RunRecord = {
                type: 'g4-test-wright-run',
                version: 1,
                name: runName,
                label: request.label ?? '',
                scheduled: request.scheduled === true,
                startedAt: startedAt.toISOString(),
                finishedAt: finishedAt.toISOString(),
                duration: finishedAt.getTime() - startedAt.getTime(),
                environment: request.environment,
                engine,
                botsFolder: request.folderPath,
                parallel: request.parallel,
                iterations: passes[0]?.number > 0 ? passes.length : 0,
                status: RunEngine.getRunStatus(tally),
                tally,
                tests: resultRecords
            };
            const runFile = path.join(runFolder, 'run.json');

            await fs.writeFile(runFile, JSON.stringify(runRecord, null, 4), 'utf8');

            if (request.collectAllure) {
                await this.writeAllureResults(runFolder, log);
            }

            const seconds = (runRecord.duration / 1000).toFixed(2);
            // Canceled bots did not pass, so a run with cancellations is not shown as a clean pass.
            const kind = tally.failed + tally.broken > 0 ? 'fail' : (tally.warning + tally.canceled > 0 ? 'warn' : 'pass');

            log(`Run ${runTitle} finished in ${seconds}s: ${tally.passed} passed, ${tally.failed} failed, ` +
                `${tally.warning} warning, ${tally.broken} broken, ${tally.canceled} canceled.`, kind);
            log(`Report: ${runFile}`, 'muted');

            if (runEntry.canceled) {
                log(`Run ${runTitle} canceled.`, 'warn');
            }

            return {
                runId: request.runId,
                tally,
                totalTime: runRecord.duration,
                failed: tally.failed + tally.broken > 0,
                canceled: runEntry.canceled,
                runFolder,
                runFile
            };
        } catch (error: any) {
            this._hooks.writeError(`Run ${runTitle} failed.`, error);
            log(`Run ${runTitle} failed: ${error?.message ?? error}`, 'fail');

            return {
                runId: request.runId,
                tally: RunEngine.newTally(getResultRecords()),
                totalTime: Date.now() - startedAt.getTime(),
                failed: true,
                canceled: runEntry.canceled,
                runFolder,
                runFile: ''
            };
        } finally {
            this._activeRuns.delete(request.runId);
            this._activeRunFolders.delete(runFolder);
            this._hooks.updateActiveRuns(this._activeRuns.size);
        }
    }

    /**
     * Stops every active run, as Stop does for each one.
     *
     * @remarks
     * The extension calls it when it shuts down; the exported bot runner calls it on Ctrl+C.
     */
    public stopAllRuns(): void {
        for (const runId of this._activeRuns.keys()) {
            this.stopRun(runId);
        }
    }

    /**
     * Stops a run: the bots in flight are stopped on the engine and unstarted bots are skipped.
     *
     * @remarks
     * Each bot in flight is stopped twice over. The engine is asked to stop its automation, which ends all
     * its data rows, jobs and browsers there; and the request that waits for its response is aborted, so
     * the run ends here at once and does not wait for the engine. The engine is not awaited: it answers
     * when the automation has ended, and a failure is only logged, because the run is already over here.
     *
     * @param runId - The run to stop.
     * @returns True when the run was active.
     */
    public stopRun(runId: number): boolean {
        const runEntry = this._activeRuns.get(runId);

        if (runEntry === undefined) {
            return false;
        }

        // Keep the bots that wait for their turn from starting.
        runEntry.canceled = true;

        for (const [controller, invocation] of runEntry.invocations) {
            // Ask the engine to stop the automation before this side stops listening to it.
            void this.stopAutomation(invocation);

            // End the bot here without waiting for the engine.
            controller.abort();
        }

        return true;
    }

    // Picks the run folder: named after the start time (yyyyMMdd-HHmmss), with -2, -3... added while
    // that name is taken. Scheduled runs due in the same minute start within the same second, and
    // would otherwise write into one folder. Synchronous, so no other run can claim the name meanwhile.
    // A host without a reports folder (no project open) writes under the system temp folder.
    private newRunFolder(startedAt: Date, reportsRoot: string): { runName: string; runFolder: string } {
        const reportsFolder = reportsRoot || path.join(os.tmpdir(), 'g4-test-wright', 'reports');
        const baseName = ProjectLayout.newRunName(startedAt);
        let runName = baseName;
        let runFolder = path.join(reportsFolder, runName);

        for (let attempt = 2; this._activeRunFolders.has(runFolder) || existsSync(runFolder); attempt++) {
            runName = `${baseName}-${attempt}`;
            runFolder = path.join(reportsFolder, runName);
        }

        this._activeRunFolders.add(runFolder);

        return { runName, runFolder };
    }

    // Runs the records of one pass with a worker pool: one worker for a sequential run, one per CPU
    // (at most one per record) for a parallel run. Stop ends the pool; unstarted records stay queued.
    private async invokeRecords(request: RunRequest, records: TestRecord[], context: TestContext): Promise<void> {
        const workerCount = request.parallel ? Math.max(1, Math.min(os.availableParallelism(), records.length)) : 1;
        let nextIndex = 0;

        // Each worker takes the next record until none is left or the run was stopped.
        const runWorker = async (): Promise<void> => {
            while (nextIndex < records.length && !context.runEntry.canceled) {
                const record = records[nextIndex++];

                await this.invokeTest(request, record, context);
            }
        };

        await Promise.all(Array.from({ length: workerCount }, runWorker));
    }

    // Asks the engine to stop one bot in flight, and logs the engine's refusal or silence.
    private async stopAutomation(invocation: Invocation): Promise<void> {
        const error = await invocation.client.stopAutomation(invocation.automationId);

        if (error !== null) {
            this._hooks.writeWarning(`The engine did not confirm the stop of automation ${invocation.automationId}: ${error}`);
        }
    }

    // Runs one plan item in one pass and fills its record.
    private async invokeTest(request: RunRequest, record: TestRecord, context: TestContext): Promise<void> {
        const controller = new AbortController();
        const recordLabel = RunEngine.getRecordLabel(record);

        // Mark the record as running and tell the page which plan item (and iteration) started.
        record.status = 'running';
        record.start = Date.now();
        this._hooks.writeEvent({ runId: request.runId, type: 'start', id: record.key, iteration: record.iteration });
        context.log(`RUN   ${recordLabel}`, 'muted');

        try {
            let bot: any;

            try {
                bot = await JsonReader.readFile(record.path);
            } catch (error: any) {
                record.status = 'broken';
                record.message = `The bot file cannot be read: ${error?.message ?? error}`;

                return;
            }

            // Build the request, then leave out the steps the Workflow Editor disabled, as its own runs do.
            const botAutomation = BotRequestBuilder.newRequest(bot, context.manifest, request.environment);
            const automation = DisabledStepsFilter.newRunAutomation(botAutomation);

            // A bot with nothing left is not sent; the engine would only reject an empty automation.
            if (DisabledStepsFilter.testNothingToRun(botAutomation, automation)) {
                record.status = 'broken';
                record.message = DisabledStepsFilter.NOTHING_TO_RUN_MESSAGE;

                return;
            }

            // Send this iteration's row of the item; the bot's current columns decide what is sent,
            // and a static bot keeps its request unchanged. The record keeps the row actually sent.
            if (record.values !== undefined) {
                record.values = DataSetService.setDataSource(automation, bot, record.values);
            }

            // A host that asks for it sends a data source file named relative to the bot as an absolute path, so the
            // engine reads the same file the row count below reads, wherever the engine's own folder is.
            const isOwnDataSourceResolved = record.values === undefined && context.isDataSourceResolved;

            if (isOwnDataSourceResolved) {
                await DataSetService.resolveSourcePath(automation, record.path);
            }

            // Give the request its own automation id and list it, so Stop can end this run on the engine.
            const automationId = BotRequestBuilder.setRunReference(automation);

            context.runEntry.invocations.set(controller, { automationId, client: context.client });

            // A Stop that arrived while the bot was being read has nothing to stop on the engine yet.
            if (context.runEntry.canceled) {
                record.status = 'canceled';
                record.message = 'Canceled before it started.';

                return;
            }

            const result = await context.client.invokeAutomation(automation, controller.signal);

            if (result.aborted) {
                record.status = 'canceled';
                record.message = 'Canceled while running.';

                return;
            }

            if (!result.ok) {
                record.status = 'broken';
                record.message = result.error ?? 'The engine call failed.';

                return;
            }

            // A bot that ran its own data source gets every row back in one response; split it into one
            // record per row, so each row is its own test in the panel, run.json, Allure, and the viewer.
            const isOwnDataSource = record.values === undefined && ResponseSplitter.testDataSource(automation);
            const rowResponses = isOwnDataSource ? ResponseSplitter.getRowResponses(result.data) : [];

            if (rowResponses.length > 0) {
                const expectedRowCount = await DataSetService.readSourceRowCount(bot, record.path);
                const rowRecords = await RunEngine.saveRowRecords({ record, rowResponses, expectedRowCount, context });

                context.rowRecords.set(record, rowRecords);

                return;
            }

            // Save and evaluate the response of a single execution (no rows, or one plan iteration).
            await RunEngine.saveRecordResult(record, result.data, context);
        } catch (error: any) {
            // One bot's failure (for example its report cannot be written) never ends the run.
            this._hooks.writeError(`Bot ${recordLabel} failed.`, error);
            record.status = 'broken';
            record.message = `The engine answered, but the result could not be saved or evaluated: ${error?.message ?? error}`;
        } finally {
            // Close the plan item's timing and release its abort controller.
            record.stop = Date.now();
            record.duration = record.stop - record.start;
            context.runEntry.invocations.delete(controller);

            // Report every execution of the item: one per data row when it was split, otherwise itself.
            for (const resultRecord of context.rowRecords.get(record) ?? [record]) {
                this.writeRecordResult(request, resultRecord, context);
            }
        }
    }

    // Pushes the selected environment file to the engine so defaultEnvironment resolves.
    private static async updateEnvironment(options: EnvironmentUpdateOptions): Promise<void> {
        const { client, environment, folderPath, log } = options;

        if (environment === '') {
            return;
        }

        if (!BotsDiscoveryService.testEnvironmentName(environment)) {
            log(`Environment '${environment}' was not synced: the engine accepts only letters, digits, and _ in environment names. Rename the file.`, 'warn');

            return;
        }

        const parameters = await BotsDiscoveryService.readEnvironment(folderPath, environment);

        if (parameters === null) {
            log(`Environment '${environment}' cannot be read; the engine copy (if any) is used.`, 'warn');

            return;
        }

        const error = await client.updateEnvironment(environment, parameters);

        if (error !== null) {
            log(`Environment '${environment}' was not synced to the engine: ${error}`, 'warn');
        }
    }

    // Converts the run into Allure results (<run>-allure/results) without failing the run on errors.
    private async writeAllureResults(runFolder: string, log: (text: string, kind?: string) => void): Promise<void> {
        try {
            const { resultsFolder, count } = await AllureConverter.convertRun(runFolder);

            log(`Allure results written: ${resultsFolder} (${count} result(s)).`, 'muted');
        } catch (error: any) {
            this._hooks.writeError('Allure conversion failed.', error);
            log(`Allure conversion failed: ${error?.message ?? error}`, 'warn');
        }
    }

    // Reports one finished execution: a result event for the panel and a console line.
    private writeRecordResult(request: RunRequest, record: TestRecord, context: TestContext): void {
        // Compose the console pieces: duration, fixed-width status, and the reason when there is one.
        const seconds = (record.duration / 1000).toFixed(2);
        const label = RunEngine.getStatusText(record.status);
        const message = record.message ? ` - ${record.message}` : '';

        // Report the result against the plan item, iteration, and data row, so duplicates of a bot,
        // plan iterations, and data rows all stay apart.
        this._hooks.writeEvent({
            runId: request.runId,
            type: 'result',
            id: record.key,
            iteration: record.iteration,
            dataRow: record.dataRow,
            outcome: record.status,
            text: record.message
        });

        // Write the console line, named so duplicate items, iterations, and data rows read apart.
        context.log(`${label} ${RunEngine.getRecordLabel(record)} (${seconds}s)${message}`, RunEngine.getLogKind(record.status));
    }

    // Overall run status: the worst bot status.
    private static getRunStatus(tally: RunTally): TestStatus {
        if (tally.failed > 0) {
            return 'failed';
        }

        if (tally.broken > 0) {
            return 'broken';
        }

        if (tally.warning > 0) {
            return 'warning';
        }

        if (tally.canceled > 0 && tally.passed === 0) {
            return 'canceled';
        }

        return 'passed';
    }

    // Console kind for a bot status.
    private static getLogKind(status: TestStatus): string {
        switch (status) {
            case 'passed':
                return 'pass';
            case 'failed':
            case 'broken':
                return 'fail';
            default:
                return 'warn';
        }
    }

    // Fixed-width status word for console lines.
    private static getStatusText(status: TestStatus): string {
        return status.toUpperCase().padEnd(8, ' ');
    }

    // Returns the passes of a run: one per included iteration, numbered like the editor rows, or one
    // pass without data (number 0) when the plan has no iterations. A plan whose iterations are all
    // excluded has no pass, so nothing runs.
    private static getPasses(request: RunRequest): RunPass[] {
        const iterations = request.iterations ?? [];

        if (iterations.length === 0) {
            return [{ number: 0, index: -1 }];
        }

        return iterations
            .map((iteration, index) => ({ isIncluded: iteration?.include !== false, pass: { number: index + 1, index } }))
            .filter((candidate) => candidate.isIncluded)
            .map((candidate) => candidate.pass);
    }

    // Names a record in console lines: the bot id, its plan position, its iteration, and its data
    // row, so duplicate items and rows of the same bot can be told apart ('smoke/login.json #4,
    // iteration 2' or 'smoke/login.json #1, data row 3').
    private static getRecordLabel(record: TestRecord): string {
        const positionText = record.position ? ` #${record.position}` : '';
        const iterationText = record.iteration ? `, iteration ${record.iteration}` : '';
        const dataRowText = record.dataRow ? `, data row ${record.dataRow}` : '';

        return `${record.id}${positionText}${iterationText}${dataRowText}`;
    }

    // Names a run in console lines: the run folder name, then "(scheduled run 'label')" for a labeled
    // scheduled run, "(scheduled run)" for an unlabeled one, and nothing more for a manual run.
    private static getRunTitle(runName: string, request: RunRequest): string {
        // A manual run is named by its folder alone.
        if (request.scheduled !== true) {
            return runName;
        }

        // Mark a scheduled run, and add its label when the user gave one.
        const label = request.label?.trim() ?? '';
        const labelText = label === '' ? '' : ` '${label}'`;

        return `${runName} (scheduled run${labelText})`;
    }

    // Builds a unique report file name from the bot id, plan position, iteration, and data row:
    // 'smoke/login.json' at #4 in iteration 2 -> 'smoke.login.p4.i2.g4rpt'; data row 3 of the bot's
    // own data source at #1 -> 'smoke.login.p1.r3.g4rpt'.
    private static newReportFileName(record: TestRecord, usedNames: Set<string>): string {
        const botName = record.id.replace(/\.(json|g4|g4bot)$/i, '').split('/').join('.');
        const positionText = record.position ? `.p${record.position}` : '';
        const iterationText = record.iteration ? `.i${record.iteration}` : '';
        const dataRowText = record.dataRow ? `.r${record.dataRow}` : '';
        const baseName = ProjectLayout.newSafeFileName(`${botName}${positionText}${iterationText}${dataRowText}`);
        let fileName = `${baseName}.g4rpt`;
        let counter = 2;

        while (usedNames.has(fileName.toLowerCase())) {
            fileName = `${baseName}-${counter++}.g4rpt`;
        }

        usedNames.add(fileName.toLowerCase());

        return fileName;
    }

    // Starts the record of one data row from its plan item's record: the row's key, values, and
    // times, with the item's start and the current time as the fallback when the session has none.
    private static newRowRecord(record: TestRecord, rowResponse: RowResponse | undefined, dataRow: number): TestRecord {
        // Time the row by its own session; a row without session times (or without a session) takes
        // the item's start and the current time, so its duration is never negative or from 1970.
        const isTimed = rowResponse !== undefined && rowResponse.start > 0 && rowResponse.stop > 0;
        const start = isTimed ? rowResponse.start : record.start;
        const stop = isTimed ? rowResponse.stop : Date.now();

        // Key the row under the item's own run key, so it stays unique beside iterations and duplicates.
        const itemRunKey = record.runKey ?? record.key ?? record.id;

        // Copy the item's identity (key, position, iteration, bot) and reset everything the row owns.
        return {
            ...record,
            runKey: `${itemRunKey}~r${dataRow}`,
            dataRow,
            values: rowResponse?.values,
            status: 'running',
            start,
            stop,
            duration: Math.max(0, stop - start),
            reportFile: '',
            message: '',
            assertions: { total: 0, failed: 0 },
            exceptions: 0
        };
    }

    // Counts records per status.
    private static newTally(records: TestRecord[]): RunTally {
        const tally: RunTally = { total: records.length, passed: 0, failed: 0, warning: 0, broken: 0, canceled: 0 };

        for (const record of records) {
            if (record.status in tally) {
                (tally as any)[record.status] += 1;
            }
        }

        return tally;
    }

    // Starts the record of one plan item in one pass, in the queued state. The pass picks the item's
    // row: the row at the iteration's index, or none for a pass without data.
    private static newTestRecord(test: RunTest, pass: RunPass): TestRecord {
        const key = test.key || test.id;
        const values = pass.index >= 0 ? test.data?.[pass.index] : undefined;
        const runKey = pass.number > 0 ? `${key}@${pass.number}` : key;

        return {
            runKey,
            key,
            position: test.position,
            iteration: pass.number,
            values,
            id: test.id,
            name: test.name,
            file: test.id,
            path: test.path,
            suite: test.suite,
            tags: test.tags,
            status: 'queued',
            start: 0,
            stop: 0,
            duration: 0,
            reportFile: '',
            message: '',
            assertions: { total: 0, failed: 0 },
            exceptions: 0
        };
    }

    // Saves one execution's response as a .g4rpt (the G4 Studio report format, Base64 of the JSON)
    // and fills the record's status, message, and counts from it.
    private static async saveRecordResult(record: TestRecord, response: any, context: TestContext): Promise<void> {
        // Name and write the report file first, so the record points at a file that exists.
        record.reportFile = RunEngine.newReportFileName(record, context.usedReportNames);
        await fs.writeFile(path.join(context.runFolder, record.reportFile), ProjectLayout.convertToBase64(JSON.stringify(response)), 'utf8');

        // Evaluate the response into the Test Wright status of this execution.
        const evaluation = ResultEvaluator.evaluate(response);

        record.status = evaluation.status;
        record.message = evaluation.message;
        record.assertions = evaluation.assertions;
        record.exceptions = evaluation.exceptions;
    }

    // Splits a plan item's record into one saved and evaluated record per data row. Rows the data
    // source holds but the engine returned no session for are recorded as broken, so a lost row is
    // visible instead of silently missing; the count is known only for a readable, unfiltered source.
    private static async saveRowRecords(options: RowRecordsOptions): Promise<TestRecord[]> {
        // Index the returned rows, and walk up to the last returned or expected row, so a row the
        // engine dropped (inside the range or at the end) still gets its own record.
        const { record, rowResponses, expectedRowCount, context } = options;
        const responsesByRow = new Map(rowResponses.map((rowResponse) => [rowResponse.dataRow, rowResponse]));
        const lastReturnedRow = Math.max(...responsesByRow.keys());
        const lastRow = Math.max(lastReturnedRow, expectedRowCount ?? 0);
        const rowRecords: TestRecord[] = [];

        // Walk the rows in data source order, so the reports list them as the source defines them.
        for (let dataRow = 1; dataRow <= lastRow; dataRow++) {
            const rowResponse = responsesByRow.get(dataRow);
            const rowRecord = RunEngine.newRowRecord(record, rowResponse, dataRow);

            rowRecords.push(rowRecord);

            // Record a row without a session as broken: the engine never reported a result for it.
            if (rowResponse === undefined) {
                rowRecord.status = 'broken';
                rowRecord.message = `The engine returned no result for data row ${dataRow}.`;

                continue;
            }

            // Save the row's one-session response and evaluate it on its own.
            await RunEngine.saveRecordResult(rowRecord, rowResponse.response, context);
        }

        return rowRecords;
    }
}

// Compile-time contracts stay after the executable code, interfaces precede type aliases, and
// local dependency chains take priority over A-Z sorting.

/**
 * Inputs of pushing the selected environment to the engine.
 */
interface EnvironmentUpdateOptions {
    /** The client of the engine the run uses. */
    client: G4Client;

    /** The environment name (file name without .json), or an empty string for none. */
    environment: string;

    /** The environments folder that holds the environment file. */
    folderPath: string;

    /** The run's console, for the lines that explain an environment that was not synced. */
    log: (text: string, kind?: string) => void;
}

/**
 * The host's receivers of what a run reports.
 *
 * @remarks
 * The extension forwards them to its panels and output channel; the exported bot runner prints the console lines and
 * ignores the panel events.
 */
export interface RunEngineHooks {
    /** Receives the number of runs in flight whenever it changes. */
    updateActiveRuns: (count: number) => void;

    /** Receives a diagnostic error: a bot or a run that failed outside its own result. */
    writeError: (message: string, error: unknown) => void;

    /** Receives every live run event: a bot started, a result, or a console line. */
    writeEvent: (event: RunEvent) => void;

    /** Receives every console line with its kind (info, muted, pass, warn, fail). */
    writeLog: (text: string, kind: string) => void;

    /** Receives a diagnostic warning, such as an engine that did not confirm a stop. */
    writeWarning: (message: string) => void;
}

/**
 * The project values one run reads.
 */
export interface RunEngineSettings {
    /** The engine base URL without a trailing slash. */
    engine: string;

    /** The environments folder the selected environment file is read from; empty when there is none. */
    environmentsFolder: string;

    /**
     * True to send a bot's data source file, named relative to the bot, as an absolute path.
     *
     * @remarks
     * The exported bot runner sets it, because an export moves the bots and their data files away from the project;
     * the extension keeps sending the source as the bot names it.
     */
    isDataSourceResolved: boolean;

    /** The parsed project manifest, or null; it fills the gaps of every bot's request. */
    manifest: any;

    /** The root of the run folders; empty to write under the system temp folder. */
    reportsFolder: string;
}

/**
 * Inputs of splitting one plan item's record by data row.
 */
interface RowRecordsOptions {
    /** The plan item's record; its key, position, iteration, and times seed every row record. */
    record: TestRecord;

    /** The split row responses, from ResponseSplitter.getRowResponses (never empty). */
    rowResponses: RowResponse[];

    /** Rows in the bot's data source, or undefined when unknown (filtered or unreadable source). */
    expectedRowCount: number | undefined;

    /** The run's shared values: run folder, used report names, and the console. */
    context: TestContext;
}

/**
 * One bot in flight: what Stop needs to end it on the engine.
 */
interface Invocation {
    /** The automation id the bot was sent with, which is unique to this one run of the bot. */
    automationId: string;

    /** The client of the engine the bot runs on. */
    client: G4Client;
}

/**
 * One active run: its bots in flight and whether Stop was requested.
 */
interface RunEntry {
    /** True once Stop was requested, so the bots that wait for their turn do not start. */
    canceled: boolean;

    /** The bots in flight, by the controller that aborts each one's request. */
    invocations: Map<AbortController, Invocation>;
}

/**
 * One pass of a run: the whole suite runs once per pass.
 */
interface RunPass {
    /** One-based iteration number, as the editor shows it; 0 for a run without iterations. */
    number: number;

    /** Index of the iteration in the plan, which picks each item's row; -1 for a run without iterations. */
    index: number;
}

/**
 * Values shared by the bots of one run.
 */
interface TestContext {
    client: G4Client;
    manifest: any;
    runFolder: string;
    runEntry: RunEntry;
    usedReportNames: Set<string>;

    /** Row records of plan-item records that were split by data row, filled by invokeTest. */
    rowRecords: Map<TestRecord, TestRecord[]>;

    /** True to send a data source file named relative to its bot as an absolute path (RunEngineSettings). */
    isDataSourceResolved: boolean;

    log: (text: string, kind?: string) => void;
}
