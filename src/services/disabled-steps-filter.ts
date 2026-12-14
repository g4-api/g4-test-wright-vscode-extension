/*
 * Leaves the disabled steps of a bot out of the automation Test Wright sends to the engine.
 *
 * A step is disabled in the G4 Workflow Editor, which writes the flag into the bot file as
 * capabilities["sqd:options"].disabled on the step's entry. The engine does not know the flag, so every
 * client that runs a bot removes the disabled entries itself. The rules here are the rules of the
 * editor's own run filter (g4-services, components/g4-disabled-steps), so a bot runs the same steps from
 * Test Wright as from the canvas:
 * - a disabled entry is removed with everything inside it, at every depth;
 * - a Stage, a Job or a Parallel container that holds nothing after that is removed too, and so is an
 *   Input Actions Group, which the engine rejects without steps;
 * - a container that was already empty stays, so it runs or fails as it did before;
 * - the bot file is never changed: the filter returns a new automation.
 */

// The designer's own vendor block in an entry's capabilities, which holds the flag.
const DESIGNER_OPTIONS_KEY = 'sqd:options';

// Plugin whose container sends its steps as one gesture; the engine rejects it when it has none.
const INPUT_ACTIONS_GROUP_NAME = 'InvokeInputActions';

// Keys that hold the child entries of an automation entry, besides the branches of a switch.
const CHILD_ENTRIES_KEYS = ['stages', 'jobs', 'rules', 'transformers'];

// Keys whose entries are containers: a container with nothing left is not sent.
const CONTAINER_ENTRIES_KEYS = new Set(['stages', 'jobs']);

/**
 * Removes the disabled steps of an automation before it is sent to the engine.
 */
export class DisabledStepsFilter {
    /**
     * Why a bot that has nothing left to run is not sent to the engine.
     */
    public static readonly NOTHING_TO_RUN_MESSAGE = 'Nothing to run: every step is disabled.';

    /**
     * Returns the automation to run: the given one without its disabled entries.
     *
     * @remarks
     * Compute-only; the given automation is not changed. Members other than the child lists are copied as
     * they are, in their order.
     *
     * @param automation - The automation built from the bot file.
     * @returns A new automation without the disabled entries.
     */
    public static newRunAutomation(automation: AutomationEntry): AutomationEntry {
        return DisabledStepsFilter.newRunEntry(automation ?? {});
    }

    /**
     * Tests whether removing the disabled entries left the automation with nothing to run.
     *
     * @remarks
     * Compute-only. An automation that had no stages to begin with is not reported: it is sent as it is,
     * and the engine answers for it as it did before.
     *
     * @param automation - The automation built from the bot file.
     * @param runAutomation - The same automation without its disabled entries.
     * @returns True when the automation had stages and none is left.
     */
    public static testNothingToRun(automation: AutomationEntry, runAutomation: AutomationEntry): boolean {
        const stagesCount = Array.isArray(automation?.stages) ? automation.stages.length : 0;
        const runStagesCount = Array.isArray(runAutomation?.stages) ? runAutomation.stages.length : 0;

        return stagesCount > 0 && runStagesCount === 0;
    }

    // Counts the child entries an entry holds in its child lists.
    private static getChildrenCount(entry: AutomationEntry): number {
        return CHILD_ENTRIES_KEYS.reduce((count, key) => {
            const children = entry[key];

            return count + (Array.isArray(children) ? children.length : 0);
        }, 0);
    }

    // Removes the disabled entries of one list, at every depth. A container that kept nothing of the
    // children it had is removed with them; any other region may run without children.
    private static newRunEntries(entries: unknown[], isContainersList: boolean): unknown[] {
        const runEntries: unknown[] = [];

        for (const entry of entries) {
            // Keep a value that is not an entry as it is; only an entry can carry the flag.
            if (!DisabledStepsFilter.testEntry(entry)) {
                runEntries.push(entry);
                continue;
            }

            // Leave a disabled entry out with everything inside it.
            if (DisabledStepsFilter.testDisabled(entry)) {
                continue;
            }

            // Filter the entry's own children, then drop a container that was emptied by the filter.
            const runEntry = DisabledStepsFilter.newRunEntry(entry);
            const isContainer = isContainersList || entry.pluginName === INPUT_ACTIONS_GROUP_NAME;

            if (isContainer && DisabledStepsFilter.testEmptied(entry, runEntry)) {
                continue;
            }

            runEntries.push(runEntry);
        }

        return runEntries;
    }

    // Copies one entry with its child lists filtered; its other members stay as they are, in their order.
    private static newRunEntry(entry: AutomationEntry): AutomationEntry {
        const runEntry: AutomationEntry = { ...entry };

        // Filter every child list the entry has.
        for (const key of CHILD_ENTRIES_KEYS) {
            const children = entry[key];

            if (Array.isArray(children)) {
                runEntry[key] = DisabledStepsFilter.newRunEntries(children, CONTAINER_ENTRIES_KEYS.has(key));
            }
        }

        // A switch keeps its children by branch; a branch may end up empty, as an unused one is.
        if (DisabledStepsFilter.testEntry(entry.branches)) {
            const runBranches = Object
                .entries(entry.branches)
                .map(([name, branchEntries]) => {
                    const isEntriesList = Array.isArray(branchEntries);

                    return [name, isEntriesList ? DisabledStepsFilter.newRunEntries(branchEntries, false) : branchEntries];
                });

            runEntry.branches = Object.fromEntries(runBranches);
        }

        return runEntry;
    }

    // True when an entry carries the disabled flag itself.
    private static testDisabled(entry: AutomationEntry): boolean {
        const capabilities = entry.capabilities;
        const options = DisabledStepsFilter.testEntry(capabilities) ? capabilities[DESIGNER_OPTIONS_KEY] : undefined;

        return DisabledStepsFilter.testEntry(options) && options.disabled === true;
    }

    // True when an entry had children and kept none of them.
    private static testEmptied(entry: AutomationEntry, runEntry: AutomationEntry): boolean {
        const childrenCount = DisabledStepsFilter.getChildrenCount(entry);
        const runChildrenCount = DisabledStepsFilter.getChildrenCount(runEntry);

        return childrenCount > 0 && runChildrenCount === 0;
    }

    // True for {} objects (not arrays, not null), which is what an automation entry is.
    private static testEntry(value: unknown): value is AutomationEntry {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }
}

// Compile-time contracts stay after the executable code; there is one type alias and no interface, so
// there is no dependency chain to order.

/**
 * One entry of an automation: the automation itself, a stage, a job, a rule or a transformer.
 *
 * @remarks
 * Test Wright does not model the engine's automation contract; it forwards the bot file. The filter reads
 * only the child lists, the branches and the capabilities, so every other member stays untyped.
 */
type AutomationEntry = Record<string, any>;
