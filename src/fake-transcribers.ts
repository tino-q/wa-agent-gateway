/** Fake transcribers for tests: they never call a real service. */
import { TranscriberPausedError, type Transcribers, type Transcript } from './transcriber.ts';

export type FakeBehavior = (audio: Buffer) => Promise<Transcript>;

export function fakeTranscribers(
  behavior: {
    a?: FakeBehavior;
    b?: FakeBehavior;
    bUnavailable?: string;
    /** The model id each slot stores. */
    models?: { a: string; b: string };
    /** Text and language each slot returns when it succeeds. */
    texts?: { a: Omit<Transcript, 'model'>; b: Omit<Transcript, 'model'> };
  } = {}
): {
  transcribers: Transcribers;
  calls: { a: number; b: number };
} {
  const calls = { a: 0, b: 0 };
  const models = behavior.models ?? { a: 'model-a-fake', b: 'model-b-fake' };
  const texts = behavior.texts ?? {
    a: { text: 'text from A', language: null },
    b: { text: 'text from B', language: 'en-us' }
  };
  const textA: Transcript = { model: models.a, ...texts.a };
  const textB: Transcript = { model: models.b, ...texts.b };
  // Like a real provider: after a pause, B stays unavailable.
  let creditPaused = false;
  return {
    calls,
    transcribers: {
      a: {
        label: 'a',
        run: audio => {
          calls.a += 1;
          return (behavior.a ?? (() => Promise.resolve(textA)))(audio);
        }
      },
      b: {
        label: 'b',
        get unavailable() {
          return creditPaused ? 'b paused' : behavior.bUnavailable;
        },
        run: audio => {
          calls.b += 1;
          return (behavior.b ?? (() => Promise.resolve(textB)))(audio).catch((err: unknown) => {
            creditPaused ||= err instanceof TranscriberPausedError;
            throw err;
          });
        }
      }
    }
  };
}

export const failing =
  (message: string): FakeBehavior =>
  () =>
    Promise.reject(new Error(message));
