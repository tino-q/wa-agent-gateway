#!/usr/bin/env node
/** The `wa-agent-gateway` binary: the only place that touches the process. */
import { main } from './main.ts';

function shutdownSignal(): Promise<string> {
  return new Promise(resolve => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
  });
}

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
  shutdownSignal
});
