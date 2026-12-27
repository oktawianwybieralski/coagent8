/**
 * MCP server lifecycle on standard streams: start and shutdown.
 *
 * @packageDocumentation
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';
import { BRAND } from '../brand.js';
import { shutdownProcessRunner } from '../execution/process.js';
import { redactDiagnostic } from '../security/redaction.js';
import type { MoveBounds } from '../sessions/migration/locks.js';
import { closeState, stopOpening } from '../sessions/state.js';
import { waitForActiveExecutionTasks } from '../execution/controller.js';
import { stopActiveDelegations } from '../execution/delegation.js';
import { settlePriceReads } from '../models/prices.js';
import { unsupportedNodeReason } from '../contracts/node-requirement.js';

export interface StdioServerOptions {
  /** Longest waits of the migration of the data (default: those of the migration). */
  moveBounds?: Partial<MoveBounds>;
}

/**
 * Serves MCP on stdin/stdout until stdin ends or SIGINT/SIGTERM arrives, then waits for
 * a migration of the data and running executions, closes the server and exits. On an unsupported Node.js
 * it serves nothing: it writes the reason and sets a failing exit code.
 */
export async function serveStdio(options: StdioServerOptions = {}): Promise<void> {
  const refusal = unsupportedNodeReason();
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    process.exitCode = 1;
    return;
  }
  const server = createServer({ moveBounds: options.moveBounds });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`${BRAND.NAME} MCP Server (${BRAND.TAGLINE}) running on stdio\n`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // First: a call that waits for the migration ends with it.
    await stopOpening();
    const delegationsStopped = stopActiveDelegations();
    await shutdownProcessRunner();
    await waitForActiveExecutionTasks();
    await delegationsStopped;
    // A background price read stores its result before the process ends.
    await settlePriceReads();
    try {
      await server.close();
    } catch (error) {
      process.stderr.write(
        `Warning: MCP server did not close cleanly: ${redactDiagnostic(error instanceof Error ? error.message : String(error))}\n`,
      );
    }
    closeState();
    process.stdin.destroy();
    process.exit(0);
  };
  process.stdin.once('end', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}
