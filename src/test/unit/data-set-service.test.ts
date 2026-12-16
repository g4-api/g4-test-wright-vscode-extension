/*
 * Tests how a data source file named relative to its bot is sent, which the exported bot runner relies on after an
 * export moved the bots and their data files.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DataSetService } from '../../services/data-set-service';

describe('DataSetService.resolveSourcePath', () => {
    let rootFolder = '';
    let botPath = '';

    beforeEach(async () => {
        rootFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-data-'));
        botPath = path.join(rootFolder, 'bots', 'login.json');

        await fs.mkdir(path.join(rootFolder, 'bots'));
        await fs.mkdir(path.join(rootFolder, 'data'));
        await fs.writeFile(path.join(rootFolder, 'data', 'users.json'), '[{"User":"a"}]');
    });

    afterEach(async () => {
        await fs.rm(rootFolder, { recursive: true, force: true });
    });

    it('sends a file named relative to the bot as its absolute path', async () => {
        const request = { dataSource: { type: 'Json', source: '../data/users.json' } };

        await DataSetService.resolveSourcePath(request, botPath);

        assert.equal(request.dataSource.source, path.join(rootFolder, 'data', 'users.json'));
        assert.equal(request.dataSource.type, 'Json');
    });

    it('sends inline JSON, Base64, absolute paths, and names with no file next to the bot unchanged', async () => {
        const absolutePath = path.join(rootFolder, 'elsewhere.json');
        const sources = ['[{"User":"a"}]', 'W3siVXNlciI6ImEifV0=', absolutePath, 'missing.json', ''];

        for (const source of sources) {
            const request = { dataSource: { source } };

            await DataSetService.resolveSourcePath(request, botPath);

            assert.equal(request.dataSource.source, source);
        }
    });

    it('leaves a request without a data source alone', async () => {
        const request: any = { stages: [] };

        await DataSetService.resolveSourcePath(request, botPath);

        assert.deepEqual(request, { stages: [] });
    });
});
