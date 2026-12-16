/*
 * Runs bots for the extension: the VS Code side of the run engine.
 *
 * The run itself (passes, data rows, reports, run.json, Allure results) lives in RunEngine, which needs no VS Code and
 * is shared with the exported bot runner. This service gives the engine the open project's values, turns its reports
 * into VS Code events for the panels and the scheduler, and writes its console lines to the output channel.
 */
import * as vscode from 'vscode';

import { Utilities } from '../extensions/utilities';

import { Logger } from '../logging/logger';

import {
    RunEvent,
    RunRequest,
    RunSummary
} from '../models/test-wright-models';

import { RunEngine } from './run-engine';

/**
 * Executes runs and tracks the active ones so they can be stopped.
 */
export class RunService implements vscode.Disposable {
    // Fires for every live run event (start, result, log).
    private readonly _onRunEvent = new vscode.EventEmitter<RunEvent>();

    // Fires when the number of active runs changes.
    private readonly _onActiveRunsChanged = new vscode.EventEmitter<number>();

    // The run engine that runs the bots; it reports through the hooks wired in the constructor.
    private readonly _engine: RunEngine;

    // Named logger for run diagnostics.
    private readonly _logger: Logger;

    /**
     * Creates the run service.
     *
     * @param logger - Parent logger.
     */
    constructor(logger: Logger) {
        this._logger = logger.newLogger('G4.TestWright.RunService');

        // Forward the engine's reports: events to the panels, console lines and diagnostics to the output channel.
        this._engine = new RunEngine({
            updateActiveRuns: (count) => this._onActiveRunsChanged.fire(count),
            writeError: (message, error) => this._logger.error(message, undefined, error instanceof Error ? error : undefined),
            writeEvent: (event) => this._onRunEvent.fire(event),
            writeLog: (text, kind) => this.writeRunLog(text, kind),
            writeWarning: (message) => this._logger.warning(message)
        });
    }

    /** Live run events, for the webview console and badges. */
    public readonly onRunEvent = this._onRunEvent.event;

    /** Active run count changes, for the scheduler queue and the status pill. */
    public readonly onActiveRunsChanged = this._onActiveRunsChanged.event;

    /** Number of runs in flight. */
    public get activeRunCount(): number {
        return this._engine.activeRunCount;
    }

    /**
     * Releases the event emitters and cancels runs still in flight.
     */
    public dispose(): void {
        // Stop the runs in flight first, so no event fires into a disposed emitter.
        this._engine.stopAllRuns();
        this._onRunEvent.dispose();
        this._onActiveRunsChanged.dispose();
    }

    /**
     * Runs a set of bots and writes the run folder.
     *
     * @param request - The bots and options of the run.
     * @returns The run summary once every bot finished (or was canceled).
     */
    public async invokeRun(request: RunRequest): Promise<RunSummary> {
        // Read the manifest again, so a run always uses the project's current token, driver, and engine.
        const manifest = Utilities.updateManifest();

        // Run with the open project's values; data sources are sent as the bots name them, as before.
        return this._engine.invokeRun(request, {
            engine: Utilities.getEngineEndpoint(),
            environmentsFolder: Utilities.getEnvironmentsFolder(),
            isDataSourceResolved: false,
            manifest,
            reportsFolder: Utilities.getReportsFolder()
        });
    }

    /**
     * Stops a run: the bots in flight are stopped on the engine and unstarted bots are skipped.
     *
     * @param runId - The run to stop.
     * @returns True when the run was active.
     */
    public stopRun(runId: number): boolean {
        return this._engine.stopRun(runId);
    }

    // Writes one run console line to the G4 Test Wright output channel: failed and broken bots as warnings (a failed
    // bot is a test outcome, not an extension error), everything else as information.
    private writeRunLog(text: string, kind: string): void {
        const isProblem = kind === 'fail' || kind === 'warn';

        if (isProblem) {
            this._logger.warning(text);

            return;
        }

        this._logger.information(text);
    }
}
