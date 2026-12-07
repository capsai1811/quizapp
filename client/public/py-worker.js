// Runs a student's Python in their own browser, away from the page, for "Run". The server checks again on
// its own; nothing here decides anything. Message in: { code, inputs }. Out: { ready } once, then [{ out, error? }].
/* global importScripts, loadPyodide */
const VERSION = '0.26.4';
importScripts(`pyodide/${VERSION}/pyodide.js`);

const ready = loadPyodide({ indexURL: new URL(`pyodide/${VERSION}/`, self.location.href).href }).then((py) => {
  py.runPython(`
import sys, builtins
_read = sys.stdin.readline
builtins.input = lambda prompt='': _read().rstrip('\\n')  # prompts are not printed, as on the server
`);
  self.postMessage({ ready: true });
  return py;
});

self.onmessage = async ({ data }) => {
  const py = await ready;
  const results = [];
  for (const input of data.inputs) {
    const lines = input.split('\n');
    let out = '';
    py.setStdin({ stdin: () => (lines.length ? lines.shift() : undefined) });
    py.setStdout({ batched: (text) => { out += `${text}\n`; } });
    py.setStderr({ batched: () => {} });
    try {
      py.runPython(data.code, { globals: py.toPy({ __name__: '__main__' }) });
      results.push({ out: out.slice(0, 20000) });
    } catch (error) {
      results.push({ out: out.slice(0, 20000), error: String(error.message).trim().split('\n').at(-1).slice(0, 200) });
    }
  }
  self.postMessage(results);
};
