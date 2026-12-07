// Runs one student's Python on test inputs, in its own process, started by autocheck.js with Node's
// permission lock, no code made from strings and an empty environment. Reads { code, inputs } as JSON on
// stdin; writes [{ out, error? }] as JSON on stdout. The parent stops it after a time limit.
// Under the permission lock the old process.binding throws; Pyodide only probes it.
if (process.permission) process.binding = () => ({});
const { pathToFileURL } = await import('node:url');
const { loadPyodide } = await import(pathToFileURL(process.argv[2]).href);

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { code, inputs } = JSON.parse(Buffer.concat(chunks).toString());
const write = process.stdout.write.bind(process.stdout);

// The same text is in client/public/py-worker.js, so "Run" behaves as the check does (a test compares them).
const HARNESS = String.raw`
import builtins, io, os, sys, tempfile

class _Out(io.StringIO):
    def write(self, text):
        if self.tell() > 200_000:
            raise RuntimeError('Printed too much')
        return super().write(text)

def _input(prompt=''):  # prompts are not printed: only answers are compared
    line = sys.stdin.readline()
    if not line:
        raise EOFError('EOF when reading a line')
    return line.removesuffix('\n')

builtins.input = _input

def _run(code, text):
    global _out
    # Each test has its own input, nothing printed yet and an empty folder for its files.
    folder = tempfile.mkdtemp()
    os.chdir(folder)
    sys.path.insert(0, folder)
    sys.stdin = io.StringIO(text + '\n')
    sys.stdout = _out = _Out()
    sys.stderr = sys.__stderr__  # error texts are built through it
    before = set(sys.modules)
    try:
        exec(compile(code, '<code>', 'exec'), {'__name__': '__main__'})
    except SystemExit as stop:
        if stop.code not in (None, 0):
            raise
    finally:
        sys.path.remove(folder)
        for name in set(sys.modules) - before:  # a module the code wrote itself is read afresh next time
            if str(getattr(sys.modules[name], '__file__', '')).startswith(folder):
                del sys.modules[name]
`;

const py = await loadPyodide();
py.runPython(HARNESS);
// What Python could reach through its bridge to JavaScript is taken away before the student's code runs.
for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'process', 'require', 'module']) {
  try {
    delete globalThis[name];
  } catch {}
  globalThis[name] = undefined;
}

// Output is collected inside Python; anything written around it must not reach the answer sent back.
py.setStdout({ batched: () => {} });
py.setStderr({ batched: () => {} });

const results = [];
for (const input of inputs) {
  const lines = input.split('\n');
  py.setStdin({ stdin: () => (lines.length ? lines.shift() : undefined) }); // for code that opens file 0 itself
  let error = null;
  try {
    py.globals.set('_code', code);
    py.globals.set('_text', input);
    py.runPython('_run(_code, _text)');
  } catch (thrown) {
    const message = String(thrown.message).trim().split('\n');
    // The line in the student's own code, when Python says it, and the line that names the error.
    const line = [...message.join('\n').matchAll(/File "<code>", line (\d+)/g)].at(-1)?.[1];
    const said = [...message].reverse().find((text) => /^[\w.]*(Error|Exception|Exit|Interrupt)\b/.test(text)) ?? message.at(-1);
    error = `${line ? `Line ${line}: ` : ''}${said}`.slice(0, 200);
  }
  let out = '';
  try {
    out = py.runPython('_out.getvalue()').slice(0, 20_000);
  } catch {} // Python itself broke down: the error above says so
  results.push(error === null ? { out } : { out, error });
}
write(JSON.stringify(results));
