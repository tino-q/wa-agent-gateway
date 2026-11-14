/**
 * Contract of a transcription model. The core only knows two slots, A and B;
 * the host decides which model fills each one.
 */

export interface Transcript {
  /** Exact model id, as stored in `transcription_{a,b}`. */
  model: string;
  text: string;
  language: string | null;
}

/** What `transcribeJob` tells a model about the rest of the job. */
export interface RunContext {
  /** Settles when the other model of the same audio no longer uses the local
   *  model. B waits for it before recovering gaps: if the local server handles
   *  one audio at a time and does not cancel a client that leaves, B's segments
   *  would queue behind A for that same audio and time out. */
  localModelFree?: Promise<unknown>;
  /** Log line, already tagged with the audio id. Never audio or text. */
  log?: (message: string) => void;
}

export interface Transcriber {
  /** For the logs. */
  label: string;
  /** Why this model cannot run (e.g. its key is missing). While set, nobody
   *  claims audio for it or counts attempts: a configuration problem is not a
   *  problem with the audio. */
  unavailable?: string;
  run: (audio: Buffer, filename: string, context?: RunContext) => Promise<Transcript>;
}

/** Both slots are optional: without transcribers, audio stays untranscribed,
 *  with no error and no notice. */
export interface Transcribers {
  a?: Transcriber;
  b?: Transcriber;
}

/** A failure that retrying will not fix (e.g. the audio exceeds the service's
 *  limit): the worker marks it final instead of spending all 5 attempts. */
export class PermanentTranscriptionError extends Error {}

/** The model cannot run for a while (e.g. out of credit or at its spending
 *  limit): not the audio's fault, so no attempt is counted. The model decides
 *  `shouldNotify`, so it does not notify on every round. */
export class TranscriberPausedError extends Error {
  shouldNotify: boolean;
  constructor(shouldNotify: boolean, message = 'transcriber paused') {
    super(message);
    this.shouldNotify = shouldNotify;
  }
}
