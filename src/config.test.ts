import { afterEach, describe, expect, it, vi } from 'vitest';
import { consoleLog, consoleNotifier } from './config.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('console defaults', () => {
  it('the notifier and the log prefix each line with the account', () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleNotifier('acc1')({ code: 'logged_out', message: 'link it again', details: {} });
    consoleLog('acc2')('connected', 'media');
    expect(logs.mock.calls).toEqual([['[acc1] link it again'], ['[acc2] connected']]);
  });
});
