import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { BotScriptExportDialogs } from '../extensions/bot-script-export-dialogs';
import { Utilities } from '../extensions/utilities';

import { BotScriptExportService } from '../services/bot-script-export-service';
import { BrandingService } from '../services/branding-service';

import { CommandBase } from './command-base';

/**
 * Exports a bot or a bots folder as a .cmd or .sh script that runs it outside VS Code, the way Test Wright runs it
 * (`TestWright.ExportBotScript`, the Explorer's "Export as Script..." on bots/).
 *
 * @remarks
 * Asks how the export reaches the bots (linked or self-contained), the script type, and the default environment, then
 * writes the export under `<sandbox>/bot-scripts/<project>/<name>`. When the manifest names no sandbox, the user picks
 * the folder that takes its place. An existing export is replaced only after the user agrees; its reports stay. The
 * questions are shared with the panel's Export plan as script (BotScriptExportDialogs).
 */
export class ExportBotScriptCommand extends CommandBase {
    /**
     * Creates the command.
     *
     * @param context - The extension context (install path of the bot runner).
     */
    constructor(context: vscode.ExtensionContext) {
        super(context);
        this.command = 'TestWright.ExportBotScript';
    }

    /**
     * Asks the export questions and writes the export.
     *
     * @param commandArguments - The Explorer item the command was started on.
     */
    protected async onInvokeCommand(commandArguments?: any): Promise<void> {
        // Accept only a file or folder inside the project's bots folder, the place the Explorer menu is offered.
        const target = await ExportBotScriptCommand.readTarget(commandArguments);

        if (target === null) {
            return;
        }

        // Ask the three questions; any canceled question ends the export without writing anything.
        const mode = await BotScriptExportDialogs.selectMode('1/3');
        const scriptType = mode === undefined ? undefined : await BotScriptExportDialogs.selectScriptType('2/3');
        const environment = scriptType === undefined ? undefined : await BotScriptExportDialogs.selectEnvironment('3/3', '');

        const isCanceled = mode === undefined || scriptType === undefined || environment === undefined;

        if (isCanceled) {
            return;
        }

        // Find the root: the manifest's sandbox, or a folder the user picks in its place.
        const rootFolder = await BotScriptExportDialogs.findRootFolder();

        if (rootFolder === '') {
            return;
        }

        // Name the export folder, and replace an existing export only when the user agrees.
        const exportName = BotScriptExportService.getExportName(target.path, target.isFolder);
        const projectName = BotScriptExportService.getProjectName(Utilities.getProjectFolder());
        const exportFolder = BotScriptExportService.getExportFolder(rootFolder, projectName, exportName);

        if (!await BotScriptExportDialogs.confirmReplace(exportName, exportFolder)) {
            return;
        }

        // Write the export with the project's own paths; a self-contained export copies what they name.
        const projectFiles = await BotScriptExportDialogs.getProjectFiles();
        const result = await BotScriptExportService.writeExport({
            ...projectFiles,
            botsFolder: Utilities.getBotsFolder(),
            brandingTokens: BrandingService.getSettings().tokens,
            environment,
            exportFolder,
            exportName,
            isFolder: target.isFolder,
            mode,
            runnerPath: path.join(this.context.extensionPath, 'dist', 'g4-bot-runner.js'),
            scriptType,
            targetPath: target.path
        });

        // Log what was written and offer the next steps.
        await BotScriptExportDialogs.showExportResult({ exportName, logger: this.logger, mode, result });
    }

    // Reads the Explorer item the command was started on; returns null and explains when it is not a bot file or a
    // folder inside the project's bots folder.
    private static async readTarget(commandArguments: any): Promise<{ path: string; isFolder: boolean } | null> {
        // Accept a file URI only; the command palette does not offer the command.
        const targetPath: string = commandArguments instanceof vscode.Uri ? commandArguments.fsPath : '';
        const botsFolder = Utilities.getBotsFolder();
        const relativePath = path.relative(botsFolder, targetPath);
        const isInsideBots = targetPath !== '' && botsFolder !== '' && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);

        const isProject = Utilities.getManifest() !== null;

        if (!isInsideBots || !isProject) {
            const message = 'Export as Script works on a bot file or a folder inside the bots folder of an open {product} project.';

            vscode.window.showWarningMessage(BrandingService.getText(message));

            return null;
        }

        // Tell a folder from a file, because a folder runs every bot below it.
        try {
            const stat = await fs.stat(targetPath);

            return { path: targetPath, isFolder: stat.isDirectory() };
        } catch {
            vscode.window.showWarningMessage(`'${targetPath}' cannot be read.`);

            return null;
        }
    }
}
