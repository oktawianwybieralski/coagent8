/**
 * MCP tool argument types.
 *
 * @packageDocumentation
 */

import type { ExecutionRequest } from '../execution/controller.js';

/** Fields narrowed by the canonical MCP schemas before entering tool handlers. */
export interface ToolArguments extends ExecutionRequest {
  action?: string;
  workspace_path?: string;
  proposal?: string;
  task_type?: string;
  specific_questions?: string;
  task?: string;
  scope?: string;
  target?: string;
  instructions?: string;
  error_message?: string;
  specification?: string;
  context?: string;
  file_paths?: string[];
  context_files?: string[];
  include_doctor?: boolean;
  title?: string;
  open_browser?: boolean;
  delete_history?: boolean;
  cursor?: string;
  limit?: number;
  mode?: 'async' | 'sync';
  request_id?: string;
  message?: string;
  checks?: string[];
  reviewer_checks?: 'none' | 'run';
}

/** Public progress only; private provider output never belongs in this callback. */
export type ToolProgress = ((info: { message?: string; percent?: number }) => void) | null;
