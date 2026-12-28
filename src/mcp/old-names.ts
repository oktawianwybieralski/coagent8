/**
 * Names that arguments of `consult` and `review` had before the three execution tools took the same
 * parameters (#505). They are accepted for one release, 0.9.0, and not advertised (owner decision 2026-12-27).
 *
 * @packageDocumentation
 */
import { isDeepStrictEqual } from 'node:util';
import { ToolError } from '../contracts/error.js';

/** By tool, the present name of each old one. */
export const OLD_ARGUMENT_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  consult: Object.freeze({ proposal: 'task', file_paths: 'context_files' }),
  review: Object.freeze({ instructions: 'task', scope: 'target' }),
});

/**
 * Gives the raw arguments of a tool call their present names. Each keeps its place, because a `request_id`
 * stands for the arguments as they are written, order included.
 * @param tool - Name of the called tool.
 * @param raw - Arguments as the client sent them; never changed.
 * @param validate - Checks a value as the parameter with the present name, and calls it `field` in a refusal.
 * @returns The arguments to validate; `raw` itself when it holds no old name.
 * @throws `INPUT_LIMIT` for an old and a present name with different values, and for a list of paths as the
 * range of a review; and what `validate` throws.
 */
export function withPresentNames(
  tool: string,
  raw: unknown,
  validate: (parameter: string, value: unknown, field: string) => void,
): unknown {
  const names = Object.hasOwn(OLD_ARGUMENT_NAMES, tool) ? OLD_ARGUMENT_NAMES[tool] : undefined;
  if (!names || !raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const given = raw as Record<string, unknown>;
  if (!Object.keys(names).some(old => Object.hasOwn(given, old))) return raw;
  return Object.fromEntries(
    Object.entries(given).flatMap(([name, value]): [string, unknown][] => {
      if (!Object.hasOwn(names, name)) return [[name, value]];
      const present = names[name];
      // `scope` is a list of editable paths in delegate, so a caller can mean that here.
      if (present === 'target' && Array.isArray(value)) {
        throw new ToolError(
          'INPUT_LIMIT',
          'scope of review is no list of paths: pass target, one string (uncommitted, staged, a commit, a branch or a range a...b).',
        );
      }
      validate(present, value, `arguments.${name}`);
      if (!Object.hasOwn(given, present)) return [[present, value]];
      if (isDeepStrictEqual(value, given[present])) return [];
      throw new ToolError('INPUT_LIMIT', `${name} is the old name of ${present}, and they have different values: pass only ${present}.`);
    }),
  );
}
