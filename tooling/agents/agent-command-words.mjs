// Lightweight shell command splitter for the command guard (#368).
// Extracts command words, nested substitutions, heredocs fed to shells, and
// wrapper invocations (`bash -c`, `pwsh -Command`, `cmd /c`, `env`, `timeout`).
// This is a mistake stopper, not a full shell parser; unreadable syntax is left
// as words rather than blocked.

function readHeredocs(text, at, closer, heredocs) {
  let end = at;
  for (const heredoc of heredocs.splice(0)) {
    const lines = [];
    while (end < text.length) {
      const next = text.indexOf('\n', end + 1);
      const stop = next < 0 ? text.length : next;
      const line = text.slice(end + 1, stop);
      const word = line.length - line.trimStart().length;
      if (closer === ')' && line.startsWith(`${heredoc.delimiter})`, word)) {
        end += word + heredoc.delimiter.length;
        break;
      }
      end = stop;
      if (line.trim() === heredoc.delimiter) break;
      lines.push(line);
    }
    heredoc.text = lines.join('\n');
  }
  return end;
}

function ansiString(text, at) {
  let value = '';
  let i = at + 2;
  for (; i < text.length && text[i] !== "'"; i++) {
    if (text[i] !== '\\') value += text[i];
    else {
      const escaped = text[++i] ?? '';
      value += { n: '\n', t: '\t', r: '\r' }[escaped] ?? escaped;
    }
  }
  return { value, end: i };
}

function feedShells(commands) {
  commands.forEach((command, at) => {
    if (!command.input?.length) return;
    for (let i = at; i < commands.length; i++) {
      if (readsInput(invocation(commands[i].words).words)) {
        commands[i].fed = [...(commands[i].fed ?? []), ...command.input.map(input => input.text)];
        return;
      }
      if (!commands[i].piped) return;
    }
  });
  return commands;
}

function scan(text, at, closer, shell, math = false) {
  const bash = shell === 'bash';
  const commands = [];
  const heredocs = [];
  let words = [];
  let inner = [];
  let word = null;
  let open = false;
  let dropNext = false;
  let input = [];
  let feedNext = false;
  let blocks = 0;
  let braces = 0;
  let i = at;

  const add = value => (word = (word ?? '') + value);
  const endWord = () => {
    if (word === null) return;
    if (feedNext) input.push({ text: word });
    feedNext = false;
    if (!dropNext) words.push(word);
    dropNext = false;
    word = null;
    braces = 0;
  };
  const endCommand = (piped = false) => {
    endWord();
    if (words.length || inner.length) commands.push({ words, inner, open, input, piped });
    input = [];
    feedNext = false;
    words = [];
    inner = [];
    open = false;
    dropNext = false;
  };
  const nested = (from, end, arithmetic = false) => {
    const found = scan(text, from, end, shell, arithmetic);
    if (!found.closed) {
      open = true;
      for (const command of found.commands) command.open = true;
    }
    inner.push(...found.commands);
    return found.end;
  };
  const substitution = () => {
    const dollar = text.startsWith('$(', i);
    if (!dollar && !(bash && text[i] === '`')) return false;
    const arithmetic = dollar && text[i + 2] === '(';
    const end = nested(i + (dollar ? 2 : 1), dollar ? ')' : '`', arithmetic);
    add(text.slice(i, end + 1));
    i = end;
    return true;
  };

  for (; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1] ?? '';
    if (char === closer) {
      endCommand();
      return { commands: feedShells(commands), end: i, closed: true };
    }
    if (char === '\\' && bash && /["'`\\ $();&|<>#\r\n]/.test(next)) {
      if (next !== '\n' && next !== '\r') add(next);
      else if (next === '\r' && text[i + 2] === '\n') i++;
      i++;
    } else if (bash && char === '$' && next === "'") {
      const found = ansiString(text, i);
      if (found.end >= text.length) open = true;
      add(found.value);
      i = found.end;
    } else if (char === '`' && (!bash || next === '\n' || next === '\r')) {
      if (next !== '\n' && next !== '\r') add(next);
      i++;
    } else if (substitution()) {
      continue;
    } else if (
      char === '@' &&
      word === null &&
      /^['"]\r?\n/.test(text.slice(i + 1, i + 4)) &&
      (!bash || text.includes(`\n${next}@`, i + 2))
    ) {
      const found = text.indexOf(`\n${next}@`, i + 2);
      if (found < 0) open = true;
      const end = found < 0 ? text.length : found;
      const body = text.slice(i + 2, end).trim();
      input.push({ text: body });
      add(body);
      i = end + 2;
    } else if (char === "'") {
      const found = text.indexOf("'", i + 1);
      if (found < 0) open = true;
      const end = found < 0 ? text.length : found;
      add(text.slice(i + 1, end));
      i = end;
    } else if (char === '"') {
      add('');
      for (i++; i < text.length && text[i] !== '"'; i++) {
        const after = text[i + 1] ?? '';
        if ((bash && text[i] === '\\' && /["\\`$]/.test(after)) || (!bash && text[i] === '`')) {
          add(after);
          i++;
        } else if (!substitution()) add(text[i]);
      }
      if (i >= text.length) open = true;
    } else if (char === '#' && word === null) {
      const found = text.indexOf('\n', i);
      i = (found < 0 ? text.length : found) - 1;
    } else if (!math && (char === '<' || char === '>' || (char === '&' && next === '>'))) {
      if (/^\d+$|^\*$/.test(word ?? '')) word = null;
      endWord();
      const heredoc = /^<<(?!<)-?[ \t]*\\?(['"]?)([A-Za-z_][\w-]*)\1/.exec(text.slice(i));
      if (heredoc) {
        const body = { delimiter: heredoc[2], text: '' };
        heredocs.push(body);
        input.push(body);
        i += heredoc[0].length - 1;
        continue;
      }
      const operator = /^&?[<>]+(?:&(?:\d+|-)?|\|)?/.exec(text.slice(i))[0];
      dropNext = !/&(?:\d+|-)$/.test(operator);
      feedNext = operator === '<<<';
      i += operator.length - 1;
    } else if (bash && char === '(' && next === ')') {
      endCommand();
      i++;
    } else if (!bash && char === '{' && (word === null || /^(?:try|else|finally|do|catch)$/i.test(word))) {
      endCommand();
      blocks++;
    } else if (!bash && char === '}' && braces === 0 && blocks > 0) {
      endCommand();
      blocks--;
    } else if (!bash && (char === '{' || char === '}')) {
      braces += char === '{' ? 1 : -1;
      add(char);
    } else if (char === '(') {
      endWord();
      dropNext = false;
      i = nested(i + 1, ')', math || next === '(');
    } else if (/[;&|\n\r)]/.test(char)) {
      endCommand(char === '|' && next !== '|' && text[i - 1] !== '|');
      if (char === '\n') i = readHeredocs(text, i, closer, heredocs);
    } else if (/\s/.test(char)) endWord();
    else add(char);
  }
  endCommand();
  return { commands: feedShells(commands), end: text.length, closed: closer === undefined };
}

/** Splits `text` into sequential commands for `shell` (`bash` or `powershell`). */
export function readCommands(text, shell) {
  return scan(text, 0, undefined, shell).commands;
}

/** Normalized executable name without directory prefix or `.exe`/`.cmd`/`.bat`. */
export function programName(word) {
  return (word ?? '')
    .toLowerCase()
    .replace(/^.*[\\/]/, '')
    .replace(/\.(?:exe|cmd|bat)$/, '');
}

const COMMAND_PREFIXES = ['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', 'time', 'exec', 'command', 'nohup', 'env'];

const WRAPPERS = {
  timeout: ['-k', '--kill-after', '-s', '--signal'],
  nice: ['-n', '--adjustment'],
  sudo: [
    '-u',
    '-g',
    '-h',
    '-p',
    '-C',
    '-D',
    '-r',
    '-t',
    '-U',
    '-R',
    '-T',
    '--user',
    '--group',
    '--host',
    '--prompt',
    '--close-from',
    '--chdir',
    '--role',
    '--type',
    '--other-user',
    '--chroot',
    '--command-timeout',
  ],
  xargs: [
    '-I',
    '-n',
    '-P',
    '-L',
    '-d',
    '-E',
    '-s',
    '-a',
    '--max-args',
    '--max-procs',
    '--delimiter',
    '--max-chars',
    '--arg-file',
    '--process-slot-var',
  ],
  start: ['/D', '/d'],
};

/** Strips leading shell keywords, assignments and prefix wrappers from `words`. */
export function invocation(words) {
  const env = {};
  let stdin = false;
  let i = 0;
  while (i < words.length) {
    const assigned = /^([A-Za-z_]\w*)=(.*)$/.exec(words[i]);
    const name = programName(words[i]);
    if (assigned) {
      env[assigned[1]] = assigned[2];
      i++;
    } else if (words[i].startsWith('$') && words[i + 1] === '=') i += 2;
    else if (name === 'function') i += 2;
    else if (COMMAND_PREFIXES.includes(name)) {
      for (i++; words[i]?.startsWith('-'); i++);
    } else if (Object.hasOwn(WRAPPERS, name)) {
      stdin ||= name === 'xargs';
      const option = name === 'start' ? /^[-/]/ : /^-/;
      for (i++; option.test(words[i] ?? ''); i++) if (WRAPPERS[name].includes(words[i])) i++;
      if (name === 'timeout') i++;
      if (name === 'start' && /^$|\s/.test(words[i] ?? '-')) i++;
    } else break;
  }
  return { words: words.slice(i), env, stdin };
}

const POSIX_SHELLS = ['bash', 'sh', 'zsh'];
const POWERSHELLS = ['pwsh', 'powershell'];

const POWERSHELL_VALUED = new RegExp(
  '^-(?:ex|ep|executionpolicy|wd|workingdirectory|w|windowstyle|o|of|outputformat|' +
    'if|inp|inputformat|v|version|config|configurationname|psconsolefile|' +
    'settings|settingsfile|custompipename)$',
  'i',
);

function posixOptions(words) {
  let command = false;
  let input = false;
  let i = 1;
  for (; i < words.length; i++) {
    const word = words[i];
    if (word === '-' || word === '--') {
      input ||= word === '-';
      i++;
      break;
    }
    if (!/^[-+]/.test(word)) break;
    command ||= /^-[A-Za-z]*c[A-Za-z]*$/.test(word);
    input ||= /^-[A-Za-z]*s[A-Za-z]*$/.test(word);
    if (/^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/.test(word)) i++;
  }
  return { command, input, operand: i };
}

function readsInput(words) {
  const name = programName(words[0]);
  if (name === 'cmd') return !words.some(w => /^\/\/?[ck]$/i.test(w));
  if (POSIX_SHELLS.includes(name)) {
    const { command, input, operand } = posixOptions(words);
    return !command && (input || operand >= words.length);
  }
  if (!POWERSHELLS.includes(name)) return false;
  for (let i = 1; i < words.length; i++) {
    if (/^-(?:c|command|f|file)$/i.test(words[i])) return words[i + 1] === '-';
    if (POWERSHELL_VALUED.test(words[i])) i++;
    else if (!words[i].startsWith('-')) return false;
  }
  return true;
}

/** Extracts nested commands passed to `bash -c`, `pwsh -Command`, `cmd /c`, or piped to a shell. */
export function shellCommands({ words, open, fed }) {
  const name = programName(words[0]);
  if (fed) return fed.flatMap(text => readCommands(text, POSIX_SHELLS.includes(name) ? 'bash' : 'powershell'));
  let at = -1;
  let shell = 'powershell';
  if (POSIX_SHELLS.includes(name)) {
    shell = 'bash';
    const { command, operand } = posixOptions(words);
    if (command) at = operand;
  } else if (POWERSHELLS.includes(name)) {
    const found = words.findIndex(w => /^-(?:c|lc|command)$/i.test(w));
    if (found > 0) at = found + 1;
  } else if (name === 'cmd') {
    const found = words.findIndex(w => /^\/\/?c$/i.test(w));
    if (found > 0) at = found + 1;
  }
  if (at < 0 || at >= words.length) return [];
  const rest = shell === 'bash' ? words.slice(at, at + 1) : words.slice(at, words.length);
  const found = rest.length === 1 ? readCommands(rest[0], shell) : [{ words: rest, inner: [], open: false }];
  if (open) for (const command of found) command.open = true;
  return found;
}
