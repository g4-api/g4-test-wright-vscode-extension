/*
 * Contracts of an exported bot script: the export file the Export as Script command writes, and the options the
 * exported bot runner reads from its command line.
 *
 * The export command (src/commands/export-bot-script.ts) and the runner (src/runner) are built into different
 * bundles; both read these contracts, so an export and the runner that runs it always agree.
 */
import type { PlanIteration } from './test-wright-models';

// Compile-time contracts only: interfaces precede type aliases, and local dependency chains take priority over
// A-Z sorting.

/**
 * The export file (export.json) beside an exported script; the runner reads it on every run.
 *
 * @remarks
 * Paths are absolute in a linked export, and relative to the export folder in a self-contained one, so a
 * self-contained export keeps working after its folder moves to another sandbox.
 */
export interface BotScriptExport {
    /** Identifies the file as a Test Wright bot script export. */
    type: 'g4-test-wright-export';

    /** The file format version: 1 for a bot or folder export, 2 for a plan export, which adds the plan section. */
    version: 1 | 2;

    /** The export name: the bot, folder, or plan name, also the name of the export folder. */
    name: string;

    /** How the export reaches its bots. */
    mode: BotScriptMode;

    /** When the export was written (ISO 8601). */
    exportedAt: string;

    /**
     * The bots root: a bot's id and suite are named relative to it, as Test Wright names them. A plan export records
     * the panel's bots folder here for run.json; its items name their own files.
     */
    botsFolder: string;

    /**
     * The exported bot or folder, relative to the bots root with forward slashes; empty for the whole bots root and
     * for a plan export.
     */
    target: string;

    /** True when the target is a folder, whose bots and subfolders all run. */
    isFolder: boolean;

    /** The project manifest.json; empty when the project has none. */
    manifestPath: string;

    /** The environments folder; empty when the project has none. */
    environmentsFolder: string;

    /** The environment a run uses unless the command line names another; empty for none. */
    environment: string;

    /**
     * The branding placeholder values at export time, so the reports carry the same labels as the extension's.
     */
    branding: {
        /** Placeholder values by name, such as product. */
        tokens: Record<string, string>;
    };

    /**
     * The exported testing plan (version 2); absent for a bot or folder export, whose bots are found in the bots root
     * on every run.
     */
    plan?: BotScriptPlan;
}

/**
 * The testing plan of a plan export: a snapshot of the checked plan items, taken when the plan was exported.
 *
 * @remarks
 * The items keep the plan order, duplicates, and each item's data rows, so the script runs exactly what Run in the
 * panel ran at export time. Edits to the plan need a new export; edits to a linked bot are picked up on every run.
 */
export interface BotScriptPlan {
    /** The checked plan items, in plan order; several items may point at the same bot. */
    items: BotScriptPlanItem[];

    /** The plan iterations, included or not; empty runs the suite once with each bot's own data source. */
    iterations: PlanIteration[];

    /** The Parallel Tests toggle at export time: the run's default unless --parallel or --sequential names one. */
    parallel: boolean;
}

/**
 * One checked item of an exported plan, as the panel's Run sends it.
 */
export interface BotScriptPlanItem {
    /** The plan item key: identifies this item among items that point at the same bot. */
    key: string;

    /** The bot id: its path below its bots root, with forward slashes; it names the bot's reports. */
    id: string;

    /** The bot file: absolute in a linked export, relative to the export folder in a self-contained one. */
    path: string;

    /** The bot's display name. */
    name: string;

    /** The bot's suite: its folder below its bots root. */
    suite: string;

    /** The bot's tags. */
    tags: string[];

    /** The item's one-based position in the whole plan, unchecked items included, as the panel numbers it. */
    position: number;

    /** The item's data rows, one per plan iteration; empty for a static bot. */
    data: Record<string, string>[];
}

/**
 * The command-line options of one runner call.
 */
export interface BotScriptRunnerOptions {
    /** The export.json the script names; required. */
    exportPath: string;

    /** The environment that replaces the export's default; undefined to keep the default. */
    environment?: string;

    /** The engine address that replaces the manifest's; undefined to keep the manifest's. */
    hub?: string;

    /** True to list the options and run nothing. */
    isHelp: boolean;

    /** True to leave the HTML report closed at the end of the run; by default it opens in the default browser. */
    isOpenSkipped: boolean;

    /** True to run the bots with one worker per CPU, as Parallel Tests does. */
    isParallel: boolean;

    /** True to write the Allure results but skip the HTML report. */
    isReportSkipped: boolean;

    /** True to run the bots one after another, even when the exported plan had Parallel Tests on. */
    isSequential: boolean;

    /** The folder the run folders go to; undefined for `<export>/reports`. */
    reportsFolder?: string;
}

/**
 * How an export reaches the bots it runs.
 *
 * - linked: the export names the project's own bots, manifest, and environments by absolute path, and every run reads
 *   them fresh, so edits to the bots are picked up.
 * - self-contained: the export holds raw copies of the bots, the manifest, the environments, and the data source
 *   files the bots name, and runs with no project at all.
 */
export type BotScriptMode = 'linked' | 'self-contained';

/**
 * The script type an export writes.
 *
 * - cmd: a Windows batch file.
 * - sh: a POSIX shell script for Linux and macOS.
 */
export type BotScriptType = 'cmd' | 'sh';
