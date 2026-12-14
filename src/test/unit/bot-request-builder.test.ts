/*
 * Tests the automation id Test Wright gives each request, which is what lets Stop end one run on the engine.
 */
import * as assert from 'node:assert/strict';
import { BotRequestBuilder } from '../../services/bot-request-builder';

describe('BotRequestBuilder.setRunReference', () => {
    it('gives every request its own id, and returns the id it wrote', () => {
        const first = {};
        const second = {};

        const firstId = BotRequestBuilder.setRunReference(first);
        const secondId = BotRequestBuilder.setRunReference(second);

        assert.deepEqual(first, { reference: { id: firstId } });
        assert.match(firstId, /^test-wright-[0-9a-f-]{36}$/);
        assert.notEqual(firstId, secondId);
    });

    it('replaces the id of the bot file and keeps the rest of its reference', () => {
        const request = { reference: { description: 'Logs in', id: 'bot-id', name: 'Login' } };

        const automationId = BotRequestBuilder.setRunReference(request);

        assert.deepEqual(request.reference, { description: 'Logs in', id: automationId, name: 'Login' });
    });

    it('writes a reference when the bot has none, or has one that is not an object', () => {
        for (const reference of [undefined, null, 'text', ['list']]) {
            const request: any = { reference };

            const automationId = BotRequestBuilder.setRunReference(request);

            assert.deepEqual(request.reference, { id: automationId });
        }
    });
});
