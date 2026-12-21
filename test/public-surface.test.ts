/**
 * The two entry points a host imports. A name that disappears from either
 * breaks the hosts that pin this version, and the compiler does not notice:
 * nothing inside the package imports its own entry points.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as main from '../src/index.ts';
import * as testing from '../src/testing.ts';

const MAIN = [
  'CoreError',
  'DEFAULT_MEDIA_NAMES',
  'DEFAULT_SEARCH_CONFIG',
  'EnvError',
  'MIGRATIONS_LOCK_TABLE',
  'MIGRATIONS_TABLE',
  'MIN_SEND_GAP_MS',
  'MigrationError',
  'PermanentTranscriptionError',
  'SETTINGS_TABLE',
  'TRANSCRIPTION_MAX_ATTEMPTS',
  'TranscriberPausedError',
  'WhisperHttpError',
  'audioBackfill',
  'audioTarget',
  'chatMessages',
  'consoleLog',
  'consoleNotifier',
  'coreDb',
  'createBot',
  'enqueueSend',
  'enqueueText',
  'findChats',
  'findMessage',
  'insertMessage',
  'isFileType',
  'isGroupJid',
  'jidPhone',
  'lastMessageAt',
  'linkInteractive',
  'listChats',
  'listFiles',
  'logEvent',
  'mapMessage',
  'markEdited',
  'markRevoked',
  'messagesSince',
  'migrate',
  'outgoingStatus',
  'parseDatabaseUrl',
  'parseFlags',
  'parseSince',
  'requeueMedia',
  'resolveChat',
  'runCli',
  'searchMessages',
  'seedDemo',
  'statusReport',
  'table',
  'transcribeOnDemand',
  'unavailableReason',
  'upsertChat',
  'usage',
  'waitForOutcome',
  'whisperHttpTranscriber'
];

const TESTING = [
  'claimNextTranscription',
  'dispatchNext',
  'failing',
  'fakeTranscribers',
  'ingestMessage',
  'markInterruptedSendsUncertain',
  'mediaRelPath',
  'outgoingContent',
  'transcribeJob'
];

describe('public surface', () => {
  it('the main entry exports exactly these values', () => {
    expect(Object.keys(main).sort()).toEqual(MAIN);
  });

  it('the testing entry exports exactly these values', () => {
    expect(Object.keys(testing).sort()).toEqual(TESTING);
  });

  it('package.json maps each entry to a file the build writes', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, { types: string; import: string }>;
    };
    const build = JSON.parse(readFileSync(new URL('../tsconfig.build.json', import.meta.url), 'utf8')) as {
      exclude: string[];
    };
    expect(pkg.exports).toEqual({
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './testing': { types: './dist/testing.d.ts', import: './dist/testing.js' }
    });
    // The testing entry re-exports the fake transcribers: the build must not leave them out.
    expect(build.exclude).not.toContain('src/fake-transcribers.ts');
    expect(build.exclude).not.toContain('src/testing.ts');
  });
});
