// Runs a student's Python in their own browser, away from the page, for "Run". The server checks again on
// its own; nothing here decides anything. Message in: { code, inputs }. Out: { ready } once, then [{ out, error? }];
// `broken` on an error means this Python cannot be used again.
/* global importScripts, loadPyodide */
const VERSION = '0.26.4';
importScripts(`pyodide/${VERSION}/pyodide.js`);

// The same text as in the server's runner.mjs (a server test compares them).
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

const ready = loadPyodide({ indexURL: new URL(`pyodide/${VERSION}/`, self.location.href).href }).then((py) => {
  py.runPython(HARNESS);
  py.setStdout({ batched: () => {} });
  py.setStderr({ batched: () => {} });
  self.postMessage({ ready: true });
  return py;
});

self.onmessage = async ({ data }) => {
  const py = await ready;
  const results = [];
  for (const input of data.inputs) {
    const lines = input.split('\n');
    py.setStdin({ stdin: () => (lines.length ? lines.shift() : undefined) });
    let error = null;
    let broken = false;
    try {
      py.globals.set('_code', data.code);
      py.globals.set('_text', input);
      py.runPython('_run(_code, _text)');
    } catch (thrown) {
      const message = String(thrown.message).trim().split('\n');
      const line = [...message.join('\n').matchAll(/File "<code>", line (\d+)/g)].pop()?.[1];
      const said = [...message].reverse().find((text) => /^[\w.]*(Error|Exception|Exit|Interrupt)\b/.test(text)) ?? message[message.length - 1];
      error = `${line ? `Line ${line}: ` : ''}${said}`.slice(0, 200);
      broken = thrown.name !== 'PythonError';
    }
    let out = '';
    try {
      out = py.runPython('_out.getvalue()').slice(0, 20000);
    } catch {
      broken = true;
    }
    results.push(error === null ? { out } : { out, error, broken });
  }
  self.postMessage(results);
};
