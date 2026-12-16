/*
 * Tests the exported bot runner: which bots an export runs, the exit codes, and one whole run against a stand-in
 * engine, which also proves the shared run engine still writes run.json, the reports, and the Allure results.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    BotScriptExport,
    BotScriptPlanItem,
    BotScriptRunnerOptions
} from '../../models/bot-script-models';
import { BotTest, RunSummary } from '../../models/test-wright-models';
import { BotScriptRunner } from '../../runner/bot-script-runner';

import { newPluginNode, newResponse } from './response-fixtures';

// Builds a discovered bot with the id given.
const newTest = (id: string): BotTest => ({
    id,
    name: path.posix.basename(id, '.json'),
    file: id,
    path: `/bots/${id}`,
    suite: path.posix.dirname(id),
    tags: []
});

// Builds an export of a target below the bots root.
const newExport = (target: string, isFolder: boolean): BotScriptExport => ({
    type: 'g4-test-wright-export',
    version: 1,
    name: 'smoke',
    mode: 'linked',
    exportedAt: '',
    botsFolder: '/bots',
    target,
    isFolder,
    manifestPath: '',
    environmentsFolder: '',
    environment: 'Staging',
    branding: { tokens: {} }
});

// The runner options of a call with no option but the export file.
const DEFAULT_OPTIONS: BotScriptRunnerOptions = {
    exportPath: 'e.json',
    isHelp: false,
    isOpenSkipped: false,
    isParallel: false,
    isReportSkipped: false,
    isSequential: false
};

// Builds an item of an exported plan.
const newPlanItem = (key: string, itemPath: string, position: number, data: Record<string, string>[] = []): BotScriptPlanItem => ({
    key,
    id: path.posix.basename(itemPath),
    path: itemPath,
    name: path.posix.basename(itemPath, '.json'),
    suite: '',
    tags: [],
    position,
    data
});

// Builds a run summary with the given counts.
const newSummary = (counts: Partial<RunSummary['tally']>, runFile = 'run.json'): RunSummary => ({
    runId: 1,
    tally: { total: 1, passed: 0, failed: 0, warning: 0, broken: 0, canceled: 0, ...counts },
    totalTime: 1,
    failed: false,
    canceled: false,
    runFolder: 'run',
    runFile
});

describe('BotScriptRunner helpers', () => {
    const tests = ['other.json', 'smoke/login.json', 'smoke/nested/search.json', 'smoke2/x.json'].map(newTest);

    it('runs the exported bot, the bots below the exported folder, or every bot of the root', () => {
        const getIds = (exportFile: BotScriptExport): string[] => BotScriptRunner.findExportedTests(tests, exportFile).map((test) => test.id);

        assert.deepEqual(getIds(newExport('smoke', true)), ['smoke/login.json', 'smoke/nested/search.json']);
        assert.deepEqual(getIds(newExport('smoke/login.json', false)), ['smoke/login.json']);
        assert.deepEqual(getIds(newExport('', true)), tests.map((test) => test.id));
    });

    it('numbers the bots as plan positions and lets the command line pick the environment', () => {
        const options = { ...DEFAULT_OPTIONS, isParallel: true };
        const request = BotScriptRunner.newRunRequest(tests.slice(1, 3), options, newExport('smoke', true));
        const overridden = BotScriptRunner.newRunRequest(tests.slice(1, 3), { ...options, environment: '' }, newExport('smoke', true));

        assert.deepEqual(request.tests.map((test) => [test.position, test.key]), [[1, 'smoke/login.json'], [2, 'smoke/nested/search.json']]);
        assert.equal(request.environment, 'Staging');
        assert.equal(request.parallel, true);
        assert.equal(request.collectAllure, true);
        assert.equal(overridden.environment, '');
    });

    it('passes warnings, fails failed, broken, and stopped executions, and reports a run without run.json as not run', () => {
        assert.equal(BotScriptRunner.getExitCode(newSummary({ passed: 1 })), 0);
        assert.equal(BotScriptRunner.getExitCode(newSummary({ warning: 1 })), 0);
        assert.equal(BotScriptRunner.getExitCode(newSummary({ failed: 1 })), 1);
        assert.equal(BotScriptRunner.getExitCode(newSummary({ broken: 1 })), 1);
        assert.equal(BotScriptRunner.getExitCode(newSummary({ canceled: 1 })), 1);
        assert.equal(BotScriptRunner.getExitCode(newSummary({ passed: 1 }, '')), 2);
    });

    it('opens the report by default, and not with --no-open, without a report, or in a CI job', () => {
        const options = { ...DEFAULT_OPTIONS };

        assert.equal(BotScriptRunner.testReportOpen('index.html', options, true), true);
        assert.equal(BotScriptRunner.testReportOpen('index.html', { ...options, isOpenSkipped: true }, true), false);
        assert.equal(BotScriptRunner.testReportOpen('', options, true), false);
        assert.equal(BotScriptRunner.testReportOpen('index.html', options, false), false);
    });

    it('runs a plan parallel by its exported toggle unless --parallel or --sequential names another way', () => {
        const options = { ...DEFAULT_OPTIONS };
        const parallelPlan = { ...newExport('', false), plan: { items: [], iterations: [], parallel: true } };

        assert.equal(BotScriptRunner.getParallel(options, parallelPlan), true);
        assert.equal(BotScriptRunner.getParallel({ ...options, isSequential: true }, parallelPlan), false);
        assert.equal(BotScriptRunner.getParallel(options, newExport('smoke', true)), false);
        assert.equal(BotScriptRunner.getParallel({ ...options, isParallel: true }, newExport('smoke', true)), true);
    });

    it('builds a plan run as the panel does: items with positions, rows, resolved files, and the iterations', () => {
        const options = { ...DEFAULT_OPTIONS };
        const exportFolder = path.resolve('exports', 'nightly');
        const plan = {
            items: [newPlanItem('k1', 'bots/smoke/login.json', 2, [{ User: 'a' }]), newPlanItem('k2', path.resolve('elsewhere', 'b.json'), 5)],
            iterations: [{ include: true }, { include: false }],
            parallel: false
        };
        const request = BotScriptRunner.newPlanRunRequest(exportFolder, options, { ...newExport('', false), plan });

        assert.deepEqual(request.tests.map((test) => [test.key, test.position, test.path]), [
            ['k1', 2, path.join(exportFolder, 'bots', 'smoke', 'login.json')],
            ['k2', 5, path.resolve('elsewhere', 'b.json')]
        ]);
        assert.deepEqual(request.tests[0].data, [{ User: 'a' }]);
        assert.deepEqual(request.iterations, [{ include: true }, { include: false }]);
        assert.equal(request.label, 'smoke');
    });

    it('accepts only a complete export file', () => {
        const exportFile = newExport('smoke', true);

        assert.equal(BotScriptRunner.testExportFile(exportFile), true);
        assert.equal(BotScriptRunner.testExportFile({ ...exportFile, type: 'g4-test-wright-run' }), false);
        assert.equal(BotScriptRunner.testExportFile({ ...exportFile, botsFolder: undefined }), false);
        assert.equal(BotScriptRunner.testExportFile({ ...exportFile, isFolder: 'yes' }), false);
        assert.equal(BotScriptRunner.testExportFile(null), false);

        // A plan export must carry a whole plan: items with their fields, iterations, and the parallel flag.
        const plan = { items: [newPlanItem('k1', 'bots/a.json', 1)], iterations: [], parallel: false };

        assert.equal(BotScriptRunner.testExportFile({ ...exportFile, version: 2, plan }), true);
        assert.equal(BotScriptRunner.testExportFile({ ...exportFile, version: 2, plan: { ...plan, parallel: 'no' } }), false);
        assert.equal(BotScriptRunner.testExportFile({ ...exportFile, version: 2, plan: { ...plan, iterations: [null] } }), false);
        assert.equal(BotScriptRunner.testExportFile({ ...exportFile, version: 2, plan: { ...plan, items: [{ key: 'k1' }] } }), false);
    });

    it('resolves relative export paths against the export folder and keeps absolute ones', () => {
        const exportFolder = path.resolve('exports', 'smoke');

        assert.equal(BotScriptRunner.resolveExportPath(exportFolder, 'bots'), path.join(exportFolder, 'bots'));
        assert.equal(BotScriptRunner.resolveExportPath(exportFolder, path.resolve('elsewhere')), path.resolve('elsewhere'));
        assert.equal(BotScriptRunner.resolveExportPath(exportFolder, ''), '');
    });

    it('finds the Allure CLI in the Windows and the Linux and macOS Node layouts', async () => {
        const rootFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-allure-'));
        const windowsCli = path.join(rootFolder, 'win', 'node_modules', 'allure', 'cli.js');
        const posixCli = path.join(rootFolder, 'posix', 'lib', 'node_modules', 'allure', 'cli.js');

        try {
            await fs.mkdir(path.dirname(windowsCli), { recursive: true });
            await fs.mkdir(path.dirname(posixCli), { recursive: true });
            await fs.writeFile(windowsCli, '');
            await fs.writeFile(posixCli, '');

            assert.equal(BotScriptRunner.findAllureCli(path.join(rootFolder, 'win', 'node.exe')), windowsCli);
            assert.equal(BotScriptRunner.findAllureCli(path.join(rootFolder, 'posix', 'bin', 'node')), posixCli);
            assert.equal(BotScriptRunner.findAllureCli(path.join(rootFolder, 'none', 'node')), '');
        } finally {
            await fs.rm(rootFolder, { recursive: true, force: true });
        }
    });
});

describe('BotScriptRunner.invoke', () => {
    let rootFolder = '';
    let exportPath = '';
    let server: http.Server;
    let engine = '';
    let requests: any[] = [];
    let lines: string[] = [];

    // Rewrites the export as a plan export of the search bot twice, with the iterations given.
    const writePlanExport = async (iterations: { include: boolean }[]): Promise<void> => {
        const newItem = (key: string, position: number): BotScriptPlanItem => ({
            ...newPlanItem(key, 'bots/smoke/search.json', position),
            id: 'smoke/search.json',
            name: 'search',
            suite: 'smoke'
        });
        const plan = { items: [newItem('k1', 1), newItem('k2', 2)], iterations, parallel: false };
        const exportFile = JSON.parse(await fs.readFile(exportPath, 'utf8'));
        const planExport = { ...exportFile, version: 2, target: '', isFolder: false, name: 'nightly', plan };

        await fs.writeFile(exportPath, JSON.stringify(planExport));
    };

    // A runner whose console lines are collected for the asserts; it never opens a browser.
    const newRunner = (): BotScriptRunner => new BotScriptRunner({
        isInteractive: false,
        nodePath: path.join(rootFolder, 'node'),
        openFile: () => assert.fail('The test runner opened a file.'),
        workingFolder: rootFolder,
        writeErrorLine: (text) => lines.push(text),
        writeLine: (text) => lines.push(text)
    });

    beforeEach(async () => {
        // Answer the ping, and answer every bot with one passing assertion, keeping the requests.
        requests = [];
        lines = [];
        server = http.createServer((request, response) => {
            const chunks: Buffer[] = [];

            request.on('data', (chunk) => chunks.push(chunk));
            request.on('end', () => {
                if (request.url === '/api/v4/g4/automation/invoke') {
                    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    response.writeHead(200, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify(newResponse([[[newPluginNode({ pluginName: 'Assert', evaluation: true })]]])));

                    return;
                }

                response.writeHead(200).end('{}');
            });
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

        const address = server.address() as { port: number };

        engine = `http://127.0.0.1:${address.port}`;

        // Lay out a self-contained export: a bot with a data file named relative to it, and a bot without data.
        rootFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-runner-'));
        exportPath = path.join(rootFolder, 'export.json');

        await fs.mkdir(path.join(rootFolder, 'bots', 'smoke'), { recursive: true });
        await fs.mkdir(path.join(rootFolder, 'data'));
        await fs.writeFile(path.join(rootFolder, 'data', 'users.json'), '[{"User":"a"}]');
        await fs.writeFile(path.join(rootFolder, 'bots', 'smoke', 'login.json'), '{ "stages": [], "dataSource": { "source": "../../data/users.json" } }');
        await fs.writeFile(path.join(rootFolder, 'bots', 'smoke', 'search.json'), '{ "stages": [] }');
        await fs.writeFile(path.join(rootFolder, 'manifest.json'), JSON.stringify({ authentication: { token: 'manifest-token' } }));
        const exportFile = { ...newExport('smoke', true), mode: 'self-contained', botsFolder: 'bots', manifestPath: 'manifest.json', environment: '' };

        await fs.writeFile(exportPath, JSON.stringify(exportFile));
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.rm(rootFolder, { recursive: true, force: true });
    });

    it('runs the exported bots like Test Wright, writes the run, and exits with 0', async () => {
        const runner = newRunner();
        const exitCode = await runner.invoke(['--export', exportPath, '--hub', engine, '--no-report'], 'run-smoke.cmd');

        // Every bot was sent with the manifest token, and the data file as the absolute path of the export's copy.
        assert.equal(exitCode, 0, lines.join('\n'));
        assert.equal(runner.getFinishedExitCode(), 0);
        assert.equal(requests.length, 2);
        assert.ok(requests.every((request) => request.authentication.token === 'manifest-token'));
        assert.equal(requests[0].dataSource.source, path.join(rootFolder, 'data', 'users.json'));

        // The run folder holds run.json with both bots passed, their reports, and the Allure results beside it.
        const runNames = await fs.readdir(path.join(rootFolder, 'reports'));
        const runName = runNames.find((name) => !name.endsWith('-allure')) ?? '';
        const runRecord = JSON.parse(await fs.readFile(path.join(rootFolder, 'reports', runName, 'run.json'), 'utf8'));
        const resultFiles = await fs.readdir(path.join(rootFolder, 'reports', `${runName}-allure`, 'results'));

        assert.equal(runRecord.tally.passed, 2);
        assert.equal(runRecord.label, 'smoke');
        assert.ok(resultFiles.filter((name) => name.endsWith('-result.json')).length >= 2);
    });

    it('runs an exported plan once per included iteration and names the reports by position and iteration', async () => {
        // Export a plan of the second bot twice, with three iterations of which the second is skipped.
        await writePlanExport([{ include: true }, { include: false }, { include: true }]);

        const exitCode = await newRunner().invoke(['--export', exportPath, '--hub', engine, '--no-report'], 'run-nightly.cmd');

        // Two items in two included iterations: four calls, recorded under their position and iteration.
        assert.equal(exitCode, 0, lines.join('\n'));
        assert.equal(requests.length, 4);

        const runNames = await fs.readdir(path.join(rootFolder, 'reports'));
        const runName = runNames.find((name) => !name.endsWith('-allure')) ?? '';
        const runRecord = JSON.parse(await fs.readFile(path.join(rootFolder, 'reports', runName, 'run.json'), 'utf8'));
        const reportFiles = runRecord.tests.map((test: any) => test.reportFile).sort();
        const expectedFiles = ['smoke.search.p1.i1.g4rpt', 'smoke.search.p1.i3.g4rpt', 'smoke.search.p2.i1.g4rpt', 'smoke.search.p2.i3.g4rpt'];

        assert.equal(runRecord.label, 'nightly');
        assert.equal(runRecord.tally.passed, 4);
        assert.deepEqual(reportFiles, expectedFiles);
        assert.ok(lines.some((line) => line.includes('a plan of 2 item(s)')));
    });

    it('runs nothing and exits with 2 when every iteration of the exported plan is excluded', async () => {
        await writePlanExport([{ include: false }, { include: false }]);

        const exitCode = await newRunner().invoke(['--export', exportPath, '--hub', engine, '--no-report'], 'run-nightly.cmd');

        assert.equal(exitCode, 2);
        assert.equal(requests.length, 0);
        assert.ok(lines.some((line) => line.includes('every iteration of the exported plan is excluded')));
    });

    it('runs nothing and exits with 2 when the engine does not answer or the export file is not one', async () => {
        const silentEngineCode = await newRunner().invoke(['--export', exportPath, '--hub', 'http://127.0.0.1:1'], 'run-smoke.cmd');
        const wrongFileCode = await newRunner().invoke(['--export', path.join(rootFolder, 'manifest.json')], 'run-smoke.cmd');

        assert.equal(silentEngineCode, 2);
        assert.equal(wrongFileCode, 2);
        assert.equal(requests.length, 0);
        assert.ok(lines.some((line) => line.includes('does not answer')));
        assert.ok(lines.some((line) => line.includes('is not a complete Test Wright export file')));
    });
});
