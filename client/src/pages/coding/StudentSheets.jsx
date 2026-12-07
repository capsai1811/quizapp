// A student's panels: read a problem, solve one in the editor (judged on Submit), and see what was sent.
import { ArrowRight, Check, ChevronDown, Play, RotateCcw, Send } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { API, api } from '../../api/client.js';
import { Sheet } from '../../components/Sheet.jsx';
import { ErrorNote } from '../../components/ui.jsx';
import { OpenLink } from './parts.jsx';
import { marks, runPython } from './runPython.js';
import { canSolve, KEYS } from './solve.js';

// The editor is only fetched when a problem is opened to solve.
const CodeEditor = lazy(() => import('./CodeEditor.jsx'));

export function ReadSheet({ item, onClose, onSolve }) {
  return (
    <Sheet title={item.title} onClose={onClose}>
      <p className="cd-text">{item.description}</p>
      <div className="tm-actions">
        {item.url && <OpenLink item={item} />}
        {canSolve(item) && <button type="button" className="btn btn-primary btn-sm clay" onClick={onSolve}><Play aria-hidden="true" />Solve</button>}
      </div>
    </Sheet>
  );
}

const draftKey = (item) => `quiz.code.${item.id}`;
const readDraft = (item) => {
  try {
    return localStorage.getItem(draftKey(item)) ?? '';
  } catch {
    return '';
  }
};

const TITLES = { accepted: 'Accepted', wrong: 'Wrong answer', slow: 'Too slow', error: 'Error in your code' };

/** What the judge said: one square per test, and what can be shown of the first that failed. */
function Verdict({ result, item, onNext }) {
  const late = result.kind === 'accepted' && item.status === 'waiting';
  const miss = result.at ? result.tests[result.at - 1] : null;
  return (
    <div className={`cd-verdict ${result.kind}`} role="status">
      <strong>{TITLES[result.kind]}</strong>
      <div className="cd-dots" aria-label={`${result.tests.filter((test) => test.ok).length} of ${result.tests.length} tests passed`}>
        {result.tests.map((test, i) => <i key={i} className={test.ok ? 'ok' : i + 1 === result.at ? 'no' : ''} title={`${test.example ? 'Example' : 'Hidden'} test ${i + 1}`}>{test.ok ? '✓' : i + 1 === result.at ? '✕' : i + 1}</i>)}
      </div>
      {result.kind === 'accepted' && !late && item.earned > 0 && <span className="cd-gain">+{item.earned} XP</span>}
      {late && <small>Every test passed. The deadline had passed, so your faculty approve it before the XP.</small>}
      {result.kind === 'accepted' && !late && <small>Every test passed. This one is done.</small>}
      {result.text && <small>{result.text}{miss && !miss.example ? '. Its input stays hidden.' : '.'}</small>}
      {miss?.example && (
        <div className="cd-run no">
          <div><small>Input</small><pre>{miss.input || '(nothing)'}</pre></div>
          <div><small>Expected</small><pre>{miss.want}</pre></div>
          <div><small>Your output</small><pre>{miss.got || '(nothing printed)'}</pre></div>
        </div>
      )}
      {miss && !miss.example && miss.error && <pre className="cd-err">{miss.error}</pre>}
      {result.kind === 'accepted' && onNext && <button type="button" className="btn btn-primary btn-sm clay cd-next" onClick={onNext}>Next problem<ArrowRight aria-hidden="true" /></button>}
    </div>
  );
}

/** Three rows of big symbol keys over a phone's keyboard. They never take the focus, so the keyboard stays up. */
function KeyRows({ onKey }) {
  return (
    <div className="cd-symkeys" role="group" aria-label="Symbol keys">
      {KEYS.flat().map((key) => (
        <button key={key} type="button" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => onKey(key)} aria-label={key === 'Tab' ? 'Tab, four spaces' : `Type ${key}`}>{key}</button>
      ))}
    </div>
  );
}

/** On a phone the sheet fits the part of the screen above the keyboard, so the keys sit right on top of it. */
function useFitAboveKeyboard() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return undefined;
    const root = document.documentElement.style;
    const fit = () => {
      root.setProperty('--vv-h', `${vv.height}px`);
      root.setProperty('--vv-top', `${vv.offsetTop}px`);
    };
    fit();
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    return () => {
      vv.removeEventListener('resize', fit);
      vv.removeEventListener('scroll', fit);
      root.removeProperty('--vv-h');
      root.removeProperty('--vv-top');
    };
  }, []);
}

/**
 * Write Python, try it here on the examples or your own input, then Submit: the server runs every test.
 * On a phone it is a focus mode: the problem folds into a strip and, while typing, only the code, Run,
 * Submit and the symbol keys show.
 */
export function SolveSheet({ item, onClose, onJudged, onNext }) {
  const [code, setCode] = useState(() => readDraft(item));
  const [size, setSize] = useState(14);
  const [mine, setMine] = useState('');
  const [runs, setRuns] = useState(null); // [{ input, want?, out, error?, ok? }]
  const [state, setState] = useState(''); // '', 'loading', 'running'
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(item);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [typing, setTyping] = useState(false);
  const [problem, setProblem] = useState(false);
  const editor = useRef(null);
  // What this page noticed since the last Submit; sent along as a hint for faculty, never trusted.
  const seen = useRef({ pastes: 0, away: 0 });

  useFitAboveKeyboard();
  useEffect(() => {
    const away = () => { seen.current.away += 1; };
    window.addEventListener('blur', away);
    return () => window.removeEventListener('blur', away);
  }, []);
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  // The code is kept on this device until it is accepted, so a closed sheet loses nothing.
  const keep = (next) => {
    setCode(next);
    try {
      localStorage.setItem(draftKey(item), next);
    } catch {
      /* not kept */
    }
  };
  const blocked = (kind) => {
    if (kind === 'paste') seen.current.pastes += 1;
    setNotice(kind === 'paste' ? 'Paste is turned off here. Type your code.' : 'Copying is turned off here.');
  };
  const noCopy = (event) => {
    event.preventDefault();
    blocked('copy');
  };

  const run = async (tries) => {
    setError('');
    setState('running');
    try {
      const results = await runPython(code, tries.map((test) => test.input), (loading) => setState(loading ? 'loading' : 'running'));
      const ok = tries[0].want === undefined ? [] : marks(results, tries.map((test) => test.want));
      setRuns(tries.map((test, i) => ({ ...test, ...results[i], ok: ok[i] })));
    } catch (err) {
      setError(err.message);
    }
    setState('');
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const data = await api(`/practice/problems/${item.id}/solved`, { method: 'POST', body: { code, ...seen.current } });
      seen.current = { pastes: 0, away: 0 };
      const next = data.items.find((row) => row.id === item.id) ?? now;
      setNow(next);
      if (!next.result) setError('The check could not run. Submit again in a moment.');
      if (next.result?.kind === 'accepted') {
        try {
          localStorage.removeItem(draftKey(item));
        } catch {
          /* nothing to tidy */
        }
      }
      onJudged(data);
    } catch (err) {
      setError(err.message);
    }
    setBusy(false);
  };

  const open = canSolve(now);
  const passed = runs?.filter((r) => r.ok).length ?? 0;
  const checked = runs?.filter((r) => r.ok !== undefined).length ?? 0;
  const hidden = Math.max(0, (item.testCount ?? 0) - item.examples.length);
  const idle = busy || Boolean(state);
  const focus = (yes) => {
    setTyping(yes);
    if (yes) setProblem(false);
  };
  return (
    <Sheet title={item.title} onClose={onClose} busy={busy} wide className={`cd-focus${typing ? ' typing' : ''}`}>
      <div className="cd-solve">
        <div className="cd-probwrap">
          <button type="button" className="cd-strip" aria-expanded={problem} onClick={() => setProblem((open) => !open)}>
            <span>{item.description?.split('\n')[0] || 'The problem'}</span>
            <small>{problem ? 'Hide' : 'Show'}<ChevronDown aria-hidden="true" /></small>
          </button>
          <div className={`cd-statement${problem ? ' open' : ''}`} onCopy={noCopy} onCut={noCopy} onContextMenu={(e) => e.preventDefault()}>
            {item.description && <p className="cd-text">{item.description}</p>}
            {item.examples.length > 0 && (
              <div className="cd-examples">
                {item.examples.map((ex, i) => (
                  <div key={i}><small>Example {i + 1} input</small><pre>{ex.input || '(nothing)'}</pre><small>Output</small><pre>{ex.output}</pre></div>
                ))}
              </div>
            )}
            {hidden > 0 && <p className="cd-hidden">+ {hidden} hidden {hidden === 1 ? 'test runs' : 'tests run'} when you submit. You see whether each passed, not its input.</p>}
            <p className="ex-note">
              {item.overdue
                ? `The deadline has passed: if every test passes, your faculty approve it before you get ${item.xp} XP.`
                : `Every test passed gives you ${item.xp} XP straight away. Printing your name and roll number first is fine.`}
            </p>
          </div>
        </div>
        <div className="cd-codebox" style={{ '--cd-size': `${size}px` }}>
          <div className="cd-bar">
            <span>Python 3</span>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => setSize((s) => Math.max(11, s - 1))} aria-label="Smaller text">A−</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => setSize((s) => Math.min(22, s + 1))} aria-label="Bigger text">A+</button>
            <button type="button" className="btn btn-soft btn-sm" disabled={!open || busy || !code} onClick={() => window.confirm('Clear your code and start again?') && keep('')}><RotateCcw aria-hidden="true" />Reset code</button>
          </div>
          <div className="cd-editwrap">
            <Suspense fallback={<div className="cd-cm cd-cm-wait">Loading the editor…</div>}>
              <CodeEditor ref={editor} value={code} onChange={keep} onBlocked={blocked} onFocus={focus} disabled={!open || busy} label="Your code (Python)" />
            </Suspense>
            {notice && <p className="cd-notice" role="alert">{notice}</p>}
          </div>
          <small className="cd-help">Enter keeps the indent · brackets and quotes close themselves · Tab indents · Ctrl+/ comments a line · saved on this device as you type</small>
          <label className="field cd-owninput">Your own input (optional)<textarea className="area neu-in cd-mono" value={mine} onChange={(e) => setMine(e.target.value)} rows={2} maxLength={2000} disabled={busy} /></label>
          <div className="tm-actions cd-runbar">
            {now.tries > 0 && <small className="ex-note">Submitted {now.tries} {now.tries === 1 ? 'time' : 'times'}</small>}
            {item.examples.length > 0 && <button type="button" className="btn btn-soft btn-sm" disabled={idle || !code.trim()} onClick={() => run(item.examples.map((ex) => ({ input: ex.input, want: ex.output })))}><Play aria-hidden="true" />Run examples</button>}
            <button type="button" className="btn btn-soft btn-sm cd-myrun" disabled={idle || !code.trim()} onClick={() => run([{ input: mine }])}><Play aria-hidden="true" />Run with my input</button>
            {open && <button type="button" className="btn btn-primary clay" disabled={idle || !code.trim()} onClick={submit}><Send aria-hidden="true" />{busy ? 'Checking…' : 'Submit'}</button>}
          </div>
          {open && <KeyRows onKey={(key) => editor.current?.type(key)} />}
          {state && <p className="ex-note" role="status">{state === 'loading' ? 'Starting Python (only the first time)…' : 'Running…'}</p>}
          {busy && <p className="ex-note" role="status">Running every test on the server…</p>}
          <ErrorNote>{error}</ErrorNote>
          {!busy && now.result && <Verdict result={now.result} item={now} onNext={onNext} />}
          {runs && (
            <div className="cd-runs" aria-live="polite">
              {checked > 0 && <strong>Examples: {passed} of {checked} right</strong>}
              {runs.map((r, i) => (
                <div key={i} className={`cd-run${r.ok === true ? ' ok' : r.ok === false || r.error ? ' no' : ''}`}>
                  <div><small>Input</small><pre>{r.input || '(nothing)'}</pre></div>
                  {r.want !== undefined && <div><small>Expected</small><pre>{r.want}</pre></div>}
                  <div><small>Your output</small><pre>{r.error ? `${r.out}Error: ${r.error}` : r.out || '(nothing printed)'}</pre></div>
                </div>
              ))}
              <small className="ex-note">This ran on your device. Submit runs every test, hidden ones too, on the server.</small>
            </div>
          )}
        </div>
      </div>
    </Sheet>
  );
}

export function SentSheet({ item, onClose }) {
  return (
    <Sheet title={item.title} onClose={onClose}>
      <p className="ex-note">
        <Check aria-hidden="true" className="cd-inline" /> {item.stage === 'late' ? 'Sent late. Waiting for your faculty to approve it.' : `Sent. Waiting for your ${item.stage === 'lead' ? 'team lead' : 'faculty'}.`}
      </p>
      {item.shots.map((id, at) => (
        <a key={id} href={`${API}/practice/shots/${id}`} target="_blank" rel="noopener noreferrer">
          <img className="cd-big" src={`${API}/practice/shots/${id}`} alt={`Your screenshot ${at + 1}`} />
        </a>
      ))}
      {!item.shots.length && <p className="ex-note">No screenshot is kept for this one.</p>}
      {item.note && <p className="cd-text">{item.note}</p>}
      {item.proofUrl && <a className="cd-proof" href={item.proofUrl} target="_blank" rel="noopener noreferrer">{item.proofUrl.replace(/^https?:\/\//, '')}</a>}
    </Sheet>
  );
}
