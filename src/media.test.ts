import { describe, it, expect } from 'vitest';
import {
  extensionForMime,
  sanitizeFilename,
  chatFolder,
  mediaFileName,
  mediaRelPath,
  mediaFailure,
  retryDelayMs,
  errorText,
  MEDIA_MAX_ATTEMPTS
} from './media.ts';

describe('extensionForMime', () => {
  it.each([
    ['application/pdf', 'pdf'],
    ['image/jpeg', 'jpg'],
    ['audio/ogg; codecs=opus', 'ogg'],
    ['video/mp4', 'mp4']
  ])('%s → .%s', (mime, ext) => {
    expect(extensionForMime(mime)).toBe(ext);
  });

  it('an unknown mime falls back to its subtype', () => {
    expect(extensionForMime('application/x-rar-compressed')).toBe('xrarcomp');
  });

  it('without a usable mime, .bin', () => {
    expect(extensionForMime(null)).toBe('bin');
    expect(extensionForMime('')).toBe('bin');
    expect(extensionForMime('not-a-mime')).toBe('bin');
  });
});

describe('sanitizeFilename', () => {
  it('lets a normal name through, with spaces and non-ASCII letters', () => {
    expect(sanitizeFilename('caf\u00e9 menu (final).pdf')).toBe('caf\u00e9 menu (final).pdf');
  });

  it('a path traversal is reduced to the basename', () => {
    expect(sanitizeFilename('../../.ssh/authorized_keys')).toBe('authorized_keys');
    expect(sanitizeFilename('/etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('..\\..\\windows\\system32\\evil.dll')).toBe('evil.dll');
  });

  it('removes NUL and control characters', () => {
    expect(sanitizeFilename('in\u0000voice\u001f.pdf')).toBe('invoice.pdf');
  });

  it('a name that ends up unusable is null, not a file called ".."', () => {
    expect(sanitizeFilename('..')).toBeNull();
    expect(sanitizeFilename('.')).toBeNull();
    expect(sanitizeFilename('   ')).toBeNull();
    expect(sanitizeFilename('')).toBeNull();
    expect(sanitizeFilename(null)).toBeNull();
    expect(sanitizeFilename(undefined)).toBeNull();
    expect(sanitizeFilename('/')).toBeNull();
  });

  it('truncates very long names keeping the extension', () => {
    const long = `${'a'.repeat(300)}.pdf`;
    const result = sanitizeFilename(long);
    expect(result).toHaveLength(120);
    expect(result?.endsWith('.pdf')).toBe(true);
  });

  it('truncates without an extension when there is no plausible one', () => {
    expect(sanitizeFilename('b'.repeat(300))).toHaveLength(120);
  });
});

describe('chatFolder', () => {
  it('uses the phone when there is one', () => {
    expect(chatFolder('15550100001@s.whatsapp.net')).toBe('15550100001');
  });

  it('sanitizes the JID of a group or a LID', () => {
    expect(chatFolder('15550100009-1@g.us')).toBe('15550100009-1_g.us');
    expect(chatFolder('15550100077@lid')).toBe('15550100077_lid');
  });
});

describe('mediaFileName / mediaRelPath', () => {
  it('prefixes the id so that two quote.pdf files do not overwrite each other', () => {
    expect(mediaFileName({ id: '3EB0ABC', filename: 'quote.pdf', mime: 'application/pdf' })).toBe(
      '3EB0ABC-quote.pdf'
    );
    expect(mediaFileName({ id: '3EB0XYZ', filename: 'quote.pdf', mime: 'application/pdf' })).toBe(
      '3EB0XYZ-quote.pdf'
    );
  });

  it('without a filename, a name derived from the mime', () => {
    expect(mediaFileName({ id: '3EB0', filename: null, mime: 'image/jpeg' })).toBe('3EB0-file.jpg');
  });

  it('without an id or a filename, uses the default names or the configured ones', () => {
    expect(mediaFileName({ id: '', filename: null, mime: 'image/jpeg' })).toBe('no-id-file.jpg');
    expect(mediaFileName({ id: '', filename: null, mime: 'image/jpeg' }, { noId: 'x', file: 'y' })).toBe(
      'x-y.jpg'
    );
  });

  it('sanitizes the id too', () => {
    expect(mediaFileName({ id: '../../evil', filename: 'x.pdf', mime: null })).toBe('______evil-x.pdf');
    expect(mediaFileName({ id: '///', filename: 'x.pdf', mime: null })).toBe('___-x.pdf');
  });

  it('builds the relative path <account>/<chat>/<file>', () => {
    expect(
      mediaRelPath({
        slug: 'acc1',
        chat_jid: '15550100001@s.whatsapp.net',
        id: '3EB0',
        filename: 'party.pdf',
        mime: 'application/pdf'
      })
    ).toBe('acc1/15550100001/3EB0-party.pdf');
  });

  it('a hostile filename cannot escape the chat folder', () => {
    const path = mediaRelPath({
      slug: 'acc1',
      chat_jid: '15550100001@s.whatsapp.net',
      id: '3EB0',
      filename: '../../../../home/someone/.ssh/authorized_keys',
      mime: null
    });
    expect(path).toBe('acc1/15550100001/3EB0-authorized_keys');
    expect(path).not.toContain('..');
  });
});

describe('mediaFailure', () => {
  it('a 404 from the CDN is permanent: the object was purged', () => {
    expect(mediaFailure({ status: 404 }, 1)).toEqual({
      status: 'failed_permanent',
      reason: '[object Object]'
    });
    expect(mediaFailure(new Error('Request failed with status code 404'), 1).status).toBe('failed_permanent');
    expect(mediaFailure({ output: { statusCode: 410 } }, 1).status).toBe('failed_permanent');
  });

  it('media that cannot be decrypted is not coming back either', () => {
    expect(mediaFailure(new Error('Failed to decrypt media'), 1).status).toBe('failed_permanent');
  });

  it('a network error is retryable', () => {
    const failure = mediaFailure(new Error('socket hang up'), 1);
    expect(failure).toEqual({ status: 'failed_retryable', reason: 'socket hang up' });
  });

  it('once the attempts run out it is no longer retryable', () => {
    const failure = mediaFailure(new Error('socket hang up'), MEDIA_MAX_ATTEMPTS);
    expect(failure.status).toBe('failed_permanent');
    expect(failure.reason).toBe(`media_attempts_exhausted: ${MEDIA_MAX_ATTEMPTS}: socket hang up`);
  });

  it('a 500 is not permanent', () => {
    expect(mediaFailure({ statusCode: 500 }, 1).status).toBe('failed_retryable');
  });
});

describe('errorText', () => {
  it('uses the message of an Error and String() of anything else', () => {
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText('boom')).toBe('boom');
    expect(errorText(null)).toBe('null');
  });
});

describe('retryDelayMs', () => {
  it('grows exponentially and flattens at the cap', () => {
    expect(retryDelayMs(1)).toBe(5 * 60 * 1000);
    expect(retryDelayMs(2)).toBe(10 * 60 * 1000);
    expect(retryDelayMs(3)).toBe(20 * 60 * 1000);
    expect(retryDelayMs(20)).toBe(6 * 60 * 60 * 1000);
  });

  it('the first attempt does not wait less than the base', () => {
    expect(retryDelayMs(0)).toBe(5 * 60 * 1000);
  });
});
