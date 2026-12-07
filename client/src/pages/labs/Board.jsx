// Faculty, on the projector: who is doing the lab, ranked by problems sent (never marks). It keeps up
// while the lab is open, then congratulates the winner. Hover or tap anyone for their details.
import { ArrowLeft, Flag, Flame, Maximize, Rocket, X, Zap } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../api/client.js';
import { UserAvatar } from '../../avatar/Avatar.jsx';
import { ErrorNote } from '../../components/ui.jsx';
import { at, clock, useNow } from './parts.jsx';

const EVERY_MS = 4000;
const PODIUM = [1, 0, 2]; // second, first, third from the left
const METALS = ['gold', 'silver', 'bronze'];
const COLOURS = ['#ffc93d', '#7ee0b5', '#ff8fb1', '#9fb3ff', '#f39a5b'];
const BADGES = { first: [Zap, 'First to send'], finish: [Flag, 'Finished all'], speed: [Rocket, 'Speedster'], roll: [Flame, 'On a roll'] };
const ordinal = (n) => (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');

// Six leaves on each side of the number, drawn once.
const LEAVES = [-1, 1].flatMap((side) => [0, 1, 2, 3, 4, 5].map((k) => {
  const a = ((40 + k * 21) * Math.PI) / 180;
  const x = (24 + side * 18 * Math.sin(a)).toFixed(1);
  const y = (24 + 18 * Math.cos(a)).toFixed(1);
  return <ellipse key={`${side}${k}`} cx={x} cy={y} rx="2.1" ry="4.6" transform={`rotate(${-side * (25 + k * 20) + 130 * side} ${x} ${y})`} />;
}));

function Laurel({ place, size = 40 }) {
  return (
    <svg className={`lb-laurel ${METALS[place - 1] ?? 'rest'}`} width={size} height={size} viewBox="0 0 48 48" role="img" aria-label={`Place ${place}`}>
      <g>{LEAVES}</g>
      <text x="24" y="28.5" textAnchor="middle">{place}<tspan dy="-6" fontSize="6">{ordinal(place)}</tspan></text>
    </svg>
  );
}

function Coins({ badges }) {
  return badges.map((id) => {
    const [Icon, name] = BADGES[id];
    return <span key={id} className="lb-coin" title={name}><span><Icon aria-hidden="true" /></span></span>;
  });
}

function Dots({ sent, of }) {
  return <span className="lb-dots" aria-label={`${sent} of ${of} sent`}>{Array.from({ length: of }, (_, i) => <i key={i} className={i < sent ? 'on' : ''} />)}</span>;
}

const nowText = (s) => {
  if (!s.sent) return 'Not started yet';
  const next = s.steps.findIndex((step) => step !== 'sent');
  return next < 0 ? 'Finished all problems' : `Working on P${next + 1}`;
};

/** The details shown on hover or focus. */
function Tip({ s, place }) {
  return (
    <span className="lb-tip" role="tooltip">
      <b>{s.name}</b>
      <small>{s.regId} · Rank {place}</small>
      <span className="lb-chips">{s.steps.map((step, i) => <i key={i} className={step}>P{i + 1}</i>)}</span>
      <small>{s.sent} of {s.steps.length} sent · {s.lastAt ? `Last sent ${at(s.lastAt)}` : 'Nothing sent yet'}</small>
      <em>{nowText(s)}</em>
      {s.badges.length > 0 && <span className="lb-tipbadges"><Coins badges={s.badges} />{s.badges.map((id) => BADGES[id][1]).join(', ')}</span>}
    </span>
  );
}

function Confetti() {
  const bits = useMemo(() => Array.from({ length: 30 }, (_, i) => ({
    left: `${(i * 37) % 100}%`, animationDelay: `${(i % 9) * 0.45}s`, animationDuration: `${4 + (i % 4)}s`, background: COLOURS[i % COLOURS.length],
  })), []);
  return <div className="lb-confetti" aria-hidden="true">{bits.map((style, i) => <span key={i} style={style} />)}</div>;
}

function FullBoard({ board, onClose }) {
  useEffect(() => {
    const press = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [onClose]);
  return (
    <section className="lb-full" role="dialog" aria-label="Full live board">
      <button type="button" className="lb-close" onClick={onClose} autoFocus><X aria-hidden="true" />Close</button>
      <h2>Full live board · all {board.students.length} students</h2>
      <div className="lb-full-scroll">
        <table>
          <thead><tr><th>Place</th><th>Student</th><th>Sent</th><th>Now</th><th>Badges</th><th>Last</th></tr></thead>
          <tbody>
            {board.students.map((s, i) => (
              <tr key={s.id}>
                <td><Laurel place={i + 1} size={30} /></td>
                <td>{s.name}<small>{s.regId}</small></td>
                <td><Dots sent={s.sent} of={board.problems} /> {s.sent}/{board.problems}</td>
                <td>{nowText(s)}</td>
                <td><span className="lb-coins"><Coins badges={s.badges} /></span></td>
                <td>{s.lastAt ? at(s.lastAt) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function Board() {
  const { id } = useParams();
  const [board, setBoard] = useState(null);
  const [readAt, setReadAt] = useState(0);
  const [error, setError] = useState('');
  const [full, setFull] = useState(false);
  const [cheered, setCheered] = useState(false);
  const load = useCallback(() => api(`/labs/${id}/board`).then((data) => { setBoard(data); setReadAt(Date.now()); setError(''); }).catch((err) => setError(err.message)), [id]);
  useEffect(() => {
    load();
  }, [load]);
  // Only while the lab is open; after it closes the board stays as it ended.
  useEffect(() => {
    if (board?.state === 'closed') return undefined;
    const timer = setInterval(load, EVERY_MS);
    return () => clearInterval(timer);
  }, [board?.state, load]);
  const now = useNow(board?.now, readAt);
  const closeFull = useCallback(() => setFull(false), []);

  if (!board) return <main className="lb-board"><ErrorNote>{error}</ErrorNote></main>;
  const left = new Date(board.closesAt).getTime() - now;
  const closed = board.state === 'closed' || (board.state === 'open' && left <= 0);
  const done = board.students.filter((s) => s.sent >= board.problems).length;
  const started = board.students.filter((s) => s.sent > 0).length;
  const top = board.students.slice(0, 3).filter((s) => s.sent > 0);
  const fresh = new Set(board.feed.slice(0, 3).map((f) => f.name));
  const news = [...board.feed.slice(0, 6).map((f) => `${f.name} sent P${f.problem}`), `${done} finished`, `${started - done} working`, `${board.students.length - started} not started`];
  const fullScreen = () => document.documentElement.requestFullscreen?.().catch(() => {});

  return (
    <main className="lb-board">
      <Confetti />
      <header className="lb-board-top">
        <Link to={`/faculty/labs/${board.id}`} className="lb-board-back" aria-label="Back to the lab"><ArrowLeft aria-hidden="true" /></Link>
        <div className="lb-board-title"><h1>{board.title}</h1><small>Year {board.year} · {board.problems} problems · {closed ? 'Final' : error ? 'Reconnecting…' : <span className="lb-live">Live</span>}</small></div>
        <div className="lb-clock" role="timer" aria-live="off">
          {board.state === 'upcoming' ? <><b>Soon</b><span>not open yet</span></> : closed ? <><b>Done</b><span>lab closed</span></> : <><b>{clock(left)}</b><span>left</span></>}
        </div>
        <button type="button" className="lb-board-back" onClick={fullScreen} aria-label="Full screen"><Maximize aria-hidden="true" /></button>
      </header>
      <div className="lb-marquee" aria-hidden="true"><span>{news.join('  ·  ')}</span></div>

      <section className="lb-stage" aria-label="Top three">
        <p className="lb-toprank">— Top ranking —</p>
        <div className="lb-podium">
          {PODIUM.map((place) => {
            const s = top[place];
            if (!s) return <div key={place} className={`lb-card p${place + 1} vacant`}><Laurel place={place + 1} size={46} /><span className="lb-face vacant" /><b>—</b></div>;
            return (
              <div key={place} className={`lb-card p${place + 1}`} tabIndex={0}>
                <Laurel place={place + 1} size={46} />
                <UserAvatar user={s} className="lb-face" />
                <b>{s.name}</b>
                <span className="lb-sent">{s.sent} of {board.problems} sent</span>
                <span className="lb-coins"><Coins badges={s.badges} /></span>
                <Tip s={s} place={place + 1} />
              </div>
            );
          })}
        </div>
        <div className="lb-glowline" />
      </section>

      <aside className="lb-side">
        <div className="lb-box">
          <h2>Just now</h2>
          <ul className="lb-feed" aria-live="polite">
            {board.feed.slice(0, 4).map((f) => <li key={`${f.name}-${f.at}-${f.problem}`}><UserAvatar user={f} className="lb-mini" /><span><b>{f.name}</b> sent problem {f.problem}</span></li>)}
            {!board.feed.length && <li>Nothing yet. The first one to send shows here.</li>}
          </ul>
        </div>
        <div className="lb-box lb-everyone">
          <h2>Everyone · hover a name</h2>
          <ul className="lb-tiles">
            {board.students.map((s, i) => (
              <li key={s.id} tabIndex={0} className={`${s.sent >= board.problems ? 'done' : s.sent ? '' : 'none'}${fresh.has(s.name) ? ' fresh' : ''}`}>
                <span className="lb-tile-name"><span>{s.name.split(' ')[0]}</span><span className="lb-coins"><Coins badges={s.badges} /></span></span>
                <Dots sent={s.sent} of={board.problems} />
                <Tip s={s} place={i + 1} />
              </li>
            ))}
          </ul>
        </div>
      </aside>

      <footer className="lb-board-foot">
        <button type="button" className="lb-full-open" onClick={() => setFull(true)}>Show full live board</button>
        <span>Ranked by problems sent, then by who sent first. Marks are not shown.</span>
      </footer>

      {full && <FullBoard board={board} onClose={closeFull} />}
      {closed && top[0] && !cheered && !full && (
        <div className="lb-cheer" role="dialog" aria-label="Congratulations">
          <div className="lb-cheer-box">
            <h2>Congratulations!</h2>
            <div className="lb-champ">
              <svg className="lb-crown" viewBox="0 0 64 40" aria-hidden="true"><path d="M4 36 8 8l14 14L32 2l10 20L56 8l4 28z" /><circle cx="8" cy="8" r="4" /><circle cx="32" cy="3" r="4" /><circle cx="56" cy="8" r="4" /></svg>
              <UserAvatar user={top[0]} className="lb-face huge" />
            </div>
            <div className="lb-ribbon"><span className="lb-diamond"><Laurel place={1} size={62} /></span></div>
            <strong>{top[0].name}</strong>
            <span className="lb-sent">{top[0].sent >= board.problems ? `Finished all ${board.problems} first` : `${top[0].sent} of ${board.problems} sent`}{top[0].lastAt ? ` · ${at(top[0].lastAt)}` : ''}</span>
            <span className="lb-coins big"><Coins badges={top[0].badges} /></span>
            <div className="lb-runners">{top.slice(1).map((s, i) => <span key={s.id}><Laurel place={i + 2} size={34} />{s.name}</span>)}</div>
            <button type="button" className="lb-full-open wide" onClick={() => { setCheered(true); setFull(true); }} autoFocus>See the full board</button>
            <button type="button" className="lb-close" onClick={() => setCheered(true)}><X aria-hidden="true" />Close</button>
          </div>
        </div>
      )}
    </main>
  );
}
