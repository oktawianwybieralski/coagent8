/**
 * Whether this process keeps state in the database or in files.
 *
 * @remarks
 * Users keep state in files until their data is migrated (#383). The database is chosen only with
 * `COAGENT8_TEST_STATE=sqlite` inside the hermetic test environment, so that this variable alone
 * cannot split the state of a user.
 *
 * @packageDocumentation
 */

/** Whether state is kept in the SQLite database. */
export function usesDatabase(): boolean {
  return process.env.COAGENT8_TEST_STATE === 'sqlite' && Boolean(process.env.COAGENT8_TEST_ENVIRONMENT);
}
