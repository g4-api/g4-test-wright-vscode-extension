/*
 * Writes an exported bot script: a .cmd or .sh file that runs a bot, a bots folder, or a testing plan outside VS Code,
 * the way Test Wright runs it.
 *
 * An export is one folder, `<root>/bot-scripts/<project>/<name>/` (`<root>/bot-scripts/<project>/plans/<name>/` for a
 * plan), where the root is the project's sandbox:
 *
 *   run-<name>.cmd | run-<name>.sh   the script the user runs
 *   runner/g4-bot-runner.js          the bot runner (dist/g4-bot-runner.js), copied on every export
 *   export.json                      what the runner runs (BotScriptExport)
 *   bots/ manifest.json environments/ data/   raw copies, self-contained exports only; a plan whose bots come from
 *                                    several bots roots gets one bots/<root name>/ folder per root
 *   reports/                         run folders, created by the first run and kept when the export is replaced
 *
 * The script starts the runner on the sandbox Node, found relative to the script, and falls back to the Node on PATH,
 * so a self-contained export keeps working when its folder moves to another sandbox. Nothing here uses VS Code; the
 * Export as Script command asks the questions and calls this service.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { JsonReader } from '../extensions/json-reader';
import { ProjectLayout } from '../extensions/project-layout';

import {
    BotScriptExport,
    BotScriptMode,
    BotScriptPlanItem,
    BotScriptType
} from '../models/bot-script-models';
import type { PlanIteration } from '../models/test-wright-models';

import {
    BOT_EXTENSIONS,
    SKIPPED_FOLDERS
} from './bots-discovery-service';

// The folder under the root that holds every project's exports.
const EXPORTS_FOLDER_NAME = 'bot-scripts';

// The folder under a project's exports that holds its plan exports, so a plan never shares a name with a folder.
const PLANS_FOLDER_NAME = 'plans';

// How many folders an export sits below the sandbox root: bot-scripts/<project>/<name>, one more for a plan
// (bot-scripts/<project>/plans/<name>). The script finds the sandbox Node that many folders up.
const EXPORT_FOLDER_DEPTH = 3;
const PLAN_EXPORT_FOLDER_DEPTH = 4;

// The folder of an export that holds its run folders; replacing an export keeps it.
const REPORTS_FOLDER_NAME = 'reports';

// The folders and files a self-contained export copies into, and the runner's place in every export.
const BOTS_FOLDER_NAME = 'bots';
const DATA_FOLDER_NAME = 'data';
const ENVIRONMENTS_FOLDER_NAME = 'environments';
const EXPORT_FILE_NAME = 'export.json';
const MANIFEST_FILE_NAME = 'manifest.json';
const RUNNER_FOLDER_NAME = 'runner';
const RUNNER_FILE_NAME = 'g4-bot-runner.js';

// Characters a batch file expands or breaks on (% expands variables, line breaks end the line); removed from the
// export name before it goes into the script's comment line.
// Linear: one character class with a single quantifier.
const BATCH_UNSAFE_PATTERN = /[%\r\n]+/g;

/**
 * Builds and writes exported bot scripts.
 */
export class BotScriptExportService {
    /**
     * Finds the bot files of plan items that are not on the disk, so a plan export stops before it writes anything.
     *
     * @param items - The checked plan items.
     * @returns The missing bot files, each once, in plan order; empty when every bot is there.
     */
    public static async findMissingBots(items: PlanExportItem[]): Promise<string[]> {
        // Check each bot file once, even when several items point at it.
        const botPaths = [...new Set(items.map((item) => BotScriptExportService.getItemPath(item)))];
        const missingPaths: string[] = [];

        for (const botPath of botPaths) {
            try {
                const isFile = (await fs.stat(botPath)).isFile();

                if (!isFile) {
                    missingPaths.push(botPath);
                }
            } catch {
                missingPaths.push(botPath);
            }
        }

        return missingPaths;
    }

    /**
     * Returns the folder an export goes to: `<root>/bot-scripts/<project>/<name>`.
     *
     * @remarks
     * A bot or folder named `plans` exports to `plans_`, because `plans` holds the project's plan exports and replacing
     * an export clears its folder.
     *
     * @param rootFolder - The sandbox root, or the folder the user picked when the project names no sandbox.
     * @param projectName - The project name, from getProjectName.
     * @param exportName - The export name, from getExportName.
     * @returns The absolute export folder.
     */
    public static getExportFolder(rootFolder: string, projectName: string, exportName: string): string {
        const projectFolderName = ProjectLayout.newSafeFileName(projectName);
        const safeExportName = ProjectLayout.newSafeFileName(exportName);

        // Keep the plans folder for plan exports, so a folder export never replaces them.
        const isPlansName = safeExportName.toLowerCase() === PLANS_FOLDER_NAME;
        const exportFolderName = isPlansName ? `${safeExportName}_` : safeExportName;

        return path.resolve(rootFolder, EXPORTS_FOLDER_NAME, projectFolderName, exportFolderName);
    }

    /**
     * Returns the name of an export: the bot file name without its extension, or the folder name.
     *
     * @param targetPath - The exported bot file or folder.
     * @param isFolder - True when the target is a folder, whose name keeps any dot in it.
     * @returns The export name.
     */
    public static getExportName(targetPath: string, isFolder: boolean): string {
        return isFolder ? path.basename(targetPath) : path.basename(targetPath, path.extname(targetPath));
    }

    /**
     * Returns the folder a plan export goes to: `<root>/bot-scripts/<project>/plans/<name>`.
     *
     * @param rootFolder - The sandbox root, or the folder the user picked when the project names no sandbox.
     * @param projectName - The project name, from getProjectName.
     * @param planName - The export name the user gave the plan.
     * @returns The absolute export folder.
     */
    public static getPlanExportFolder(rootFolder: string, projectName: string, planName: string): string {
        const projectFolderName = ProjectLayout.newSafeFileName(projectName);
        const planFolderName = ProjectLayout.newSafeFileName(planName);

        return path.resolve(rootFolder, EXPORTS_FOLDER_NAME, projectFolderName, PLANS_FOLDER_NAME, planFolderName);
    }

    /**
     * Returns the project name of a project folder: the folder name, or the parent's name for a `src` folder.
     *
     * @remarks
     * A G4 Studio project keeps its manifest in `<project>/src`, so the folder that holds the manifest is usually named
     * src, which would name every project's exports the same.
     *
     * @param projectFolder - The folder that holds manifest.json.
     * @returns The project name.
     */
    public static getProjectName(projectFolder: string): string {
        const folderName = path.basename(projectFolder);

        return folderName.toLowerCase() === 'src' ? path.basename(path.dirname(projectFolder)) : folderName;
    }

    /**
     * Returns the file name of an export's script: `run-<name>.cmd` or `run-<name>.sh`.
     *
     * @param exportName - The export name.
     * @param scriptType - The script type.
     * @returns The script file name.
     */
    public static getScriptFileName(exportName: string, scriptType: BotScriptType): string {
        return `run-${ProjectLayout.newSafeFileName(exportName)}.${scriptType}`;
    }

    /**
     * Returns the text of an export's script.
     *
     * @remarks
     * The script finds the sandbox Node as many folders up as the export sits below the sandbox (three for
     * `<sandbox>/bot-scripts/<project>/<name>`, four for a plan), and uses the Node on PATH when it is not there. It
     * passes its export file and every argument to the runner, sets its own file name for the runner's help text, and
     * ends with the runner's exit code. A .cmd uses Windows line breaks, a .sh POSIX ones.
     *
     * @param scriptType - The script type.
     * @param exportName - The export name, for the comment line.
     * @param folderDepth - How many folders the export sits below the sandbox root.
     * @returns The script text.
     */
    public static newScriptText(scriptType: BotScriptType, exportName: string, folderDepth: number): string {
        // Name the sandbox root relative to the script folder, once per platform separator.
        const parentSegments = Array.from({ length: folderDepth }, () => '..');
        const windowsRoot = parentSegments.join('\\');
        const posixRoot = parentSegments.join('/');

        // Write the Windows batch file: %~dp0 is the script folder with a trailing backslash. The name loses the
        // characters cmd would expand, so a folder named with % never breaks the comment line.
        if (scriptType === 'cmd') {
            const commentName = exportName.replaceAll(BATCH_UNSAFE_PATTERN, '');

            return [
                '@echo off',
                `rem Runs the exported bots '${commentName}' with the Test Wright bot runner. List the options with --help.`,
                'setlocal',
                'set "G4_SCRIPT_NAME=%~nx0"',
                String.raw`set "G4_NODE=%~dp0${windowsRoot}\runtime\nodejs\node.exe"`,
                'if not exist "%G4_NODE%" set "G4_NODE=node"',
                String.raw`"%G4_NODE%" "%~dp0runner\g4-bot-runner.js" --export "%~dp0export.json" %*`,
                'exit /b %ERRORLEVEL%',
                ''
            ].join('\r\n');
        }

        // Write the POSIX shell script: exec hands Ctrl+C and the exit code straight to the runner.
        return [
            '#!/usr/bin/env sh',
            `# Runs the exported bots '${exportName}' with the Test Wright bot runner. List the options with --help.`,
            'script_folder=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
            'G4_SCRIPT_NAME=$(basename -- "$0")',
            'export G4_SCRIPT_NAME',
            `node_path="$script_folder/${posixRoot}/runtime/nodejs/bin/node"`,
            'if [ ! -x "$node_path" ]; then node_path=node; fi',
            'exec "$node_path" "$script_folder/runner/g4-bot-runner.js" --export "$script_folder/export.json" "$@"',
            ''
        ].join('\n');
    }

    /**
     * Tests whether an export folder already exists.
     *
     * @param exportFolder - The export folder.
     * @returns True when the folder exists.
     */
    public static async testExport(exportFolder: string): Promise<boolean> {
        try {
            return (await fs.stat(exportFolder)).isDirectory();
        } catch {
            return false;
        }
    }

    /**
     * Writes an export: the runner, the export file, the script, and, for a self-contained export, the copies.
     *
     * @remarks
     * An existing export is replaced: every file but its reports folder is removed first, so a bot that left the
     * project leaves the export too, and the runs made so far stay.
     *
     * @param options - What to export and where.
     * @returns The script that was written and what was copied.
     */
    public static async writeExport(options: WriteExportOptions): Promise<WriteExportResult> {
        // Clear the export folder but keep its run folders, and copy the runner.
        await BotScriptExportService.startExport(options.exportFolder, options.runnerPath);

        // Name the bots: the project's own files when linked, raw copies inside the export when self-contained.
        const isSelfContained = options.mode === 'self-contained';
        const copies = isSelfContained ? await BotScriptExportService.writeCopies(options) : null;
        const target = BotScriptExportService.getTarget(options.botsFolder, options.targetPath);

        // Write the export file and the script the user runs.
        const exportFile: BotScriptExport = {
            type: 'g4-test-wright-export',
            version: 1,
            name: options.exportName,
            mode: options.mode,
            exportedAt: new Date().toISOString(),
            botsFolder: copies === null ? options.botsFolder : BOTS_FOLDER_NAME,
            target,
            isFolder: options.isFolder,
            manifestPath: copies === null ? options.manifestPath : copies.manifestPath,
            environmentsFolder: copies === null ? options.environmentsFolder : copies.environmentsFolder,
            environment: options.environment,
            branding: { tokens: { ...options.brandingTokens } }
        };

        const scriptPath = await BotScriptExportService.writeScript({
            exportFile,
            exportFolder: options.exportFolder,
            folderDepth: EXPORT_FOLDER_DEPTH,
            scriptType: options.scriptType
        });

        return {
            scriptPath,
            botCount: copies?.botCount ?? 0,
            dataFileCount: copies?.dataFileCount ?? 0
        };
    }

    /**
     * Writes a plan export: the runner, the export file with the plan snapshot, the script, and, for a self-contained
     * export, the copies.
     *
     * @remarks
     * The export holds the checked items as the panel's Run sends them: plan order, duplicates, positions, data rows,
     * and the plan iterations. A linked export names each bot file by its absolute path; a self-contained one copies
     * each bot once, to `bots/<id>` when every item comes from one bots root, or to `bots/<root name>/<id>` when the
     * plan mixes roots. An existing export is replaced; its reports folder stays.
     *
     * @param options - The plan, what to export, and where.
     * @returns The script that was written and what was copied.
     */
    public static async writePlanExport(options: WritePlanExportOptions): Promise<WriteExportResult> {
        // Clear the export folder but keep its run folders, and copy the runner.
        await BotScriptExportService.startExport(options.exportFolder, options.runnerPath);

        // Name each item's bot: its own file when linked, the export's copy when self-contained.
        const isSelfContained = options.mode === 'self-contained';
        const copies = isSelfContained ? await BotScriptExportService.writePlanCopies(options) : null;
        const items = options.items.map((item) => {
            const sourcePath = BotScriptExportService.getItemPath(item);

            return BotScriptExportService.newPlanItem(item, copies?.botPaths.get(sourcePath) ?? sourcePath);
        });

        // Write the export file with the plan snapshot, and the script the user runs.
        const exportFile: BotScriptExport = {
            type: 'g4-test-wright-export',
            version: 2,
            name: options.exportName,
            mode: options.mode,
            exportedAt: new Date().toISOString(),
            botsFolder: copies === null ? options.botsFolder : BOTS_FOLDER_NAME,
            target: '',
            isFolder: false,
            manifestPath: copies === null ? options.manifestPath : copies.manifestPath,
            environmentsFolder: copies === null ? options.environmentsFolder : copies.environmentsFolder,
            environment: options.environment,
            branding: { tokens: { ...options.brandingTokens } },
            plan: {
                items,
                iterations: options.iterations.map((iteration) => ({ include: iteration.include !== false })),
                parallel: options.parallel
            }
        };

        const scriptPath = await BotScriptExportService.writeScript({
            exportFile,
            exportFolder: options.exportFolder,
            folderDepth: PLAN_EXPORT_FOLDER_DEPTH,
            scriptType: options.scriptType
        });

        return {
            scriptPath,
            botCount: copies?.botCount ?? 0,
            dataFileCount: copies?.dataFileCount ?? 0
        };
    }

    // Removes every entry of an export folder except its reports folder, and creates the folder when it is missing.
    private static async clearExport(exportFolder: string): Promise<void> {
        await fs.mkdir(exportFolder, { recursive: true });

        // Keep the run folders, so replacing an export never loses a run.
        const entries = await fs.readdir(exportFolder);
        const removedEntries = entries.filter((entry) => entry.toLowerCase() !== REPORTS_FOLDER_NAME);

        for (const entry of removedEntries) {
            await fs.rm(path.join(exportFolder, entry), { recursive: true, force: true });
        }
    }

    // Copies one bot into the export. A bot whose data source is a file gets the file copied into data/ and its source
    // pointed at the copy, relative to the bot copy; that bot is written again as indented JSON, so its own layout is
    // not kept. Every other bot is copied byte for byte.
    private static async copyBot(sourcePath: string, targetPath: string, dataFiles: DataFileCopies): Promise<void> {
        // Read the bot; a file that is not JSON is copied as it is and reported by the runner when it runs.
        let bot: any;

        try {
            bot = await JsonReader.readFile(sourcePath);
        } catch {
            bot = null;
        }

        // Copy the bot as it is when its data source names no file next to it or on the disk.
        const dataSourcePath = await BotScriptExportService.findDataSourceFile(bot, sourcePath);

        await fs.mkdir(path.dirname(targetPath), { recursive: true });

        if (dataSourcePath === '') {
            await fs.copyFile(sourcePath, targetPath);

            return;
        }

        // Copy the data file once, even when several bots share it, and point the bot copy at it.
        const dataCopyPath = await BotScriptExportService.copyDataFile(dataSourcePath, dataFiles);
        const relativeSource = path.relative(path.dirname(targetPath), dataCopyPath).split(path.sep).join('/');

        bot.dataSource.source = relativeSource;

        await fs.writeFile(targetPath, JSON.stringify(bot, null, 4), 'utf8');
    }

    // Copies a data source file into the export's data folder once; the same source path always maps to the same
    // copy, and two different files with one name get -2, -3... Returns the copy's path.
    private static async copyDataFile(sourcePath: string, dataFiles: DataFileCopies): Promise<string> {
        // Reuse the copy of a file another bot already named.
        const knownCopy = dataFiles.copies.get(sourcePath);

        if (knownCopy !== undefined) {
            return knownCopy;
        }

        // Pick a free name in data/: the file name, then name-2, name-3...
        const extension = path.extname(sourcePath);
        const baseName = path.basename(sourcePath, extension);
        const usedNames = new Set([...dataFiles.copies.values()].map((copyPath) => path.basename(copyPath).toLowerCase()));
        let fileName = `${baseName}${extension}`;

        for (let counter = 2; usedNames.has(fileName.toLowerCase()); counter++) {
            fileName = `${baseName}-${counter}${extension}`;
        }

        // Copy the file and remember where it went.
        const copyPath = path.join(dataFiles.folderPath, fileName);

        await fs.mkdir(dataFiles.folderPath, { recursive: true });
        await fs.copyFile(sourcePath, copyPath);
        dataFiles.copies.set(sourcePath, copyPath);

        return copyPath;
    }

    // Copies a folder with every file below it; an absent folder copies nothing. Returns the number of files copied.
    private static async copyFolder(sourceFolder: string, targetFolder: string): Promise<number> {
        try {
            await fs.cp(sourceFolder, targetFolder, { recursive: true });
        } catch (error: unknown) {
            const isMissing = (error as NodeJS.ErrnoException)?.code === 'ENOENT';

            if (isMissing) {
                return 0;
            }

            throw error;
        }

        const entries = await fs.readdir(targetFolder, { recursive: true, withFileTypes: true });

        return entries.filter((entry) => entry.isFile()).length;
    }

    // Copies the manifest and the environments of a self-contained export when the project has them. Returns the
    // export-relative paths the export file names; empty for what the project does not have.
    private static async copyProjectFiles(options: ProjectFileOptions): Promise<ProjectFileCopies> {
        // Copy the environments folder with every file in it; an empty or absent folder is not named.
        const environmentsCopyFolder = path.join(options.exportFolder, ENVIRONMENTS_FOLDER_NAME);
        const environmentCount = options.environmentsFolder === ''
            ? 0
            : await BotScriptExportService.copyFolder(options.environmentsFolder, environmentsCopyFolder);

        // Copy the manifest, which holds the token, the driver, and the engine address.
        const hasManifest = options.manifestPath !== '';

        if (hasManifest) {
            await fs.copyFile(options.manifestPath, path.join(options.exportFolder, MANIFEST_FILE_NAME));
        }

        return {
            environmentsFolder: environmentCount > 0 ? ENVIRONMENTS_FOLDER_NAME : '',
            manifestPath: hasManifest ? MANIFEST_FILE_NAME : ''
        };
    }

    // Finds the bot files of an exported file or folder: the file itself, or every bot file below the folder, as
    // Test Wright discovers them (hidden, node_modules, and reports folders skipped).
    private static async findBotFiles(targetPath: string, isFolder: boolean): Promise<string[]> {
        if (!isFolder) {
            return [targetPath];
        }

        // Walk the folder, keeping the bot extensions and skipping the folders discovery skips.
        const files: string[] = [];
        const entries = await fs.readdir(targetPath, { withFileTypes: true });

        for (const entry of entries) {
            const entryPath = path.join(targetPath, entry.name);
            const isSkippedFolder = entry.name.startsWith('.') || SKIPPED_FOLDERS.has(entry.name.toLowerCase());

            if (entry.isDirectory() && !isSkippedFolder) {
                files.push(...await BotScriptExportService.findBotFiles(entryPath, true));
            }

            if (entry.isFile() && BOT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
                files.push(entryPath);
            }
        }

        return files;
    }

    // Returns the absolute path of the file a bot's data source names: an absolute path, or a path relative to the
    // bot's folder, as Test Wright counts its rows. Inline JSON, Base64, and names with no file return empty.
    private static async findDataSourceFile(bot: any, botPath: string): Promise<string> {
        // Only a text source can name a file.
        const source = bot?.dataSource?.source;

        if (typeof source !== 'string' || source.trim() === '') {
            return '';
        }

        // Resolve the name as Test Wright does, and keep it only when a file is really there.
        const sourcePath = path.resolve(path.dirname(botPath), source.trim());

        try {
            return (await fs.stat(sourcePath)).isFile() ? sourcePath : '';
        } catch {
            return '';
        }
    }

    // Returns the absolute bot file of a plan item: its id below its own bots root.
    private static getItemPath(item: PlanExportItem): string {
        return path.resolve(item.folder, ...item.id.split('/'));
    }

    // Names the copy folder of each bots root of a plan: none when the plan has one root, so its bots copy to
    // bots/<id>; otherwise the root folder's name, with -2, -3... when two roots share a name.
    private static getRootFolderNames(rootFolders: string[]): Map<string, string> {
        const names = new Map<string, string>();

        // A plan from one root keeps the layout of a folder export.
        if (rootFolders.length === 1) {
            names.set(rootFolders[0], '');

            return names;
        }

        // Give each root its folder name, numbered when an earlier root took it already.
        const usedNames = new Set<string>();

        for (const rootFolder of rootFolders) {
            const baseName = ProjectLayout.newSafeFileName(path.basename(rootFolder));
            let name = baseName;

            for (let counter = 2; usedNames.has(name.toLowerCase()); counter++) {
                name = `${baseName}-${counter}`;
            }

            usedNames.add(name.toLowerCase());
            names.set(rootFolder, name);
        }

        return names;
    }

    // Names the exported bot or folder relative to the bots root, with forward slashes; empty for the root itself.
    private static getTarget(botsFolder: string, targetPath: string): string {
        return path.relative(botsFolder, targetPath).split(path.sep).join('/');
    }

    // Copies one plan item into the export file's form, with its bot file named the way the export reaches it.
    private static newPlanItem(item: PlanExportItem, botPath: string): BotScriptPlanItem {
        return {
            key: item.key,
            id: item.id,
            path: botPath,
            name: item.name,
            suite: item.suite,
            tags: [...item.tags],
            position: item.position,
            data: item.data.map((row) => ({ ...row }))
        };
    }

    // Prepares an export folder: removes everything but its reports folder, then copies the runner, so the export
    // keeps running the version it was exported with.
    private static async startExport(exportFolder: string, runnerPath: string): Promise<void> {
        // Clear the export folder but keep its run folders.
        await BotScriptExportService.clearExport(exportFolder);

        // Copy the runner into its own folder of the export.
        const runnerFolder = path.join(exportFolder, RUNNER_FOLDER_NAME);

        await fs.mkdir(runnerFolder, { recursive: true });
        await fs.copyFile(runnerPath, path.join(runnerFolder, RUNNER_FILE_NAME));
    }

    // Writes the copies of a self-contained export: the bots (under bots/, keeping their place below the bots root),
    // their data source files, the manifest, and the environments. Returns the export-relative paths to name.
    private static async writeCopies(options: WriteExportOptions): Promise<SelfContainedCopies> {
        // Copy each bot to the same place below the export's bots folder, so its id and suite stay the same.
        const botsCopyFolder = path.join(options.exportFolder, BOTS_FOLDER_NAME);
        const dataFiles: DataFileCopies = { folderPath: path.join(options.exportFolder, DATA_FOLDER_NAME), copies: new Map() };
        const botFiles = await BotScriptExportService.findBotFiles(options.targetPath, options.isFolder);

        for (const botFile of botFiles) {
            const targetPath = path.join(botsCopyFolder, path.relative(options.botsFolder, botFile));

            await BotScriptExportService.copyBot(botFile, targetPath, dataFiles);
        }

        // Copy the manifest and the environments the bots run with.
        const projectFiles = await BotScriptExportService.copyProjectFiles(options);

        return { botCount: botFiles.length, dataFileCount: dataFiles.copies.size, ...projectFiles };
    }

    // Writes the copies of a self-contained plan export: each bot once, below a folder per bots root when the plan
    // mixes roots, plus their data source files, the manifest, and the environments. Returns the export-relative path
    // of each bot copy by its source path.
    private static async writePlanCopies(options: WritePlanExportOptions): Promise<PlanCopies> {
        // Name a copy folder per bots root: none for a single root, the root's name (made unique) for several.
        const rootFolders = [...new Set(options.items.map((item) => path.resolve(item.folder)))];
        const rootNames = BotScriptExportService.getRootFolderNames(rootFolders);
        const dataFiles: DataFileCopies = { folderPath: path.join(options.exportFolder, DATA_FOLDER_NAME), copies: new Map() };
        const botPaths = new Map<string, string>();

        // Copy each bot once, even when several items point at it, keeping its id below its root's copy folder.
        for (const item of options.items) {
            const sourcePath = BotScriptExportService.getItemPath(item);

            if (botPaths.has(sourcePath)) {
                continue;
            }

            const relativePath = path.posix.join(BOTS_FOLDER_NAME, rootNames.get(path.resolve(item.folder)) ?? '', item.id);

            await BotScriptExportService.copyBot(sourcePath, path.join(options.exportFolder, relativePath), dataFiles);
            botPaths.set(sourcePath, relativePath);
        }

        // Copy the manifest and the environments the bots run with.
        const projectFiles = await BotScriptExportService.copyProjectFiles(options);

        return { botCount: botPaths.size, botPaths, dataFileCount: dataFiles.copies.size, ...projectFiles };
    }

    // Writes the export file and the script into an export folder, and returns the script path. The script goes last,
    // so it never names an export file that is not there yet.
    private static async writeScript(options: WriteScriptOptions): Promise<string> {
        // Write the export file the runner reads on every run.
        const { exportFile, exportFolder, folderDepth, scriptType } = options;

        await fs.writeFile(path.join(exportFolder, EXPORT_FILE_NAME), JSON.stringify(exportFile, null, 4), 'utf8');

        // Write the script, runnable on Linux and macOS without a chmod.
        const scriptPath = path.join(exportFolder, BotScriptExportService.getScriptFileName(exportFile.name, scriptType));

        await fs.writeFile(scriptPath, BotScriptExportService.newScriptText(scriptType, exportFile.name, folderDepth), 'utf8');
        await fs.chmod(scriptPath, 0o755);

        return scriptPath;
    }
}

// Compile-time contracts stay after the executable code, interfaces precede type aliases, and
// local dependency chains take priority over A-Z sorting.

/**
 * The data source files a self-contained export copied, shared by the bots that name them.
 */
interface DataFileCopies {
    /** The export's data folder. */
    folderPath: string;

    /** The copy of each source file, by the source file's absolute path. */
    copies: Map<string, string>;
}

/**
 * What a self-contained plan export copied: the counts, the project files, and where each bot went.
 */
interface PlanCopies extends ProjectFileCopies {
    /** The distinct bots copied; items that point at the same bot share one copy. */
    botCount: number;

    /** The export-relative path of each bot copy (forward slashes), by the bot's absolute source path. */
    botPaths: Map<string, string>;

    /** The data source files copied. */
    dataFileCount: number;
}

/**
 * The project files a self-contained export copies, and the export folder they go to.
 *
 * @remarks
 * Both export options carry these fields, so one helper copies the project files of a bot, folder, or plan export.
 */
interface ProjectFileOptions {
    /** The project's environments folder; empty when the project has none. */
    environmentsFolder: string;

    /** The folder the export goes to. */
    exportFolder: string;

    /** The project's manifest.json; empty when the project has none. */
    manifestPath: string;
}

/**
 * What a self-contained export copied, and the export-relative paths its export file names.
 */
interface SelfContainedCopies extends ProjectFileCopies {
    /** The bots copied. */
    botCount: number;

    /** The data source files copied. */
    dataFileCount: number;
}

/**
 * The project files a self-contained export copied, as export-relative paths its export file names.
 */
interface ProjectFileCopies {
    /** The copied environments folder, relative to the export; empty when nothing was copied. */
    environmentsFolder: string;

    /** The copied manifest, relative to the export; empty when the project has none. */
    manifestPath: string;
}

/**
 * What to export and where; the Export as Script command fills it from the user's answers.
 */
export interface WriteExportOptions {
    /** The project's bots folder (the bots root); ids and suites are named relative to it. */
    botsFolder: string;

    /** The branding placeholder values at export time, saved for the runner's report labels. */
    brandingTokens: Record<string, string>;

    /** The environment a run uses unless the command line names another; empty for none. */
    environment: string;

    /** The project's environments folder; empty when the project has none. */
    environmentsFolder: string;

    /** The folder the export goes to, from getExportFolder. */
    exportFolder: string;

    /** The export name, from getExportName. */
    exportName: string;

    /** True when the exported target is a folder. */
    isFolder: boolean;

    /** The project's manifest.json; empty when the project has none. */
    manifestPath: string;

    /** How the export reaches its bots. */
    mode: BotScriptMode;

    /** The bot runner to copy into the export (the extension's dist/g4-bot-runner.js). */
    runnerPath: string;

    /** The script type to write. */
    scriptType: BotScriptType;

    /** The exported bot file or folder, inside the bots root. */
    targetPath: string;
}

/**
 * What an export wrote.
 */
export interface WriteExportResult {
    /** The script the user runs. */
    scriptPath: string;

    /** The bots copied into a self-contained export; 0 for a linked export. */
    botCount: number;

    /** The data source files copied into a self-contained export; 0 for a linked export. */
    dataFileCount: number;
}

/**
 * What to export for a testing plan and where; the panel's Export plan as script fills it from the plan and the
 * user's answers.
 */
export interface WritePlanExportOptions {
    /** The panel's bots folder, recorded in a linked export's run.json; a self-contained export records bots. */
    botsFolder: string;

    /** The branding placeholder values at export time, saved for the runner's report labels. */
    brandingTokens: Record<string, string>;

    /** The environment a run uses unless the command line names another; empty for none. */
    environment: string;

    /** The project's environments folder; empty when the project has none. */
    environmentsFolder: string;

    /** The folder the export goes to, from getPlanExportFolder. */
    exportFolder: string;

    /** The export name the user gave the plan. */
    exportName: string;

    /** The checked plan items, in plan order, as the panel's Run sends them. */
    items: PlanExportItem[];

    /** The plan iterations, included or not; empty runs the suite once. */
    iterations: PlanIteration[];

    /** The project's manifest.json; empty when the project has none. */
    manifestPath: string;

    /** How the export reaches its bots. */
    mode: BotScriptMode;

    /** The Parallel Tests toggle of the plan: the run's default. */
    parallel: boolean;

    /** The bot runner to copy into the export (the extension's dist/g4-bot-runner.js). */
    runnerPath: string;

    /** The script type to write. */
    scriptType: BotScriptType;
}

/**
 * One checked plan item as the panel sends it for an export: the run fields, plus the bots root the item came from.
 *
 * @remarks
 * A plan may mix bots from several bots roots, so each item names its own root; its bot file is the id below it.
 */
export interface PlanExportItem {
    /** The plan item key. */
    key: string;

    /** The bot id: its path below its bots root, with forward slashes. */
    id: string;

    /** The bots root the item came from. */
    folder: string;

    /** The bot's display name. */
    name: string;

    /** The bot's suite. */
    suite: string;

    /** The bot's tags. */
    tags: string[];

    /** The item's one-based position in the whole plan. */
    position: number;

    /** The item's data rows, one per plan iteration; empty for a static bot. */
    data: Record<string, string>[];
}

/**
 * The export file and script one export writes, and where.
 */
interface WriteScriptOptions {
    /** The export file to write; its name names the script. */
    exportFile: BotScriptExport;

    /** The folder the export goes to. */
    exportFolder: string;

    /** How many folders the export sits below the sandbox root, so the script finds the sandbox Node. */
    folderDepth: number;

    /** The script type to write. */
    scriptType: BotScriptType;
}
