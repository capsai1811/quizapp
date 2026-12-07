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

const py = await loadPyodide();
py.runPython(`
import sys, builtins
_read = sys.stdin.readline
builtins.input = lambda prompt='': _read().rstrip('\\n')  # prompts are not printed: only answers are compared
`);
// What Python could reach through its bridge to JavaScript is taken away before the student's code runs.
for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'process', 'require', 'module']) {
  try {
    delete globalThis[name];
  } catch {}
  globalThis[name] = undefined;
}

const results = [];
for (const input of inputs) {
  const lines = input.split('\n');
  let out = '';
  py.setStdin({ stdin: () => (lines.length ? lines.shift() : undefined) });
  py.setStdout({ batched: (text) => { out += `${text}\n`; } });
  py.setStderr({ batched: () => {} });
  try {
    py.runPython(code, { globals: py.toPy({ __name__: '__main__' }) });
    results.push({ out: out.slice(0, 20_000) });
  } catch (error) {
    const message = String(error.message).trim();
    // The line in the student's own code, when Python says it.
    const line = [...message.matchAll(/File "<exec>", line (\d+)/g)].at(-1)?.[1];
    results.push({ out: out.slice(0, 20_000), error: `${line ? `Line ${line}: ` : ''}${message.split('\n').at(-1)}`.slice(0, 200) });
  }
}
write(JSON.stringify(results));
