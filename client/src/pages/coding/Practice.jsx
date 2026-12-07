// A student's coding problems: what is assigned, what is solved, and the XP it earned.
// A team lead also has tabs for their team and for checking its screenshots.
import { BookOpen, Check, Code, Image, Link2, Play, RefreshCw, Star } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { EmptyState, PageHeader } from '../../components/Page.jsx';
import { ErrorNote, plural, useToast } from '../../components/ui.jsx';
import { pressMain } from '../../lib/pressMain.js';
import { shortDay, Tag } from '../teams/parts.jsx';
import { Connect } from './Connect.jsx';
import { OpenLink, StatusTag } from './parts.jsx';
import { Review } from './Review.jsx';
import { canSolve, nextUp } from './solve.js';
import { ReadSheet, SentSheet, SolveSheet } from './StudentSheets.jsx';
import { TeamCoding } from './TeamCoding.jsx';
import { TopicFold } from './TopicFold.jsx';

const CHIPS = [['todo', 'To solve'], ['waiting', 'Waiting'], ['solved', 'Solved'], ['all', 'All']];
const groupOf = (item) => (item.status === 'solved' ? 'solved' : item.status === 'waiting' ? 'waiting' : 'todo');

function Problem({ item, onShow }) {
  // Screenshots are no longer taken: a problem without tests waits until faculty add some.
  const closed = !item.auto && !item.codeCheck && item.status !== 'solved' && item.status !== 'waiting';
  return (
    <div className="tm-line cd-mine" data-tap onClick={pressMain}>
      <Code aria-hidden="true" />
      <div>
        <strong>{item.title}</strong>
        <small>
          {item.written ? 'Written by your faculty' : item.platform} · from {item.from}{item.fromLead && item.from !== 'you' ? ' (lead)' : ''}
          {item.due && item.status !== 'solved' ? ` · due ${shortDay(item.due)}` : ''}
        </small>
        {item.status === 'rejected' && item.reason && <small className="tm-blocked">{item.result ? 'Last try' : 'Sent back'}: {item.reason}</small>}
      </div>
      <div className="tm-flags">
        {item.isNew && <Tag kind="info">New</Tag>}
        {item.overdue && <Tag kind="bad">Overdue</Tag>}
        {item.status === 'solved' && item.late && <Tag kind="warn">Late</Tag>}
        {item.status === 'solved' && <Tag kind="good" icon={Check}>Completed</Tag>}
        {item.status === 'rejected' && item.result ? <Tag kind="warn">Try again</Tag> : (item.status === 'waiting' || item.status === 'rejected') && <StatusTag status={item.status} stage={item.stage} />}
        {item.status === 'open' && !closed && <Tag icon={Star}>{item.xp} XP when {item.auto ? 'solved' : 'every test passes'}</Tag>}
        {closed && <Tag>Not open for submitting yet</Tag>}
        {item.status === 'solved' && item.earned > 0 && <Tag kind="info" icon={Star}>+{item.earned} XP</Tag>}
        {item.status === 'solved' && item.auto && !item.earned && <Tag>Solved before it was added, no XP</Tag>}
      </div>
      <div className="tm-actions">
        {item.description && <button type="button" className="btn btn-soft btn-sm" data-main onClick={() => onShow('read', item)} aria-label={`Read ${item.title}`}><BookOpen aria-hidden="true" />Read</button>}
        <OpenLink item={item} main={!item.description} />
        {canSolve(item) && <button type="button" className="btn btn-primary btn-sm clay" onClick={() => onShow('solve', item)} aria-label={`Solve ${item.title}`}><Play aria-hidden="true" />Solve</button>}
        {!item.auto && item.status === 'waiting' && <button type="button" className="btn btn-soft btn-sm" onClick={() => onShow('sent', item)} aria-label={`See what I sent for ${item.title}`}><Image aria-hidden="true" />See what I sent</button>}
      </div>
    </div>
  );
}

/**
 * The student's problems under their topics, oldest topic first and those with none last. A topic's
 * count and badge are over everything the student has in it, whichever rows are being shown.
 */
function byTopic(items, shown) {
  const topics = new Map();
  for (const item of items) {
    const key = item.topicId ?? 0;
    if (!topics.has(key)) topics.set(key, { id: key, name: item.topic, all: [] });
    topics.get(key).all.push(item);
  }
  return [...topics.values()]
    .sort((a, b) => (a.id || Infinity) - (b.id || Infinity))
    .map((topic) => ({ ...topic, rows: shown.filter((item) => (item.topicId ?? 0) === topic.id) }))
    .filter((topic) => topic.rows.length);
}

/** The topic to start on: one with something new, else the first not finished, else the first. */
const startOn = (topics) => (topics.find((t) => t.all.some((item) => item.isNew)) ?? topics.find((t) => t.all.some((item) => item.status !== 'solved')) ?? topics[0])?.id;

/** One topic open at a time. `fold` is the chosen one (null for all closed); a hidden choice falls back. */
function Topics({ topics, fold, onFold, onShow }) {
  const opened = fold === null ? null : topics.some((t) => t.id === fold) ? fold : startOn(topics);
  return topics.map((topic) => {
    const done = topic.all.filter((item) => item.status === 'solved').length;
    const fresh = topic.all.filter((item) => item.isNew).length;
    const badge = done === topic.all.length ? <Tag kind="good" icon={Check}>Completed</Tag> : fresh > 0 ? <Tag kind="info">{fresh} new</Tag> : null;
    return (
      <TopicFold key={topic.id} id={`mine-${topic.id}`} title={topic.name ?? 'No topic'} note={`${done} of ${topic.all.length} done`} badge={badge}
        open={opened === topic.id} onToggle={() => onFold(opened === topic.id ? null : topic.id)}>
        {topic.rows.map((item) => <Problem key={item.id} item={item} onShow={onShow} />)}
      </TopicFold>
    );
  });
}

export function Practice() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('mine');
  const [chip, setChip] = useState('all');
  const [fold, setFold] = useState(undefined);
  const [connecting, setConnecting] = useState(false);
  const [panel, setPanel] = useState(null); // { kind: 'read' | 'upload' | 'sent', item }
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => api('/practice').then(setData).catch((err) => setError(err.message)), []);
  useEffect(() => {
    load();
  }, [load]);

  // The topic to open is decided once, when the list arrives, so sending something never swaps it.
  useEffect(() => {
    if (data?.items.some((item) => item.topicId)) setFold((now) => (now === undefined ? startOn(byTopic(data.items, data.items)) : now));
  }, [data]);

  const check = async () => {
    setChecking(true);
    setError('');
    try {
      const next = await api('/practice/check', { method: 'POST' });
      setData(next);
      toast(next.newlyEarned ? `Checked: ${plural(next.newlyEarned, 'new solve')}, +${next.newlyEarned * next.xpEach} XP`
        : next.newlyLate ? `Checked: ${plural(next.newlyLate, 'late solve')} waiting for your faculty` : 'Checked: nothing new yet');
    } catch (err) {
      setError(err.message);
    }
    setChecking(false);
  };

  const disconnect = async () => {
    if (!window.confirm('Disconnect your Codeforces name? XP already earned stays.')) return;
    try {
      setData(await api('/practice/handle', { method: 'DELETE' }));
    } catch (err) {
      setError(err.message);
    }
  };

  const items = data?.items ?? [];
  const counts = Object.fromEntries(CHIPS.map(([id]) => [id, id === 'all' ? items.length : items.filter((item) => groupOf(item) === id).length]));
  const shown = items.filter((item) => chip === 'all' || groupOf(item) === chip);
  const handle = data?.handle;
  const team = data?.team;
  const view = team ? tab : 'mine';
  const show = (kind, item) => setPanel({ kind, item });
  const close = () => setPanel(null);
  const upNext = panel?.kind === 'solve' ? nextUp(items, panel.item) : null;

  return (
    <>
      <PageHeader
        eyebrow={!data ? 'Practice' : view === 'mine' ? `${counts.solved} of ${plural(items.length, 'problem')} solved · ${data.xpEarned} XP from coding` : `${team.name} · you are the lead`}
        title="Coding"
        action={view === 'mine' && handle?.verified ? (
          <button type="button" className="btn btn-soft btn-sm" onClick={check} disabled={checking}><RefreshCw aria-hidden="true" />{checking ? 'Checking…' : 'Check Codeforces now'}</button>
        ) : null}
      />
      <ErrorNote>{error}</ErrorNote>
      {!data && !error && <div className="splash" role="status"><span className="spinner" aria-hidden="true" /><span className="sr-only">Loading</span></div>}
      {team && (
        <div className="tabs neu-in cd-tabs" role="tablist" aria-label="Coding">
          <button type="button" role="tab" aria-selected={view === 'mine'} onClick={() => setTab('mine')}><span className="cd-long">My problems</span><span className="cd-short">Mine</span></button>
          <button type="button" role="tab" aria-selected={view === 'team'} onClick={() => setTab('team')}><span className="cd-long">My team</span><span className="cd-short">Team</span></button>
          <button type="button" role="tab" aria-selected={view === 'shots'} onClick={() => setTab('shots')}>Screenshots{team.toCheck > 0 ? ` · ${team.toCheck}` : ''}</button>
        </div>
      )}
      {data && view === 'mine' && (
        <>
          <div className="tm-actions">
            {handle?.verified ? (
              <>
                <Tag kind="good" icon={Check}>Codeforces: {handle.name} · verified</Tag>
                <button type="button" className="btn btn-soft btn-sm" onClick={disconnect}>Disconnect</button>
              </>
            ) : (
              <button type="button" className="btn btn-soft btn-sm" onClick={() => setConnecting(true)}><Link2 aria-hidden="true" />{handle?.challenge ? 'Finish connecting Codeforces' : 'Connect Codeforces'}</button>
            )}
            {!handle?.verified && items.some((item) => item.auto) && <span className="ex-note">Connect once, and your Codeforces solves count by themselves.</span>}
          </div>
          {!items.length && <EmptyState icon={Code} title="Nothing assigned yet">Problems your faculty or team lead assign to you show here.</EmptyState>}
          {items.length > 0 && (
            <>
              <div className="chips-row" role="group" aria-label="Which problems">
                {CHIPS.map(([id, label]) => <button key={id} type="button" className="fchip" aria-pressed={chip === id} onClick={() => setChip(id)}>{label}<b>{counts[id]}</b></button>)}
              </div>
              {items.some((item) => item.topicId) ? <Topics topics={byTopic(items, shown)} fold={fold} onFold={setFold} onShow={show} /> : shown.length > 0 && (
                // With no topics at all, the list is simply what was assigned.
                <section className="panel clay tm-panel" aria-labelledby="mine-heading">
                  <h2 id="mine-heading">Assigned to you</h2>
                  {shown.map((item) => <Problem key={item.id} item={item} onShow={show} />)}
                </section>
              )}
              {!shown.length && <p className="ex-note">Nothing here.</p>}
            </>
          )}
        </>
      )}
      {view === 'team' && <TeamCoding team={team} onSaved={setData} onError={setError} />}
      {view === 'shots' && (
        <>
          <Review onChanged={load} />
          <p className="ex-note">You check problems a lead assigned, then your faculty confirm them. Problems your faculty assigned go straight to faculty.</p>
        </>
      )}
      {connecting && data && <Connect handle={data.handle} onClose={() => setConnecting(false)} onSaved={setData} />}
      {panel?.kind === 'read' && <ReadSheet item={panel.item} onClose={close} onSolve={() => show('solve', panel.item)} />}
      {panel?.kind === 'solve' && <SolveSheet key={panel.item.id} item={panel.item} onClose={close} onJudged={setData} onNext={upNext ? () => show('solve', upNext) : undefined} />}
      {panel?.kind === 'sent' && <SentSheet item={panel.item} onClose={close} />}
    </>
  );
}
