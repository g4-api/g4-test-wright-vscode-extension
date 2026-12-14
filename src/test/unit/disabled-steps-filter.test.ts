/*
 * Tests which steps Test Wright leaves out of the automation it sends, for the disabled flag the G4
 * Workflow Editor writes into a bot file.
 */
import * as assert from 'node:assert/strict';
import { DisabledStepsFilter } from '../../services/disabled-steps-filter';

// The capabilities block the Workflow Editor writes on a disabled step.
const DISABLED = { 'sqd:options': { disabled: true } };

describe('DisabledStepsFilter.newRunAutomation', () => {
    it('removes a disabled action and keeps its neighbors in order', () => {
        const automation = newAutomation([newJob([newRule('First'), newRule('Second', DISABLED), newRule('Third')])]);

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.deepEqual(getRuleNames(runAutomation), ['First', 'Third']);
    });

    it('removes a disabled job and a disabled stage with everything inside them', () => {
        const disabledJob = { ...newJob([newRule('InDisabledJob')]), capabilities: DISABLED };
        const disabledStage = { ...newStage([newJob([newRule('InDisabledStage')])]), capabilities: DISABLED };
        const automation = {
            stages: [newStage([newJob([newRule('Kept')]), disabledJob]), disabledStage]
        };

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.equal(runAutomation.stages.length, 1);
        assert.equal(runAutomation.stages[0].jobs.length, 1);
        assert.deepEqual(getRuleNames(runAutomation), ['Kept']);
    });

    it('removes a disabled container with its steps, and disabled steps at every depth', () => {
        const disabledLoop = { ...newRule('InvokeForLoop', DISABLED), rules: [newRule('InDisabledLoop')] };
        const loop = { ...newRule('InvokeForLoop'), rules: [newRule('InLoop'), newRule('OffInLoop', DISABLED)] };
        const condition = {
            ...newRule('SetCondition'),
            branches: { true: [newRule('InBranch'), newRule('OffInBranch', DISABLED)], false: [] }
        };
        const automation = newAutomation([newJob([disabledLoop, loop, condition])]);

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);
        const [runLoop, runCondition] = runAutomation.stages[0].jobs[0].rules;

        assert.deepEqual(runLoop.rules.map((rule: any) => rule.pluginName), ['InLoop']);
        assert.deepEqual(runCondition.branches.true.map((rule: any) => rule.pluginName), ['InBranch']);
        assert.deepEqual(runCondition.branches.false, []);
    });

    it('removes a job, a stage and a Parallel container that kept nothing', () => {
        const emptiedJob = newJob([newRule('Off', DISABLED)]);
        const emptiedParallel = { $type: 'Parallel', jobs: [newJob([newRule('OffLane', DISABLED)])] };
        const emptiedStage = newStage([newJob([newRule('OffToo', DISABLED)])]);
        const automation = {
            stages: [newStage([newJob([newRule('Kept')]), emptiedJob, emptiedParallel]), emptiedStage]
        };

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.equal(runAutomation.stages.length, 1);
        assert.equal(runAutomation.stages[0].jobs.length, 1);
    });

    it('removes an Input Actions Group that kept nothing, and keeps a loop that kept nothing', () => {
        const group = { ...newRule('InvokeInputActions'), rules: [newRule('AddKeyDown', DISABLED)] };
        const loop = { ...newRule('InvokeForLoop'), rules: [newRule('Off', DISABLED)] };
        const automation = newAutomation([newJob([group, loop])]);

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.deepEqual(getRuleNames(runAutomation), ['InvokeForLoop']);
        assert.deepEqual(runAutomation.stages[0].jobs[0].rules[0].rules, []);
    });

    it('keeps a job that was already empty', () => {
        const automation = newAutomation([newJob([]), newJob([newRule('Kept')])]);

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.equal(runAutomation.stages[0].jobs.length, 2);
    });

    it('keeps the bot unchanged and every other member as it is', () => {
        const automation = {
            authentication: { token: 'token' },
            driverParameters: { driver: 'MicrosoftEdgeDriver' },
            stages: [newStage([newJob([newRule('First'), newRule('Second', DISABLED)])])]
        };
        const snapshot = structuredClone(automation);

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.deepEqual(automation, snapshot);
        assert.deepEqual(runAutomation.authentication, snapshot.authentication);
        assert.deepEqual(runAutomation.driverParameters, snapshot.driverParameters);
    });

    it('keeps a step whose flag is not the value true', () => {
        const automation = newAutomation([newJob([
            newRule('NoFlag', { 'sqd:options': {} }),
            newRule('FalseFlag', { 'sqd:options': { disabled: false } }),
            newRule('TextFlag', { 'sqd:options': { disabled: 'true' } })
        ])]);

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.deepEqual(getRuleNames(runAutomation), ['NoFlag', 'FalseFlag', 'TextFlag']);
    });
});

describe('DisabledStepsFilter.testNothingToRun', () => {
    it('reports a bot whose every stage is disabled', () => {
        const automation = { stages: [{ ...newStage([newJob([newRule('Any')])]), capabilities: DISABLED }] };

        const runAutomation = DisabledStepsFilter.newRunAutomation(automation);

        assert.equal(DisabledStepsFilter.testNothingToRun(automation, runAutomation), true);
    });

    it('does not report a bot that keeps a stage, or one that never had a stage', () => {
        const automation = newAutomation([newJob([newRule('Kept')])]);
        const empty = { stages: [] };

        assert.equal(DisabledStepsFilter.testNothingToRun(automation, DisabledStepsFilter.newRunAutomation(automation)), false);
        assert.equal(DisabledStepsFilter.testNothingToRun(empty, DisabledStepsFilter.newRunAutomation(empty)), false);
    });
});

// Reads the plugin names of the rules of the first job of the first stage.
function getRuleNames(automation: any): string[] {
    return automation.stages[0].jobs[0].rules.map((rule: any) => rule.pluginName);
}

// Builds an automation with one stage that holds the given jobs.
function newAutomation(jobs: any[]): any {
    return { stages: [newStage(jobs)] };
}

// Builds a job with the given rules.
function newJob(rules: any[]): any {
    return { rules };
}

// Builds an action rule, with the given capabilities when there are any.
function newRule(pluginName: string, capabilities?: any): any {
    return capabilities === undefined
        ? { $type: 'Action', pluginName }
        : { $type: 'Action', capabilities, pluginName };
}

// Builds a stage with the given jobs.
function newStage(jobs: any[]): any {
    return { jobs };
}
