// "Run" on the student's own device: one worker, loaded once, replaced when a run takes too long.
const TIME_MS = 6000;
let worker = null;
let loaded = null;

function start() {
  worker = new Worker(`${import.meta.env.BASE_URL}py-worker.js`);
  loaded = new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => data.ready && resolve();
    worker.onerror = () => reject(new Error('Python could not start in this browser'));
  });
}

/** Runs `code` once per input. `onLoading` is told while Python is first being loaded. */
export async function runPython(code, inputs, onLoading = () => {}) {
  if (!worker) start();
  onLoading(true);
  try {
    await loaded;
  } catch (error) {
    worker = null;
    throw error;
  } finally {
    onLoading(false);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // An endless loop: stop it and start fresh next time.
      worker.terminate();
      worker = null;
      resolve(inputs.map(() => ({ out: '', error: 'Took too long (more than 6 seconds)' })));
    }, TIME_MS);
    worker.onmessage = ({ data }) => {
      if (!Array.isArray(data)) return;
      clearTimeout(timer);
      // Python itself broke down (a very deep recursion can do it): start fresh next time.
      if (data.some((result) => result.broken)) {
        worker.terminate();
        worker = null;
      }
      resolve(data);
    };
    worker.postMessage({ code: code.replace(/ /g, ' '), inputs }); // a no-break space from a phone keyboard
  });
}

// The lines that decide, as on the server: blank ones never do, spaces that start a line do.
const lines = (text) => String(text ?? '').replace(/\r\n/g, '\n').split('\n').map((line) => line.trimEnd()).filter(Boolean);
/**
 * Right or not for each run, as the server judges: the last lines printed must be the expected ones, and
 * where no answer is expected only a heading printed before another answer may appear.
 */
export function marks(runs, expected) {
  const wants = expected.map((text) => (text.trim() === '(nothing is printed)' ? [] : lines(text)));
  const printed = runs.map((run) => lines(run.out));
  const right = (i) => printed[i].slice(-wants[i].length).join('\n') === wants[i].join('\n');
  const shown = wants.findIndex((want, i) => want.length && right(i));
  const heading = shown < 0 ? [] : printed[shown].slice(0, -wants[shown].length);
  const allowed = heading.some((line) => wants.flat().includes(line)) ? '' : heading.join('\n');
  return runs.map((run, i) => !run.error && (wants[i].length ? right(i) : !printed[i].length || printed[i].join('\n') === allowed));
}
