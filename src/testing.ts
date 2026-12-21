// For a host's own tests: the steps the bot runs on its own, one call at a time,
// and transcribers that never reach a real service. Not for production code:
// nothing here is covered by the compatibility of the main entry.

// One step of the send queue, without a socket.
export { dispatchNext, markInterruptedSendsUncertain, outgoingContent, type OutboxDeps } from './outbox.ts';

// One incoming message, as the bot would store it.
export { ingestMessage, type IncomingMessage, type IngestDeps, type IngestOutcome } from './ingest.ts';
export { mediaRelPath } from './media.ts';

// One step of the transcription queue.
export { claimNextTranscription, transcribeJob } from './transcription.ts';
export { failing, fakeTranscribers, type FakeBehavior } from './fake-transcribers.ts';
