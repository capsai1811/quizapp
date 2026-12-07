// The Screenshots tab, for faculty (everyone) and team leads (their own team), and faculty's Late work
// tab. Faculty confirm and give the XP; a lead only looks first at problems a lead assigned. The server
// decides who may do what; the filters narrow the lists on the server too.
import { CalendarClock, Check, ChevronLeft, ChevronRight, Copy, ExternalLink, IdCard, ImageOff, LoaderCircle, ScanText, Send, TriangleAlert, Undo2, ZoomIn, ZoomOut } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { API, api } from '../../api/client.js';
import { Sheet, SheetActions } from '../../components/Sheet.jsx';
import { ErrorNote, Field, plural, useToast } from '../../components/ui.jsx';
import { when } from '../quizzes/format.js';
import { shortDay, Tag } from '../teams/parts.jsx';
import { ExtendSheet } from './ExtendSheet.jsx';
import { GROUPS, groupTitle, reviewQuery } from './groups.js';
import { readPictures } from './ocr.js';
import { ProblemSheet } from './ProblemSheets.jsx';
import { compareShot } from './screenCheck.js';
import { TopicFold } from './TopicFold.jsx';

const FACULTY_VIEWS = [['waiting', 'Waiting for you'], ['leads', 'With team leads'], ['confirmed', 'Confirmed'], ['rejected', 'Sent back']];
const LEAD_VIEWS = [['waiting', 'Waiting for you'], ['faculty', 'With faculty'], ['confirmed', 'Confirmed'], ['rejected', 'Sent back']];
const EMPTY = {
  waiting: 'Nothing to check.', leads: 'Nothing is waiting with a team lead.', faculty: 'Nothing is waiting with your faculty.',
  confirmed: 'Nothing confirmed yet.', rejected: 'Nothing sent back.',
};
const LATE_VIEWS = [['waiting', 'Waiting for you'], ['confirmed', 'Approved'], ['rejected', 'Sent back']];
const LATE_EMPTY = { waiting: 'No late work to approve.', confirmed: 'No late work approved yet.', rejected: 'No late work sent back.' };
const NO_FILTER = { q: '', topic: '', team: '', days: '', check: '', copy: '', same: false };
const REASONS = ['The output is not in the screenshot', 'This is a different problem', 'The code is cut off', 'The screenshot is hard to read', 'Some tests fail'];
const keyOf = (row) => `${row.problemId}-${row.userId}`;
// Sent the same file or the same code as someone else: never confirmed in bulk.
const copied = (row) => row.same.length > 0 || (row.sameCode?.length ?? 0) > 0;

/** `custom` is the most XP that may be chosen, when Custom XP is on. */
function Decide({ row, xp, custom = 0, faculty, late, again = false, busy, onConfirm, onBack }) {
  const [amount, setAmount] = useState(String(xp));
  const given = Number(amount);
  const fine = !custom || (Number.isInteger(given) && given >= 1 && given <= custom);
  return (
    <>
      {faculty && custom > 0 && (
        <div className="cd-xp">
          <Field label="XP to give" invalid={!fine}>
            <input type="number" inputMode="numeric" min={1} max={custom} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`XP to give ${row.name} for ${row.title}`} />
          </Field>
          <small>{fine ? `usually ${xp}` : `1 to ${custom}`}</small>
        </div>
      )}
      <div className="tm-actions">
        {faculty
          ? <button type="button" className="btn btn-primary btn-sm clay" onClick={() => onConfirm(custom ? given : undefined)} disabled={busy || !fine} aria-label={`${late ? 'Approve' : 'Confirm'} ${row.title} for ${row.name}`}><Check aria-hidden="true" />{late ? 'Approve' : 'Confirm'} +{custom ? amount : xp} XP</button>
          : <button type="button" className="btn btn-primary btn-sm clay" onClick={onConfirm} disabled={busy} aria-label={`Send ${row.title} for ${row.name} to faculty`}><Check aria-hidden="true" />Send to faculty</button>}
        {!again && <button type="button" className="btn btn-soft btn-sm" onClick={onBack} disabled={busy} aria-label={`Send back ${row.title} for ${row.name}`}><Undo2 aria-hidden="true" />Send back</button>}
      </div>
      {!faculty && <p className="ex-note">Your faculty confirms it and gives the XP.</p>}
    </>
  );
}

/** What this browser reads in the screenshots, against the pasted code and the student's roll number. */
function ShotCheck({ row, pictures }) {
  const [found, setFound] = useState(null);
  const shots = row.shots.join(' ');
  useEffect(() => {
    let live = true;
    setFound(null);
    readPictures(shots.split(' ').map((id) => `${pictures}/${id}`))
      .then((text) => live && setFound(compareShot(text, row.code, row.regId)), () => live && setFound({ code: 'unread' }));
    return () => { live = false; };
  }, [shots, pictures, row.code, row.regId]);

  if (!found) return <Tag icon={LoaderCircle}>Reading the screenshot…</Tag>;
  if (found.code === 'unread') return <Tag icon={ScanText}>Couldn’t read the screenshot</Tag>;
  return (
    <>
      {found.roll === 'other' && <Tag kind="bad" icon={IdCard}>Screenshot shows {found.other}, not {row.regId}</Tag>}
      {found.roll === 'none' && <Tag kind="warn" icon={IdCard}>Roll number not in the screenshot</Tag>}
      {found.roll === 'ok' && <Tag kind="good" icon={IdCard}>Roll number matches</Tag>}
      {found.code === 'mismatch' && <Tag kind="warn" icon={TriangleAlert}>Screenshot doesn’t match the code</Tag>}
      {found.code === 'match' && <Tag kind="good" icon={ScanText}>Screenshot matches the code</Tag>}
      {found.missing.length > 0 && <p className="ex-note cd-flag-note">Not in the screenshot: {found.missing.join(', ')}</p>}
    </>
  );
}

/**
 * What the auto-check found, who else sent the same code, what the screenshots show (when `pictures`, the
 * address of the pictures, is given: faculty only), and the pasted code with each test, folded away.
 */
function CodeRun({ row, open = false, pictures = null }) {
  if (!row.code) return null;
  const copies = row.sameCode ?? [];
  const reading = Boolean(pictures) && row.shots.length > 0;
  return (
    <>
      {(row.check || copies.length > 0 || reading || row.tries > 1 || row.pastes > 0 || row.away > 0) && <div className="tm-flags">
        {row.check && <Tag kind={row.check.result === 'pass' ? 'good' : 'bad'} icon={row.check.result === 'pass' ? Check : TriangleAlert}>Auto-check: {row.check.note}</Tag>}
        {row.tries > 1 && <Tag>{row.tries} tries</Tag>}
        {/* Told by the student's browser: a hint, not proof. */}
        {row.pastes > 0 && <Tag kind="warn">Tried to paste {row.pastes}×</Tag>}
        {row.away > 0 && <Tag kind="warn">Left the page {row.away}×</Tag>}
        {copies.length > 0 && <Tag kind="warn" icon={Copy}>Same code as {plural(copies.length, 'other')}</Tag>}
        {reading && <ShotCheck row={row} pictures={pictures} />}
      </div>}
      {copies.length > 0 && (
        <p className="ex-note">{copies.slice(0, 5).map((c) => `${c.name}${c.regId ? ` · ${c.regId}` : ''} (sent ${when(c.sentAt)})`).join(', ')}{copies.length > 5 ? ` and ${copies.length - 5} more` : ''}</p>
      )}
      <details className="cd-edit cd-run" open={open}>
        <summary>See the code{row.check ? ' and tests' : ''}</summary>
        <pre className="cd-code-view">{row.code}</pre>
        {row.check && (
          <ul className="cd-runs">
            {row.check.tests.map((test, i) => (
              <li key={i} className={test.ok ? 'ok' : 'no'}>
                {test.ok ? '✓' : '✗'} Input <code>{test.input || '(none)'}</code> expected <code>{test.want}</code>{test.ok ? '' : <>, got <code>{test.got || '(nothing)'}</code></>}
              </li>
            ))}
          </ul>
        )}
      </details>
    </>
  );
}

/** The problem as the student was given it, to read beside their screenshots. */
function ProblemText({ row }) {
  return (
    <div className="tm-box cd-problem-text">
      <strong>{row.title}</strong>
      <small>{[row.written ? 'Your faculty’s problem' : row.platform, row.topic, row.due ? `Deadline ${shortDay(row.due)}` : ''].filter(Boolean).join(' · ')}</small>
      {row.description ? <p>{row.description}</p> : <p className="ex-note">No description. The problem is on {row.platform}.</p>}
      {row.url && <a className="cd-proof" href={row.url} target="_blank" rel="noopener noreferrer"><ExternalLink aria-hidden="true" />Open the problem</a>}
    </div>
  );
}

/** One student's screenshots beside the problem. ← → move between students; C confirms and B sends back. */
function Viewer({ row, base, read = false, place, onMove, onConfirm, onBack, onClose, children }) {
  const [at, setAt] = useState(0);
  const [zoom, setZoom] = useState(false);
  const shot = Math.min(at, row.shots.length - 1);
  const source = `${base}/${row.shots[shot]}`;
  const rowKey = keyOf(row);

  useEffect(() => {
    setAt(0);
    setZoom(false);
  }, [rowKey]);

  useEffect(() => {
    const press = (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.target.closest?.('input, textarea, select')) return;
      const key = event.key.toLowerCase();
      if (key === 'arrowleft' && place.previous) onMove(place.previous);
      else if (key === 'arrowright' && place.next) onMove(place.next);
      else if (key === 'c' && onConfirm) onConfirm();
      else if (key === 'b' && onBack) onBack();
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [place, onMove, onConfirm, onBack]);

  return (
    <Sheet title={`${row.name} · ${row.title}`} onClose={onClose} wide>
      <div className="cd-view">
        <div className="cd-view-pic">
          {row.shots.length > 0 ? (
            <>
              <div className={`cd-zoom${zoom ? ' on' : ''}`}>
                <img className="cd-big" src={source} alt={`Screenshot ${shot + 1} from ${row.name}`} />
              </div>
              <div className="tm-actions">
                <button type="button" className="btn btn-soft btn-sm" onClick={() => setZoom(!zoom)} aria-pressed={zoom}>
                  {zoom ? <ZoomOut aria-hidden="true" /> : <ZoomIn aria-hidden="true" />}{zoom ? 'Fit' : 'Zoom'}
                </button>
                <a className="btn btn-soft btn-sm" href={source} target="_blank" rel="noopener noreferrer">Full size</a>
                {row.shots.length > 1 && (
                  <>
                    <button type="button" className="btn btn-soft btn-sm" onClick={() => setAt(shot - 1)} disabled={shot === 0} aria-label="Previous screenshot"><ChevronLeft aria-hidden="true" /></button>
                    <span className="cd-note">{shot + 1} of {row.shots.length}</span>
                    <button type="button" className="btn btn-soft btn-sm" onClick={() => setAt(shot + 1)} disabled={shot === row.shots.length - 1} aria-label="Next screenshot"><ChevronRight aria-hidden="true" /></button>
                  </>
                )}
              </div>
            </>
          ) : (
            <p className="cd-nopic"><ImageOff aria-hidden="true" />{row.deleted ? 'Screenshots deleted 30 days after the decision' : row.auto ? 'Solved on Codeforces' : 'No screenshot'}</p>
          )}
          {row.note && <p className="cd-note">Note: {row.note}</p>}
          {row.same.length > 0 && <div className="tm-flags"><Tag kind="bad" icon={TriangleAlert}>Same file as {row.same.join(', ')}</Tag></div>}
          {children}
        </div>
        <div className="cd-view-pic">
          <ProblemText row={row} />
          <CodeRun row={row} open pictures={read ? base : null} />
        </div>
      </div>
      <div className="cd-steps">
        <button type="button" className="btn btn-soft btn-sm" onClick={() => onMove(place.previous)} disabled={!place.previous}><ChevronLeft aria-hidden="true" />Previous student</button>
        <span className="cd-note">{place.at} of {place.of}</span>
        <button type="button" className="btn btn-soft btn-sm" onClick={() => onMove(place.next)} disabled={!place.next}>Next student<ChevronRight aria-hidden="true" /></button>
      </div>
      <p className="ex-note cd-keys">Keys: <kbd>←</kbd> <kbd>→</kbd> student{onConfirm ? <>, <kbd>C</kbd> confirm, <kbd>B</kbd> send back</> : null}</p>
    </Sheet>
  );
}

function SendBack({ row, onClose, onSend }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (event) => {
    event.preventDefault();
    if (!reason.trim()) return setError('Give a short reason');
    setBusy(true);
    setError('');
    const problem = await onSend(reason);
    if (problem) {
      setError(problem);
      setBusy(false);
    }
    return undefined;
  };
  return (
    <Sheet title="Send back" onClose={onClose} busy={busy}>
      <form className="form" onSubmit={send} noValidate>
        <p className="cd-note">{row.name} · {row.title}</p>
        <div className="chips-row cd-wrap" role="group" aria-label="Common reasons">
          {REASONS.map((text) => <button key={text} type="button" className="fchip" aria-pressed={reason === text} onClick={() => setReason(text)}>{text}</button>)}
        </div>
        <Field label="What is wrong"><input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} autoFocus /></Field>
        <p className="ex-note">The student sees this.</p>
        <ErrorNote>{error}</ErrorNote>
        <SheetActions onCancel={onClose} busy={busy}>
          <button type="submit" className="btn btn-primary clay" disabled={busy}><Send aria-hidden="true" />Send back</button>
        </SheetActions>
      </form>
    </Sheet>
  );
}

/** Search, narrowing and grouping. Narrowing is folded away on small screens. */
function Filters({ data, filter, onFilter, group, onGroup, faculty }) {
  const [q, setQ] = useState(filter.q);
  const [wide] = useState(() => window.matchMedia?.('(min-width: 700px)').matches ?? true);
  const set = (part) => onFilter({ ...filter, ...part });

  useEffect(() => {
    // Asks the server once typing pauses.
    const timer = setTimeout(() => q !== filter.q && onFilter({ ...filter, q }), 300);
    return () => clearTimeout(timer);
  }, [q, filter, onFilter]);

  const narrowed = ['topic', 'team', 'days', 'check', 'copy', 'same'].filter((k) => filter[k]).length;
  return (
    <div className="tm-box cd-filters">
      <Field label="Search"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Student name, reg ID or problem" maxLength={80} /></Field>
      <details open={wide || narrowed > 0}>
        <summary>More filters{narrowed ? ` · ${narrowed} on` : ''}</summary>
        <div className="cd-filter-row">
          <Field label="Topic">
            <select value={filter.topic} onChange={(e) => set({ topic: e.target.value })}>
              <option value="">All topics</option>
              {data?.topics.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              <option value="0">No topic</option>
            </select>
          </Field>
          {faculty && data?.teams.length > 0 && (
            <Field label="Team">
              <select value={filter.team} onChange={(e) => set({ team: e.target.value })}>
                <option value="">All teams</option>
                {data.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </Field>
          )}
          <Field label="Auto-check">
            <select value={filter.check} onChange={(e) => set({ check: e.target.value })}>
              <option value="">Any</option>
              <option value="pass">Passed</option>
              <option value="fail">Failed</option>
              <option value="none">Not checked</option>
            </select>
          </Field>
          <Field label="Copy check">
            <select value={filter.copy} onChange={(e) => set({ copy: e.target.value })}>
              <option value="">Any</option>
              <option value="same">Same code as others</option>
              <option value="own">Code is their own</option>
            </select>
          </Field>
          <Field label="Sent">
            <select value={filter.days} onChange={(e) => set({ days: e.target.value })}>
              <option value="">Any time</option>
              <option value="1">Last 24 hours</option>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
            </select>
          </Field>
          <label className="check"><input type="checkbox" checked={filter.same} onChange={(e) => set({ same: e.target.checked })} />Same file only</label>
        </div>
      </details>
      <div className="chips-row cd-wrap" role="group" aria-label="Group by">
        <span className="cd-label">Group by</span>
        {GROUPS.filter(([id]) => faculty || id !== 'team').map(([id, label]) => (
          <button key={id} type="button" className="fchip" aria-pressed={group === id} onClick={() => onGroup(id)}>{label}</button>
        ))}
      </div>
      {(filter.q || narrowed > 0) && (
        <button type="button" className="btn btn-soft btn-sm self-start" onClick={() => { setQ(''); onFilter(NO_FILTER); }}>Clear filters</button>
      )}
    </div>
  );
}

/** Previous and Next under a list of more than one page. */
function Pager({ page, pages, total, size, onPage }) {
  if (pages <= 1) return null;
  return (
    <nav className="cd-pager" aria-label="Pages">
      <button type="button" className="btn btn-soft btn-sm" onClick={() => onPage(page - 1)} disabled={page <= 1}><ChevronLeft aria-hidden="true" />Previous</button>
      <span className="cd-note">Page {page} of {pages}<small>{(page - 1) * size + 1}–{Math.min(page * size, total)} of {total}</small></span>
      <button type="button" className="btn btn-soft btn-sm" onClick={() => onPage(page + 1)} disabled={page >= pages}>Next<ChevronRight aria-hidden="true" /></button>
    </nav>
  );
}

/** `faculty` chooses the routes; `late` shows late work; `onChanged` tells the page around it to count again. */
export function Review({ faculty = false, late = false, onChanged }) {
  const toast = useToast();
  const [view, setView] = useState('waiting');
  const [filter, setFilter] = useState(NO_FILTER);
  const [group, setGroup] = useState('none');
  const [fold, setFold] = useState(undefined); // the open group: undefined for the first, null for none
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const top = useRef(null);
  const [round, setRound] = useState(0);
  const [viewing, setViewing] = useState(null); // the key of the row being looked at
  const [returning, setReturning] = useState(null);
  const [problem, setProblem] = useState(null); // a problem's own panel, for faculty
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ticked, setTicked] = useState(() => new Set()); // late work chosen for a new deadline
  const [extending, setExtending] = useState(null); // the rows being given one
  const base = faculty ? '/coding' : '/practice/team';
  const pictures = `${API}${faculty ? '/coding' : '/practice'}/shots`;

  const asked = reviewQuery({ view, late, filter, group, fold, page });
  // The same list on another page or with another group open: kept on screen, dimmed, while that loads.
  const sameList = reviewQuery({ view, late, filter, group });

  useEffect(() => {
    // An answer for a list no longer on screen is dropped.
    let current = true;
    api(`${base}/review?${asked}`)
      .then((next) => current && setData({ ...next, asked, sameList }))
      .catch((err) => current && setError(err.message));
    return () => {
      current = false;
    };
  }, [base, asked, sameList, round]);

  const again = useCallback(() => {
    setRound((n) => n + 1);
    onChanged?.();
  }, [onChanged]);

  /** Back to the first page (and the first group) of a changed list. */
  const restart = () => {
    setPage(1);
    setFold(undefined);
    setTicked(new Set());
  };
  const turn = (next) => {
    setPage(next);
    setTicked(new Set());
    top.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };

  const shown = data?.sameList === sameList ? data : null;
  const loading = shown && shown.asked !== asked;
  const groups = shown?.groups ?? null;
  const order = shown?.items ?? [];
  const at = viewing ? order.findIndex((row) => keyOf(row) === viewing) : -1;
  const viewRow = at >= 0 ? order[at] : null;
  const neighbour = (i) => (order[i] ? keyOf(order[i]) : null);
  const nextAfter = (row) => {
    const i = order.indexOf(row);
    return neighbour(i + 1) ?? neighbour(i - 1);
  };

  useEffect(() => {
    // The row looked at has gone (decided, or narrowed away).
    if (viewing && shown && !loading && !viewRow) setViewing(null);
  }, [viewing, shown, loading, viewRow]);

  const move = (key) => setViewing(key);

  const post = (row, ok, reason, xp) => (faculty
    ? api(`/coding/problems/${row.problemId}/solves/${row.userId}`, { method: 'POST', body: { ok, reason, sentAt: row.sentAt, ...(xp ? { xp } : {}) } })
    : api('/practice/team/decide', { method: 'POST', body: { ok, reason, sentAt: row.sentAt, problemId: row.problemId, userId: row.userId } }));

  /** Returns an error message, or nothing. `sentAt` stops a decision on pictures since replaced. `then` is the row to look at next. */
  const decide = async (row, ok, reason, then = null, xp = undefined) => {
    setError('');
    setBusy(true);
    try {
      await post(row, ok, reason, xp);
      toast(!ok ? 'Sent back' : faculty ? `${late ? 'Approved' : 'Confirmed'}: +${xp ?? data.xpEach} XP for ${row.name}` : 'Sent to your faculty');
      setViewing(then);
      setReturning(null);
      again();
      setBusy(false);
      return '';
    } catch (err) {
      setBusy(false);
      again();
      return err.message;
    }
  };
  const confirm = async (row, then = null, xp = undefined) => {
    const problemText = await decide(row, true, undefined, then, xp);
    if (problemText) {
      setViewing(null);
      setError(problemText);
    }
  };
  /** Confirms (or, for a lead, passes on) a whole group, leaving any with a copied file or code to be looked at. */
  const confirmAll = async (rows) => {
    const clean = rows.filter((row) => !copied(row));
    const verb = faculty ? (late ? 'Approve' : 'Confirm') : 'Send to faculty';
    if (!window.confirm(`${verb}: ${plural(clean.length, 'student')}${faculty ? `, +${data.xpEach} XP each` : ''}?`)) return;
    setError('');
    setBusy(true);
    let done = 0;
    let failed = '';
    for (const row of clean) {
      try {
        await post(row, true);
        done += 1;
      } catch (err) {
        failed = err.message;
      }
    }
    setBusy(false);
    toast(`${faculty ? (late ? 'Approved' : 'Confirmed') : 'Sent to your faculty'}: ${plural(done, 'student')}`);
    if (failed) setError(`${clean.length - done} not done: ${failed}`);
    again();
  };
  const undo = async (row) => {
    if (!window.confirm(`Take back the XP from ${row.name} for ${row.title}? It goes back to Waiting.`)) return;
    setError('');
    try {
      await api(`/coding/problems/${row.problemId}/solves/${row.userId}/undo`, { method: 'POST' });
      toast('Taken back. It is waiting again.');
    } catch (err) {
      setError(err.message);
    }
    again();
  };

  // Late work still to be done can be given a later deadline, one card or the ticked ones at once.
  const extendable = late && (view === 'waiting' || view === 'rejected') && shown?.items.length > 0;
  const tickedRows = extendable ? shown.items.filter((row) => ticked.has(keyOf(row))) : [];
  const tick = (row) => setTicked((now) => {
    const next = new Set(now);
    if (!next.delete(keyOf(row))) next.add(keyOf(row));
    return next;
  });
  // Who may decide from this list: faculty any waiting one, a lead those waiting for them.
  // Faculty can also approve late work they sent back earlier.
  const open = view === 'waiting' || (faculty && view === 'leads') || (late && view === 'rejected');
  const bulk = open && view !== 'rejected';
  const decisions = (row, fromViewer = false) => (
    <Decide key={`${keyOf(row)}-${row.sentAt}`} row={row} xp={data.xpEach} custom={data.customXp ? data.xpMax : 0} faculty={faculty} late={late} again={view === 'rejected'} busy={busy}
      onConfirm={(xp) => confirm(row, fromViewer ? nextAfter(row) : null, xp)}
      onBack={() => { setViewing(null); setReturning({ row, then: fromViewer ? nextAfter(row) : null }); }} />
  );

  const card = (row) => (
    <li key={keyOf(row)} className="cd-card clay">
      {extendable && (
        <label className="check cd-tick"><input type="checkbox" checked={ticked.has(keyOf(row))} onChange={() => tick(row)} aria-label={`Tick ${row.name} for ${row.title}`} />Tick</label>
      )}
      {row.shots.length > 0 ? (
        <button type="button" className="cd-pic" onClick={() => setViewing(keyOf(row))} aria-label={`Look at ${row.name}’s screenshots for ${row.title}`}>
          <img src={`${pictures}/${row.shots[0]}`} alt="" loading="lazy" />
          {row.shots.length > 1 && <b>1 of {row.shots.length}</b>}
        </button>
      ) : row.code ? (
        // Sent as code only: the code itself is what there is to look at.
        <pre className="cd-codepic" aria-label={`${row.name}’s code for ${row.title}`}>{row.code}</pre>
      ) : (
        <p className="cd-nopic"><ImageOff aria-hidden="true" />{row.deleted ? 'Screenshots deleted 30 days after the decision' : row.auto ? 'Solved on Codeforces' : 'No screenshot'}</p>
      )}
      <div className="cd-who-sent">
        <strong>{row.name} · {row.regId}</strong>
        <small>{row.title} · {row.written ? 'your faculty’s problem' : row.platform}{row.team ? ` · ${row.team}` : ''}</small>
        {view !== 'confirmed' && view !== 'rejected' && row.sentAt && <small>{row.auto ? 'Solved' : 'Sent'} {when(row.sentAt)}</small>}
        {late && <small>{row.due ? `Deadline was ${shortDay(row.due)}` : 'No deadline now'}</small>}
        {(view === 'confirmed' || view === 'rejected') && (
          <small>
            {view === 'confirmed' ? 'Confirmed' : 'Sent back'}
            {row.decidedBy ? ` by ${row.decidedBy}${row.decidedByLead ? ' (lead)' : ''}` : row.check ? ' by the auto-check' : ''}
            {row.decidedAt ? `, ${when(row.decidedAt)}` : ''}
          </small>
        )}
      </div>
      {row.note && <p className="cd-note">{row.note}</p>}
      {row.checkedBy && view !== 'rejected' && <p className="cd-checked"><Check aria-hidden="true" />Checked by {row.checkedBy} (team lead){row.checkedAt ? `, ${when(row.checkedAt)}` : ''}</p>}
      {view === 'rejected' && row.reason && <p className="cd-note">Reason: {row.reason}</p>}
      {row.proofUrl && <a className="cd-proof" href={row.proofUrl} target="_blank" rel="noopener noreferrer">{row.proofUrl.replace(/^https?:\/\//, '')}</a>}
      {row.same.length > 0 && <div className="tm-flags"><Tag kind="bad" icon={TriangleAlert}>Same file as {row.same.join(', ')}</Tag></div>}
      <CodeRun row={row} pictures={faculty ? pictures : null} />
      {open && decisions(row)}
      {extendable && (
        <button type="button" className="btn btn-soft btn-sm self-start" onClick={() => setExtending([row])} aria-label={`Extend the deadline for ${row.name}, ${row.title}`}>
          <CalendarClock aria-hidden="true" />Extend deadline
        </button>
      )}
      {view === 'confirmed' && faculty && (
        <button type="button" className="btn btn-soft btn-sm self-start" onClick={() => undo(row)} aria-label={`Undo ${row.title} for ${row.name}`}><Undo2 aria-hidden="true" />Undo, take back XP</button>
      )}
    </li>
  );

  /** The open group's buttons: its problem, and deciding the page you can see. */
  const groupActions = (g) => {
    const clean = loading ? 0 : order.filter((row) => !copied(row)).length;
    return (
      <div className="tm-actions">
        {faculty && group === 'problem' && (
          <button type="button" className="btn btn-soft btn-sm" onClick={() => setProblem(g.key)}>Problem and who has not sent</button>
        )}
        {bulk && clean > 0 && (
          <button type="button" className="btn btn-primary btn-sm clay" disabled={busy} onClick={() => confirmAll(order)}>
            <Check aria-hidden="true" />{faculty ? `${late ? 'Approve' : 'Confirm'} these ${clean}` : `Send these ${clean} to faculty`}
          </button>
        )}
      </div>
    );
  };
  const word = GROUPS.find(([id]) => id === group)?.[2];
  const groupNote = (g) => [plural(g.count, word), group === 'problem' && g.topic, g.flagged && `${g.flagged} with the same file`].filter(Boolean).join(' · ');
  const empty = shown && (groups ? !groups.length : !shown.total);
  const cards = shown && !(groups && shown.open === null) && (
    <div className={loading ? 'cd-loading' : ''} aria-busy={Boolean(loading)}>
      <ul className="cd-grid">{order.map(card)}</ul>
      <Pager page={shown.page} pages={shown.pages} total={shown.total} size={shown.size} onPage={turn} />
    </div>
  );

  return (
    <>
      <div className="chips-row" role="group" aria-label="Which screenshots" ref={top}>
        {(late ? LATE_VIEWS : faculty ? FACULTY_VIEWS : LEAD_VIEWS).map(([id, label]) => (
          <button key={id} type="button" className="fchip" aria-pressed={view === id} onClick={() => { setError(''); restart(); setView(id); }}>
            {label}{data && <b>{data.counts[id]}</b>}
          </button>
        ))}
      </div>
      <Filters data={data} filter={filter} onFilter={(next) => { restart(); setFilter(next); }} group={group} onGroup={(id) => { restart(); setGroup(id); }} faculty={faculty} />
      <ErrorNote>{error}</ErrorNote>
      {!shown && !error && <div className="splash" role="status"><span className="spinner" aria-hidden="true" /><span className="sr-only">Loading</span></div>}
      {empty && <p className="ex-note">{filter === NO_FILTER ? (late ? LATE_EMPTY : EMPTY)[view] : 'Nothing matches these filters.'}</p>}
      {extendable && (
        <div className="tm-box cd-extend">
          <label className="check">
            <input type="checkbox" checked={tickedRows.length === shown.items.length}
              onChange={(e) => setTicked(new Set(e.target.checked ? shown.items.map(keyOf) : []))} />
            Tick all {shown.items.length}{shown.pages > 1 ? ' on this page' : ''}
          </label>
          <button type="button" className="btn btn-primary btn-sm clay" disabled={!tickedRows.length} onClick={() => setExtending(tickedRows)}>
            <CalendarClock aria-hidden="true" />Extend deadline for {tickedRows.length} ticked
          </button>
        </div>
      )}
      {!groups && !empty && bulk && filter.check === 'pass' && !loading && order.some((row) => !copied(row)) && (
        <div className="tm-box cd-extend">
          <span className="ex-note">These passed every test. Any with the same file or code as someone else are left for you to look at.</span>
          <button type="button" className="btn btn-primary btn-sm clay" disabled={busy} onClick={() => confirmAll(order)}>
            <Check aria-hidden="true" />{faculty ? `${late ? 'Approve' : 'Confirm'} these ${order.filter((row) => !copied(row)).length}` : `Send these ${order.filter((row) => !copied(row)).length} to faculty`}
          </button>
        </div>
      )}
      {!groups && !empty && cards}
      {groups && groups.length > 0 && (
        <div className="cd-groups">
          {groups.map((g, i) => (
            <TopicFold key={g.key} id={`rv-${i}`} title={groupTitle(group, g)} note={groupNote(g)} open={shown.open === g.key}
              onToggle={() => { setPage(1); setTicked(new Set()); setFold(shown.open === g.key ? null : g.key); }} actions={groupActions(g)}>
              {cards}
            </TopicFold>
          ))}
        </div>
      )}
      {viewRow && (
        <Viewer row={viewRow} base={pictures} read={faculty} place={{ at: at + 1, of: order.length, previous: neighbour(at - 1), next: neighbour(at + 1) }}
          onMove={move} onClose={() => setViewing(null)}
          onConfirm={open && !busy ? () => confirm(viewRow, nextAfter(viewRow)) : null}
          onBack={open && !busy && view !== 'rejected' ? () => { setViewing(null); setReturning({ row: viewRow, then: nextAfter(viewRow) }); } : null}>
          {open && decisions(viewRow, true)}
        </Viewer>
      )}
      {extending && (
        <ExtendSheet items={extending} onClose={() => setExtending(null)} onDone={(message) => {
          setExtending(null);
          setTicked(new Set());
          toast(message);
          again();
        }} />
      )}
      {returning && (
        <SendBack row={returning.row} onClose={() => setReturning(null)}
          onSend={(reason) => decide(returning.row, false, reason, returning.then)} />
      )}
      {problem && <ProblemSheet problemId={problem} topics={data?.topics ?? []} onClose={() => setProblem(null)} onChanged={again} />}
    </>
  );
}
