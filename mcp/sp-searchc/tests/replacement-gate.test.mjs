import assert from 'node:assert/strict';
import test from 'node:test';
import {scheduleVerdict, searchResultCount} from '../compare-services.mjs';

const complete = {status: 'passed', listing: {scanned: 24, matched: 3, coveredWindow: true},
    written: 3, archiveSetSha256: 'same-archive-set'};

test('search samples count URLs in both MCP result formats', () => {
    const legacy = 'First result\nhttps://example.com/a\nSummary with https://example.com/snippet\n\nSecond result\nhttps://example.com/b';
    const numbered = '1. First result\n   https://example.com/a\n   Summary\n\n2. Second result\n   https://example.com/b';
    assert.equal(searchResultCount(legacy), 2);
    assert.equal(searchResultCount(numbered), 2);
    assert.equal(searchResultCount('No search results.'), 0);
});

test('filtered replacement requires complete coverage on both services', () => {
    const partial = {...complete, listing: {...complete.listing, coveredWindow: false}};
    assert.equal(scheduleVerdict(complete, complete, true), undefined);
    assert.equal(scheduleVerdict(complete, partial, true), 'ACCEPT_WINDOW_INCOMPLETE');
    assert.equal(scheduleVerdict(partial, complete, true), 'ACCEPT_WINDOW_INCOMPLETE');
});

test('an upstream failure or a run without archive writes does not pass replacement', () => {
    assert.equal(scheduleVerdict(complete, {status: 'failed'}, true), 'ACCEPT_SCHEDULE_FAILED');
    assert.equal(scheduleVerdict({...complete, written: 0}, complete, true), 'ACCEPT_BASELINE_ARCHIVE_MISSING');
    assert.equal(scheduleVerdict(complete, {...complete, written: 0}, true), 'ACCEPT_CANDIDATE_ARCHIVE_MISSING');
});

test('filtered replacement compares archive identities, while a regular listing checks successful writes', () => {
    const different = {...complete, archiveSetSha256: 'another-archive-set'};
    assert.equal(scheduleVerdict(complete, different, true), 'ACCEPT_SCHEDULE_ARCHIVES_DIFFER');
    assert.equal(scheduleVerdict(complete, different, false), undefined);
});
