/*
 * The VS Code questions and notices of an exported bot script, shared by the Explorer's Export as Script and the
 * Test Wright panel's Export plan as script, so both ask the same way and answer the same way.
 *
 * Each question returns undefined (or an empty string for a folder) when the user cancels it, and the caller then
 * writes nothing. The plan export's whole flow lives here too: the panel hands over its plan and gets back what was
 * written, or why nothing was.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { Logger } from '../logging/logger';

import {
    BotScriptMode,
    BotScriptType
} from '../models/bot-script-models';
import type { PlanIteration } from '../models/test-wright-models';

import {
    BotScriptExportService,
    PlanExportItem,
    WriteExportResult
} from '../services/bot-script-export-service';
import { BotsDiscoveryService } from '../services/bots-discovery-service';
import { BrandingService } from '../services/branding-service';

import { ProjectLayout } from './project-layout';
import { Utilities } from './utilities';

// The item of the environment question that exports no default environment.
const NO_ENVIRONMENT_LABEL = '(none)';

// The export name a plan gets when it was never loaded from or saved to a file.
const DEFAULT_PLAN_NAME = 'plan';

// The number of questions a plan export asks: name, mode, script type, and environment.
const PLAN_QUESTION_COUNT = 4;

/**
 * Asks the export questions and shows the export notices.
 */
export class BotScriptExportDialogs {
    /**
     * Asks whether to replace an existing export; its reports folder is kept either way.
     *
     * @param exportName - The export name, for the message.
     * @param exportFolder - The export folder.
     * @returns True when there is no export yet, or the user agreed to replace it.
     */
    public static async confirmReplace(exportName: string, exportFolder: string): Promise<boolean> {
        // Nothing to replace: go on without asking.
        if (!await BotScriptExportService.testExport(exportFolder)) {
            return true;
        }

        // Ask in a modal, so the answer comes before anything is written.
        const message = `An export named '${exportName}' already exists in ${exportFolder}. Replace it? Its reports folder is kept.`;
        const answer = await vscode.window.showWarningMessage(message, { modal: true }, 'Replace');

        return answer === 'Replace';
    }

    /**
     * Returns the root an export goes under: the manifest's sandbox folder when it exists, otherwise a folder the user
     * picks.
     *
     * @returns The root folder, or an empty string when the user cancels the pick.
     */
    public static async findRootFolder(): Promise<string> {
        // Use the sandbox the manifest names, when it is there.
        const sandbox = Utilities.getManifest()?.sandbox;
        const sandboxFolder = typeof sandbox === 'string' ? sandbox.trim() : '';

        if (await BotScriptExportDialogs.testFolder(sandboxFolder)) {
            return sandboxFolder;
        }

        // Ask for a folder in its place; the export then uses the Node on PATH.
        const message = 'This project names no sandbox folder. Pick the folder to export into; the script will use the Node on PATH.';
        const answer = await vscode.window.showInformationMessage(message, { modal: true }, 'Pick Folder');

        if (answer !== 'Pick Folder') {
            return '';
        }

        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Export Here',
            title: 'Folder to export the bot script into'
        });

        return picked?.[0]?.fsPath ?? '';
    }

    /**
     * Exports a testing plan from the Test Wright panel: asks the four questions, checks the bots, and writes the
     * export under `<sandbox>/bot-scripts/<project>/plans/<name>`.
     *
     * @param request - The plan as the panel sends it, and the runner and logger to use.
     * @returns The written script, or canceled, or the reason nothing was written.
     *
     * @remarks
     * A checked item whose bot file is gone stops the export before any question, so a script never runs half a plan.
     */
    public static async invokePlanExport(request: PlanExportRequest): Promise<PlanExportResult> {
        // Refuse an empty plan or a project without a manifest; the panel's button prevents both.
        const isEmpty = request.items.length === 0;
        const isProject = Utilities.getManifest() !== null;

        if (isEmpty || !isProject) {
            return { error: BrandingService.getText('Export plan as script needs checked plan items in an open {product} project.') };
        }

        // Stop when a checked item's bot file is gone, and name every missing file.
        const missingBots = await BotScriptExportService.findMissingBots(request.items);

        if (missingBots.length > 0) {
            const message = `The plan was not exported: ${missingBots.length} bot file(s) are missing. Fix the plan first.`;

            await vscode.window.showErrorMessage(message, { modal: true, detail: missingBots.join('\n') });

            return { error: `${message} ${missingBots.join(', ')}` };
        }

        // Ask the four questions; any canceled question ends the export without writing anything.
        const answers = await BotScriptExportDialogs.selectPlanAnswers(request);

        if (answers === null) {
            return { isCanceled: true };
        }

        // Find the root and the export folder, and replace an existing export only when the user agrees.
        const rootFolder = await BotScriptExportDialogs.findRootFolder();

        if (rootFolder === '') {
            return { isCanceled: true };
        }

        const projectName = BotScriptExportService.getProjectName(Utilities.getProjectFolder());
        const exportFolder = BotScriptExportService.getPlanExportFolder(rootFolder, projectName, answers.name);

        if (!await BotScriptExportDialogs.confirmReplace(answers.name, exportFolder)) {
            return { isCanceled: true };
        }

        // Write the export with the project's own files; a self-contained export copies them.
        const projectFiles = await BotScriptExportDialogs.getProjectFiles();
        const result = await BotScriptExportService.writePlanExport({
            ...projectFiles,
            botsFolder: request.botsFolder,
            brandingTokens: BrandingService.getSettings().tokens,
            environment: answers.environment,
            exportFolder,
            exportName: answers.name,
            items: request.items,
            iterations: request.iterations,
            mode: answers.mode,
            parallel: request.parallel,
            runnerPath: request.runnerPath,
            scriptType: answers.scriptType
        });

        // Report what was written, without waiting for the user to act on the notice.
        void BotScriptExportDialogs.showExportResult({ exportName: answers.name, logger: request.logger, mode: answers.mode, result });

        return { scriptPath: result.scriptPath };
    }

    /**
     * Returns the project files an export names: the manifest, and the environments folder when it exists.
     *
     * @returns The manifest path and the environments folder; empty for what the project does not have.
     */
    public static async getProjectFiles(): Promise<{ environmentsFolder: string; manifestPath: string }> {
        // Name the manifest the project reads, beside the project folder.
        const manifestPath = Utilities.getManifest() === null ? '' : path.join(Utilities.getProjectFolder(), 'manifest.json');

        // Name the environments folder only when it is on the disk, so an export never names a missing folder.
        const environmentsFolder = Utilities.getEnvironmentsFolder();
        const isEnvironmentsFolder = await BotScriptExportDialogs.testFolder(environmentsFolder);

        return { environmentsFolder: isEnvironmentsFolder ? environmentsFolder : '', manifestPath };
    }

    /**
     * Asks for the environment the script uses by default: none, or one of the project's environment files the engine
     * accepts.
     *
     * @param step - The question's place, such as '3/3', for the title.
     * @param preferredName - The environment listed first and selected, such as the panel's; empty for none.
     * @returns The environment name, an empty string for none, or undefined when the user cancels.
     */
    public static async selectEnvironment(step: string, preferredName: string): Promise<string | undefined> {
        // List only the environments a run can push to the engine.
        const environments = await BotsDiscoveryService.findEnvironments(Utilities.getEnvironmentsFolder());
        const items: vscode.QuickPickItem[] = [
            { label: NO_ENVIRONMENT_LABEL, description: 'Run without an environment' },
            ...environments
                .filter((environment) => environment.issue === '')
                .map((environment) => ({ label: environment.name, description: `${environment.parameterCount} parameter(s)` }))
        ];

        // Move the preferred environment to the top, so Enter keeps it.
        const preferredIndex = items.findIndex((item) => item.label === preferredName);

        if (preferredIndex > 0) {
            items.unshift(...items.splice(preferredIndex, 1));
        }

        // Ask, and map the none item to an empty name.
        const picked = await vscode.window.showQuickPick(items, {
            title: `Export as Script (${step}): default environment`,
            placeHolder: 'The script runs under this environment unless --environment names another'
        });

        if (picked === undefined) {
            return undefined;
        }

        return picked.label === NO_ENVIRONMENT_LABEL ? '' : picked.label;
    }

    /**
     * Asks how the export reaches its bots.
     *
     * @param step - The question's place, such as '1/3', for the title.
     * @returns The mode, or undefined when the user cancels.
     */
    public static async selectMode(step: string): Promise<BotScriptMode | undefined> {
        // Describe both modes, so the user sees what each one writes before picking.
        const items: (vscode.QuickPickItem & { mode: BotScriptMode })[] = [
            {
                label: 'Linked',
                description: 'Runs the project files',
                detail: 'Reads the bots, manifest, and environments from this project on every run.',
                mode: 'linked'
            },
            {
                label: 'Self-contained',
                description: 'Runs copies',
                detail: 'Copies the bots, manifest, environments, and data files next to the script; it runs with no project.',
                mode: 'self-contained'
            }
        ];

        // Ask, and return the picked mode.
        const picked = await vscode.window.showQuickPick(items, { title: `Export as Script (${step}): how the script reaches the bots` });

        return picked?.mode;
    }

    /**
     * Asks for the script type, offering the current platform's type first.
     *
     * @param step - The question's place, such as '2/3', for the title.
     * @returns The script type, or undefined when the user cancels.
     */
    public static async selectScriptType(step: string): Promise<BotScriptType | undefined> {
        // Offer both types, with the current platform's type first so Enter picks it.
        const windowsItem = { label: '.cmd', description: 'Windows batch file', scriptType: 'cmd' as BotScriptType };
        const posixItem = { label: '.sh', description: 'Shell script for Linux and macOS', scriptType: 'sh' as BotScriptType };
        const isWindows = process.platform === 'win32';
        const items = isWindows ? [windowsItem, posixItem] : [posixItem, windowsItem];

        // Ask, and return the picked type.
        const picked = await vscode.window.showQuickPick(items, { title: `Export as Script (${step}): script type` });

        return picked?.scriptType;
    }

    /**
     * Logs what an export wrote and offers the next steps: show the script, or copy its path to run it.
     *
     * @param options - The export name, its mode, what was written, and the logger.
     */
    public static async showExportResult(options: ExportResultOptions): Promise<void> {
        // Name what was copied, for a self-contained export only.
        const { exportName, logger, mode, result } = options;
        const copiedText = mode === 'self-contained'
            ? ` Copied ${result.botCount} bot(s) and ${result.dataFileCount} data file(s).`
            : '';

        logger.information(`Exported '${exportName}' (${mode}) to ${result.scriptPath}.${copiedText}`);

        // Offer the next steps, and act on the one the user picks.
        const messageText = `Exported '${exportName}' as ${path.basename(result.scriptPath)}.${copiedText}`;
        const action = await vscode.window.showInformationMessage(messageText, 'Reveal Script', 'Copy Path');

        if (action === 'Reveal Script') {
            await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(result.scriptPath));
        }

        if (action === 'Copy Path') {
            await vscode.env.clipboard.writeText(result.scriptPath);
        }
    }

    /**
     * Tests whether a path is an existing folder.
     *
     * @param folderPath - The path; empty is never a folder.
     * @returns True when the folder exists.
     */
    public static async testFolder(folderPath: string): Promise<boolean> {
        if (folderPath === '') {
            return false;
        }

        try {
            return (await fs.stat(folderPath)).isDirectory();
        } catch {
            return false;
        }
    }

    // Asks the four plan questions in order: the export name (prefilled with the plan's name), the mode, the script
    // type, and the environment (the panel's first). Returns null when the user cancels any of them.
    private static async selectPlanAnswers(request: PlanExportRequest): Promise<PlanAnswers | null> {
        // Ask for the name first, so the user sees which export the next questions belong to.
        const name = await vscode.window.showInputBox({
            title: `Export as Script (1/${PLAN_QUESTION_COUNT}): export name`,
            prompt: 'The export folder and the script are named after it: plans/<name>/run-<name>',
            value: request.planName.trim() || DEFAULT_PLAN_NAME,
            validateInput: BotScriptExportDialogs.testExportName
        });

        if (name === undefined) {
            return null;
        }

        // Ask the three questions the Explorer export asks; the panel's environment comes first.
        const mode = await BotScriptExportDialogs.selectMode(`2/${PLAN_QUESTION_COUNT}`);
        const scriptType = mode === undefined ? undefined : await BotScriptExportDialogs.selectScriptType(`3/${PLAN_QUESTION_COUNT}`);
        const environment = scriptType === undefined
            ? undefined
            : await BotScriptExportDialogs.selectEnvironment(`4/${PLAN_QUESTION_COUNT}`, request.environment);

        const isCanceled = mode === undefined || scriptType === undefined || environment === undefined;

        return isCanceled ? null : { environment, mode, name: name.trim(), scriptType };
    }

    // Checks an export name as the user types it: a name is needed, and one made of dots only would name an existing
    // folder. Returns the problem to show, or undefined when the name is fine.
    private static testExportName(value: string): string | undefined {
        const name = value.trim();

        if (name === '') {
            return 'Enter a name for the export.';
        }

        const dotsMessage = 'A name made of dots only names an existing folder; enter another name.';

        return ProjectLayout.testDotsOnlyName(name) ? dotsMessage : undefined;
    }
}

// Compile-time contracts stay after the executable code, interfaces precede type aliases, and
// local dependency chains take priority over A-Z sorting.

/**
 * What showExportResult reports.
 */
interface ExportResultOptions {
    /** The export name. */
    exportName: string;

    /** The logger of the caller, for the output channel line. */
    logger: Logger;

    /** How the export reaches its bots. */
    mode: BotScriptMode;

    /** What the export wrote. */
    result: WriteExportResult;
}

/**
 * The answers to the four plan export questions.
 */
interface PlanAnswers {
    /** The default environment; empty for none. */
    environment: string;

    /** How the export reaches its bots. */
    mode: BotScriptMode;

    /** The export name. */
    name: string;

    /** The script type. */
    scriptType: BotScriptType;
}

/**
 * The plan the Test Wright panel exports, and what the export needs from the host.
 *
 * @remarks
 * The panel sends the checked items as its Run sends them, so the script runs exactly what Run ran at export time.
 */
export interface PlanExportRequest {
    /** The panel's bots folder, recorded in a linked export's run.json. */
    botsFolder: string;

    /** The panel's selected environment, listed first in the environment question; empty for none. */
    environment: string;

    /** The checked plan items, in plan order. */
    items: PlanExportItem[];

    /** The plan iterations, included or not. */
    iterations: PlanIteration[];

    /** The logger of the caller, for the output channel line. */
    logger: Logger;

    /** The Parallel Tests toggle: the script's default. */
    parallel: boolean;

    /** The loaded or saved plan's name, which prefills the name question; empty for an unsaved plan. */
    planName: string;

    /** The bot runner to copy into the export (the extension's dist/g4-bot-runner.js). */
    runnerPath: string;
}

/**
 * What a plan export did, for the panel's console.
 */
export interface PlanExportResult {
    /** The reason nothing was written; absent when the export ran or was canceled. */
    error?: string;

    /** True when the user canceled a question. */
    isCanceled?: boolean;

    /** The script that was written; absent when nothing was. */
    scriptPath?: string;
}
