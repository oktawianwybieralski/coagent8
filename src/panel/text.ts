/**
 * Short forms of what the panel shows.
 *
 * @packageDocumentation
 */

/** The part of a task, root or session handle that tells it from the others on a screen. */
export const shortId = (id: string) => id.replace(/^(task|root|syn_sess)_/, '').slice(0, 8);
