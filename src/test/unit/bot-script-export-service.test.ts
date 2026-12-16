/*
 * Tests the Export as Script output: the export folder name, the script text, and what a linked and a self-contained
 * export of a bot folder and of a testing plan write.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    BotScriptExportService,
    PlanExportItem,
    WriteExportOptions,
    WritePlanExportOptions
} from '../../services/bot-script-export-service';

describe('BotScriptExportService names', () => {
    it('names the project by its folder, or by the parent of a src folder', () => {
        assert.equal(BotScriptExportService.getProjectName(path.join('C:', 'projects', 'shop', 'src')), 'shop');
        assert.equal(BotScriptExportService.getProjectName(path.join('C:', 'projects', 'shop')), 'shop');
    });

    it('names the export by the bot file without its extension, or by the folder with its dots', () => {
        assert.equal(BotScriptExportService.getExportName(path.join('bots', 'login.g4bot'), false), 'login');
        assert.equal(BotScriptExportService.getExportName(path.join('bots', 'smoke.v2'), true), 'smoke.v2');
    });

    it('places the export under bot-scripts, by project and export name', () => {
        const exportFolder = BotScriptExportService.getExportFolder(path.resolve('sandbox'), 'shop', 'a:b');

        assert.equal(exportFolder, path.resolve('sandbox', 'bot-scripts', 'shop', 'a_b'));
        assert.equal(BotScriptExportService.getScriptFileName('login', 'cmd'), 'run-login.cmd');
    });

    it('keeps the plans folder and the dot-only names away from a folder export, so Replace never clears other exports', () => {
        const exportsFolder = path.resolve('sandbox', 'bot-scripts', 'shop');

        assert.equal(BotScriptExportService.getExportFolder(path.resolve('sandbox'), 'shop', 'Plans'), path.join(exportsFolder, 'Plans_'));
        assert.equal(BotScriptExportService.getExportFolder(path.resolve('sandbox'), 'shop', '..'), path.join(exportsFolder, '_'));
        assert.equal(BotScriptExportService.getPlanExportFolder(path.resolve('sandbox'), 'shop', '.'), path.join(exportsFolder, 'plans', '_'));
    });

    it('places a plan export under bot-scripts/<project>/plans, so it never shares a folder export name', () => {
        const exportFolder = BotScriptExportService.getPlanExportFolder(path.resolve('sandbox'), 'shop', 'smoke');

        assert.equal(exportFolder, path.resolve('sandbox', 'bot-scripts', 'shop', 'plans', 'smoke'));
    });
});

describe('BotScriptExportService.newScriptText', () => {
    it('writes a batch file that runs the copied runner on the sandbox Node, or the Node on PATH', () => {
        const text = BotScriptExportService.newScriptText('cmd', 'login', 3);

        assert.ok(text.includes('\r\n'));
        assert.ok(text.startsWith('@echo off\r\n'));
        assert.ok(text.includes(String.raw`set "G4_NODE=%~dp0..\..\..\runtime\nodejs\node.exe"`));
        assert.ok(text.includes('if not exist "%G4_NODE%" set "G4_NODE=node"'));
        assert.ok(text.includes(String.raw`"%G4_NODE%" "%~dp0runner\g4-bot-runner.js" --export "%~dp0export.json" %*`));
        assert.ok(text.trimEnd().endsWith('exit /b %ERRORLEVEL%'));
    });

    it('finds the sandbox Node one folder further up for a plan export', () => {
        const batchText = BotScriptExportService.newScriptText('cmd', 'smoke', 4);
        const shellText = BotScriptExportService.newScriptText('sh', 'smoke', 4);

        assert.ok(batchText.includes(String.raw`set "G4_NODE=%~dp0..\..\..\..\runtime\nodejs\node.exe"`));
        assert.ok(shellText.includes('node_path="$script_folder/../../../../runtime/nodejs/bin/node"'));
    });

    it('keeps characters cmd expands out of the batch comment line', () => {
        const text = BotScriptExportService.newScriptText('cmd', '100%~dp0', 3);

        assert.ok(text.includes("rem Runs the exported bots '100~dp0' with"));
    });

    it('writes a shell script with POSIX line breaks that hands over to the runner with exec', () => {
        const text = BotScriptExportService.newScriptText('sh', 'login', 3);

        assert.ok(!text.includes('\r'));
        assert.ok(text.startsWith('#!/usr/bin/env sh\n'));
        assert.ok(text.includes('node_path="$script_folder/../../../runtime/nodejs/bin/node"'));
        assert.ok(text.includes('exec "$node_path" "$script_folder/runner/g4-bot-runner.js" --export "$script_folder/export.json" "$@"'));
    });
});

describe('BotScriptExportService.writeExport', () => {
    let rootFolder = '';
    let projectFolder = '';
    let options: WriteExportOptions;

    beforeEach(async () => {
        // Lay out a project: two bots in a suite (one with a data file), a bot outside it, a manifest, an environment.
        rootFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-export-'));
        projectFolder = path.join(rootFolder, 'project');

        const botsFolder = path.join(projectFolder, 'bots');
        const smokeFolder = path.join(botsFolder, 'smoke');

        await fs.mkdir(path.join(smokeFolder, 'nested'), { recursive: true });
        await fs.mkdir(path.join(projectFolder, 'data'));
        await fs.mkdir(path.join(projectFolder, 'environments'));
        await fs.writeFile(path.join(projectFolder, 'data', 'users.json'), '[{"User":"a"},{"User":"b"}]');
        await fs.writeFile(path.join(smokeFolder, 'login.json'), '{ "stages": [], "dataSource": { "source": "../../data/users.json" } }');
        await fs.writeFile(path.join(smokeFolder, 'nested', 'search.json'), '{ "stages": [],   "dataSource": { "source": "[{\\"Q\\":1}]" } }');
        await fs.writeFile(path.join(botsFolder, 'other.json'), '{ "stages": [] }');
        await fs.writeFile(path.join(projectFolder, 'manifest.json'), '{ "authentication": { "token": "t" } }');
        await fs.writeFile(path.join(projectFolder, 'environments', 'Staging.json'), '{ "Url": "x" }');
        await fs.writeFile(path.join(rootFolder, 'g4-bot-runner.js'), '// runner');

        options = {
            botsFolder,
            brandingTokens: { product: 'Acme' },
            environment: 'Staging',
            environmentsFolder: path.join(projectFolder, 'environments'),
            exportFolder: path.join(rootFolder, 'bot-scripts', 'project', 'smoke'),
            exportName: 'smoke',
            isFolder: true,
            manifestPath: path.join(projectFolder, 'manifest.json'),
            mode: 'linked',
            runnerPath: path.join(rootFolder, 'g4-bot-runner.js'),
            scriptType: 'cmd',
            targetPath: smokeFolder
        };
    });

    afterEach(async () => {
        await fs.rm(rootFolder, { recursive: true, force: true });
    });

    it('writes a linked export that names the project files by absolute path', async () => {
        const result = await BotScriptExportService.writeExport(options);
        const exportFile = JSON.parse(await fs.readFile(path.join(options.exportFolder, 'export.json'), 'utf8'));

        assert.equal(result.scriptPath, path.join(options.exportFolder, 'run-smoke.cmd'));
        assert.equal(result.botCount, 0);
        assert.equal(await fs.readFile(path.join(options.exportFolder, 'runner', 'g4-bot-runner.js'), 'utf8'), '// runner');
        assert.deepEqual({ ...exportFile, exportedAt: '' }, {
            type: 'g4-test-wright-export',
            version: 1,
            name: 'smoke',
            mode: 'linked',
            exportedAt: '',
            botsFolder: options.botsFolder,
            target: 'smoke',
            isFolder: true,
            manifestPath: options.manifestPath,
            environmentsFolder: options.environmentsFolder,
            environment: 'Staging',
            branding: { tokens: { product: 'Acme' } }
        });
        assert.deepEqual((await fs.readdir(options.exportFolder)).sort(), ['export.json', 'run-smoke.cmd', 'runner']);
    });

    it('copies the bots raw, the data files once with the bot pointed at the copy, the manifest, and the environments', async () => {
        const result = await BotScriptExportService.writeExport({ ...options, mode: 'self-contained', scriptType: 'sh' });
        const exportFile = JSON.parse(await fs.readFile(path.join(options.exportFolder, 'export.json'), 'utf8'));
        const loginCopy = JSON.parse(await fs.readFile(path.join(options.exportFolder, 'bots', 'smoke', 'login.json'), 'utf8'));
        const searchCopy = await fs.readFile(path.join(options.exportFolder, 'bots', 'smoke', 'nested', 'search.json'), 'utf8');

        // The export names its own copies relative to its folder.
        assert.equal(exportFile.botsFolder, 'bots');
        assert.equal(exportFile.target, 'smoke');
        assert.equal(exportFile.manifestPath, 'manifest.json');
        assert.equal(exportFile.environmentsFolder, 'environments');
        assert.equal(result.botCount, 2);
        assert.equal(result.dataFileCount, 1);
        assert.equal(path.basename(result.scriptPath), 'run-smoke.sh');

        // The bot with a data file points at the copy; the bot with inline data is a byte for byte copy.
        assert.equal(loginCopy.dataSource.source, '../../data/users.json');
        assert.equal(await fs.readFile(path.join(options.exportFolder, 'data', 'users.json'), 'utf8'), '[{"User":"a"},{"User":"b"}]');
        assert.equal(searchCopy, '{ "stages": [],   "dataSource": { "source": "[{\\"Q\\":1}]" } }');

        // The bot outside the exported folder stays out; the manifest and the environments are copied.
        await assert.rejects(fs.stat(path.join(options.exportFolder, 'bots', 'other.json')));
        assert.ok((await fs.stat(path.join(options.exportFolder, 'manifest.json'))).isFile());
        assert.ok((await fs.stat(path.join(options.exportFolder, 'environments', 'Staging.json'))).isFile());
    });

    it('replaces an export but keeps its reports', async () => {
        await BotScriptExportService.writeExport({ ...options, mode: 'self-contained' });
        await fs.mkdir(path.join(options.exportFolder, 'reports', '20261215-100000'), { recursive: true });

        await BotScriptExportService.writeExport(options);

        const entries = (await fs.readdir(options.exportFolder)).sort();

        assert.deepEqual(entries, ['export.json', 'reports', 'run-smoke.cmd', 'runner']);
        assert.ok(await BotScriptExportService.testExport(path.join(options.exportFolder, 'reports', '20261215-100000')));
    });
});

describe('BotScriptExportService.writePlanExport', () => {
    let rootFolder = '';
    let options: WritePlanExportOptions;

    // Builds a checked plan item of a bot below a bots root.
    const newItem = (folder: string, id: string, position: number, data: Record<string, string>[] = []): PlanExportItem => ({
        key: `key-${position}`,
        id,
        folder,
        name: path.posix.basename(id, '.json'),
        suite: path.posix.dirname(id),
        tags: ['smoke'],
        position,
        data
    });

    beforeEach(async () => {
        // Lay out two bots roots: one with a bot that names a data file, one with a bot of the same id.
        rootFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-plan-export-'));

        const botsFolder = path.join(rootFolder, 'project', 'bots');
        const examplesFolder = path.join(rootFolder, 'project', 'bots.examples');

        await fs.mkdir(path.join(botsFolder, 'smoke'), { recursive: true });
        await fs.mkdir(path.join(examplesFolder, 'smoke'), { recursive: true });
        await fs.writeFile(path.join(rootFolder, 'project', 'users.json'), '[{"User":"a"}]');
        await fs.writeFile(path.join(botsFolder, 'smoke', 'login.json'), '{ "stages": [], "dataSource": { "source": "../../users.json" } }');
        await fs.writeFile(path.join(examplesFolder, 'smoke', 'login.json'), '{ "stages": [] }');
        await fs.writeFile(path.join(rootFolder, 'g4-bot-runner.js'), '// runner');

        // A plan: the same bot twice (with rows), and the example bot with the same id from the other root.
        options = {
            botsFolder,
            brandingTokens: {},
            environment: 'Staging',
            environmentsFolder: '',
            exportFolder: path.join(rootFolder, 'bot-scripts', 'project', 'plans', 'nightly'),
            exportName: 'nightly',
            items: [
                newItem(botsFolder, 'smoke/login.json', 1, [{ User: 'x' }, { User: 'y' }]),
                newItem(examplesFolder, 'smoke/login.json', 3),
                newItem(botsFolder, 'smoke/login.json', 4, [{ User: 'z' }, { User: 'w' }])
            ],
            iterations: [{ include: true }, { include: false }],
            manifestPath: '',
            mode: 'linked',
            parallel: true,
            runnerPath: path.join(rootFolder, 'g4-bot-runner.js'),
            scriptType: 'cmd'
        };
    });

    afterEach(async () => {
        await fs.rm(rootFolder, { recursive: true, force: true });
    });

    it('finds the missing bot files of a plan, each once', async () => {
        const missingItem = newItem(options.botsFolder, 'gone/bot.json', 5);
        const missing = await BotScriptExportService.findMissingBots([...options.items, missingItem, missingItem]);

        assert.deepEqual(missing, [path.join(options.botsFolder, 'gone', 'bot.json')]);
        assert.deepEqual(await BotScriptExportService.findMissingBots(options.items), []);
    });

    it('writes a linked plan export: the items in plan order with their rows, the iterations, and the parallel default', async () => {
        const result = await BotScriptExportService.writePlanExport(options);
        const exportFile = JSON.parse(await fs.readFile(path.join(options.exportFolder, 'export.json'), 'utf8'));
        const scriptText = await fs.readFile(result.scriptPath, 'utf8');

        // The plan section keeps the duplicates, positions, and rows, and names each bot by its absolute path.
        assert.equal(exportFile.version, 2);
        assert.equal(exportFile.botsFolder, options.botsFolder);
        assert.deepEqual(exportFile.plan.iterations, [{ include: true }, { include: false }]);
        assert.equal(exportFile.plan.parallel, true);
        assert.deepEqual(exportFile.plan.items.map((item: any) => [item.key, item.position, item.path]), [
            ['key-1', 1, path.join(options.botsFolder, 'smoke', 'login.json')],
            ['key-3', 3, path.join(rootFolder, 'project', 'bots.examples', 'smoke', 'login.json')],
            ['key-4', 4, path.join(options.botsFolder, 'smoke', 'login.json')]
        ]);
        assert.deepEqual(exportFile.plan.items[2].data, [{ User: 'z' }, { User: 'w' }]);

        // The script finds the sandbox Node four folders up, from plans/<name>.
        assert.equal(path.basename(result.scriptPath), 'run-nightly.cmd');
        assert.ok(scriptText.includes(String.raw`%~dp0..\..\..\..\runtime`));
    });

    it('copies each bot once into a folder per bots root, and points the items at the copies', async () => {
        const result = await BotScriptExportService.writePlanExport({ ...options, mode: 'self-contained' });
        const exportFile = JSON.parse(await fs.readFile(path.join(options.exportFolder, 'export.json'), 'utf8'));
        const loginCopy = JSON.parse(await fs.readFile(path.join(options.exportFolder, 'bots', 'bots', 'smoke', 'login.json'), 'utf8'));

        // Two roots: one copy folder each, named after the root; the duplicate item shares its bot's copy.
        assert.equal(result.botCount, 2);
        assert.equal(result.dataFileCount, 1);
        assert.equal(exportFile.botsFolder, 'bots');
        assert.deepEqual(exportFile.plan.items.map((item: any) => item.path), [
            'bots/bots/smoke/login.json',
            'bots/bots.examples/smoke/login.json',
            'bots/bots/smoke/login.json'
        ]);

        // The bot's data file is copied once, and the copy points at it.
        assert.equal(loginCopy.dataSource.source, '../../../data/users.json');
        assert.ok((await fs.stat(path.join(options.exportFolder, 'data', 'users.json'))).isFile());
    });

    it('copies a plan from one bots root to bots/<id>, like a folder export', async () => {
        const items = options.items.filter((item) => item.folder === options.botsFolder);

        await BotScriptExportService.writePlanExport({ ...options, items, mode: 'self-contained' });

        const exportFile = JSON.parse(await fs.readFile(path.join(options.exportFolder, 'export.json'), 'utf8'));

        assert.deepEqual(exportFile.plan.items.map((item: any) => item.path), ['bots/smoke/login.json', 'bots/smoke/login.json']);
        assert.ok((await fs.stat(path.join(options.exportFolder, 'bots', 'smoke', 'login.json'))).isFile());
    });
});
