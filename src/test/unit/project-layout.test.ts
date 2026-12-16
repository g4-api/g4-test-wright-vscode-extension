/*
 * Tests the project layout helpers the extension and the exported bot runner share.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { ProjectLayout } from '../../extensions/project-layout';

describe('ProjectLayout', () => {
    let rootFolder = '';

    beforeEach(async () => {
        rootFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-layout-'));
    });

    afterEach(async () => {
        await fs.rm(rootFolder, { recursive: true, force: true });
    });

    it('composes the engine address from the manifest, and falls back to the sandbox default', () => {
        const manifest = { g4Server: { schema: 'https', host: 'hub.local', port: 9955 } };

        assert.equal(ProjectLayout.getEngineEndpoint(manifest), 'https://hub.local:9955');
        assert.equal(ProjectLayout.getEngineEndpoint({ g4Server: { host: 'hub.local' } }), 'http://hub.local');
        assert.equal(ProjectLayout.getEngineEndpoint(null), 'http://localhost:9944');
        assert.equal(ProjectLayout.getEngineEndpoint({ g4Server: { port: 1 } }), 'http://localhost:9944');
    });

    it('finds the project in the folder itself or in its src folder', async () => {
        const nestedFolder = path.join(rootFolder, 'src');

        await fs.mkdir(nestedFolder);
        await fs.writeFile(path.join(nestedFolder, 'manifest.json'), '{}');

        assert.equal(ProjectLayout.getProjectFolder(rootFolder), nestedFolder);
        assert.equal(ProjectLayout.getProjectFolder(nestedFolder), nestedFolder);
        assert.equal(ProjectLayout.getProjectFolder(''), '');
    });

    it('resolves the reports folder against the project', () => {
        const manifest = { settings: { clientReportSettings: { reportsFolder: 'out' } } };

        assert.equal(ProjectLayout.getReportsFolder(rootFolder, manifest), path.join(rootFolder, 'out', 'reports'));
        assert.equal(ProjectLayout.getReportsFolder(rootFolder, null), path.join(rootFolder, 'reports'));
        assert.equal(ProjectLayout.getReportsFolder('', manifest), '');
    });

    it('names runs by their local start time and replaces forbidden file name characters', () => {
        assert.equal(ProjectLayout.newRunName(new Date(2026, 11, 5, 8, 7, 6)), '20261205-080706');
        assert.equal(ProjectLayout.newSafeFileName('a/b:c*?'), 'a_b_c_');
        assert.equal(ProjectLayout.newSafeFileName('  '), 'unnamed');
    });

    it('reads a manifest with a byte order mark, and reads a missing or invalid one as null', async () => {
        await fs.writeFile(path.join(rootFolder, 'manifest.json'), '\uFEFF{ "sandbox": "C:/sandbox" }');

        assert.deepEqual(ProjectLayout.readManifest(rootFolder), { sandbox: 'C:/sandbox' });
        assert.equal(ProjectLayout.readManifest(path.join(rootFolder, 'missing')), null);
        assert.equal(ProjectLayout.readManifest(''), null);
    });
});
