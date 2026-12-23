# Check every claim of these comments against the code (read only)

An agent will read these comments instead of the code, so a false statement costs
a bug. A false claim is usually one short clause inside an otherwise true comment,
and the code that decides it is often in another file. Change no file; run no
test, build or install.

For each entry of the list:

1. Read the whole comment or paragraph and the code it describes.
2. Write down every claim, each clause on its own. Look hard at:
   - "only", "every", "no", "never", "always", a count or a closed list: search for
     the case that breaks it;
   - who calls, reads or imports something: list the real users with a search;
   - what another file, function, CLI or workflow does: open it;
   - a version, a default, a limit, an issue number, a file, function or heading
     name: check that it is current and exists;
   - a reason ("because", "so that"): check that the consequence follows.
3. Give each claim `ok`, `false` or `unsure`, with the `path:line` that decides it
   and that you read. A claim you did not check in code is `unsure`, never `ok`.

`false` means wrong, outdated, pointing at something that does not exist, or wider
than the code. Wording, length and a missing detail are not false. Leave out a
claim about an outside tool that the repository cannot prove, unless you know it
to be wrong.

Answer in your last message: the number of entries checked, then only the entries
with a `false` or `unsure` claim, each with the wrong words verbatim, the verdict
and the proof.

The list (`file:first line-last line`):

<<FILL: the entries>>
