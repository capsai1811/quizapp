// Faculty: the problem list by topic, who has each problem, the results of what students send, and late work.
import { ArrowRightLeft, CalendarClock, Code, FolderPlus, Pencil, Plus, Trash2, Upload, UserPlus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { RowMenu } from '../../components/Menu.jsx';
import { EmptyState, PageHeader } from '../../components/Page.jsx';
import { ErrorNote, plural, useToast } from '../../components/ui.jsx';
import { pressMain } from '../../lib/pressMain.js';
import { Bar, shortDay, Tag } from '../teams/parts.jsx';
import { siteLine } from './parts.jsx';
import { AddProblem, AssignProblem, MoveProblem, ProblemSheet, TopicDeadline, TopicName } from './ProblemSheets.jsx';
import { ProblemUpload } from './ProblemUpload.jsx';
import { Review } from './Review.jsx';
import { TopicFold } from './TopicFold.jsx';

function ProblemRow({ problem, canMove, onOpen, onAssign, onMove }) {
  const when = problem.due ? ` · due ${shortDay(problem.due)}` : problem.datesVary ? ' · dates vary' : '';
  return (
    <div className="tm-line cd-problem" data-tap onClick={pressMain}>
      <Code aria-hidden="true" />
      <div>
        <button type="button" className="tm-link" data-main onClick={() => onOpen(problem.id)}>{problem.title}</button>
        <small>{siteLine(problem)}{problem.assignedTo ? ` · ${problem.assignedTo}` : ''}</small>
      </div>
      <div className="tm-person">
        <Bar done={problem.solved} total={problem.assigned} label={`${problem.title}: solved`} />
        <small>{problem.assigned ? `${problem.solved} of ${problem.assigned} solved${when}` : 'Not assigned'}</small>
        {problem.overdue > 0 && <Tag kind="bad">{problem.overdue} overdue</Tag>}
      </div>
      <button type="button" className="btn btn-soft btn-sm" onClick={() => onAssign(problem)} aria-label={`Assign ${problem.title}`}><UserPlus aria-hidden="true" />Assign</button>
      <RowMenu label={`More for ${problem.title}`} items={[
        canMove && { text: 'Move to topic', icon: ArrowRightLeft, onSelect: () => onMove(problem) },
        problem.assigned > 0 && { text: 'Change deadline', icon: CalendarClock, onSelect: () => onOpen(problem.id) },
        { text: 'Open', icon: Code, onSelect: () => onOpen(problem.id) },
      ]} />
    </div>
  );
}

function summary(problems) {
  if (!problems.length) return 'No problems yet';
  const assigned = problems.reduce((sum, p) => sum + p.assigned, 0);
  const solved = problems.reduce((sum, p) => sum + p.solved, 0);
  return `${plural(problems.length, 'problem')} · ${assigned ? `${solved} of ${assigned} solved` : 'not assigned yet'}`;
}

export function CodingPage() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('problems');
  const [adding, setAdding] = useState(null); // { topic } while the form is open
  const [uploading, setUploading] = useState(null); // { topic }
  const [naming, setNaming] = useState(null); // { topic: null for a new one }
  const [dating, setDating] = useState(null); // the topic whose deadline is being set
  const [assigning, setAssigning] = useState(null); // { problem } or { topic }
  const [open, setOpen] = useState(null);
  const [moving, setMoving] = useState(null);
  // The one open topic: undefined until chosen (the first), null for all closed, 0 for "No topic".
  const [fold, setFold] = useState(undefined);
  const [error, setError] = useState('');

  const load = useCallback(() => api('/coding').then(setData).catch((err) => setError(err.message)), []);
  useEffect(() => {
    load();
  }, [load]);

  const removeTopic = async (topic, count) => {
    if (!window.confirm(`Delete the topic ${topic.name}? ${count ? `Its ${plural(count, 'problem')} stay, with no topic.` : 'It has no problems.'}`)) return;
    setError('');
    try {
      await api(`/coding/topics/${topic.id}`, { method: 'DELETE' });
      toast(`Deleted the topic ${topic.name}`);
    } catch (err) {
      setError(err.message);
    }
    load();
  };

  const topics = data?.topics ?? [];
  const rows = (problems) => problems.map((problem) => (
    <ProblemRow key={problem.id} problem={problem} canMove={topics.length > 0} onOpen={setOpen} onAssign={(p) => setAssigning({ problem: p })} onMove={setMoving} />
  ));
  const loose = data?.problems.filter((p) => !p.topicId) ?? [];
  const shownIds = [...topics.map((t) => t.id), ...(loose.length ? [0] : [])];
  const opened = fold === null ? null : shownIds.includes(fold) ? fold : shownIds[0];
  const toggle = (id) => setFold(opened === id ? null : id);

  return (
    <>
      <PageHeader
        eyebrow={data ? `${plural(data.problems.length, 'problem')} · ${data.toCheck} waiting for you` : 'Faculty'}
        title="Coding"
        action={(
          <div className="tm-actions">
            <button type="button" className="btn btn-soft btn-sm" onClick={() => setUploading({ topic: '' })} disabled={!data}><Upload aria-hidden="true" />Upload problems</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => setNaming({ topic: null })}><FolderPlus aria-hidden="true" />New topic</button>
            <button type="button" className="btn btn-primary btn-sm clay" onClick={() => setAdding({ topic: '' })} disabled={!data}><Plus aria-hidden="true" />Add problem</button>
          </div>
        )}
      />
      <ErrorNote>{error}</ErrorNote>
      {!data && !error && <div className="splash" role="status"><span className="spinner" aria-hidden="true" /><span className="sr-only">Loading</span></div>}
      {data && (
        <div className="tabs neu-in cd-tabs" role="tablist" aria-label="Coding">
          <button type="button" role="tab" aria-selected={tab === 'problems'} onClick={() => setTab('problems')}>Problems</button>
          <button type="button" role="tab" aria-selected={tab === 'shots'} onClick={() => setTab('shots')}>Results{data.toCheck > 0 ? ` · ${data.toCheck}` : ''}</button>
          <button type="button" role="tab" aria-selected={tab === 'late'} onClick={() => setTab('late')}>Late work{data.late > 0 ? ` · ${data.late}` : ''}</button>
        </div>
      )}
      {tab === 'shots' && <Review key="shots" faculty onChanged={load} />}
      {tab === 'late' && <Review key="late" faculty late onChanged={load} />}
      {tab === 'problems' && data && !data.problems.length && !topics.length && (
        <EmptyState icon={Code} title="No problems yet">Add a link from Codeforces, LeetCode or another site, or write your own problem, then assign it.</EmptyState>
      )}
      {tab === 'problems' && data && topics.map((topic) => {
        const own = data.problems.filter((p) => p.topicId === topic.id);
        return (
          <TopicFold key={topic.id} id={`topic-${topic.id}`} title={topic.name} note={summary(own)} open={opened === topic.id} onToggle={() => toggle(topic.id)}
            actions={(
              <div className="tm-actions">
                <button type="button" className="btn btn-soft btn-sm" onClick={() => setUploading({ topic: String(topic.id) })} aria-label={`Upload problems to ${topic.name}`}><Upload aria-hidden="true" />Upload</button>
                <button type="button" className="btn btn-soft btn-sm" onClick={() => setAdding({ topic: String(topic.id) })} aria-label={`Add a problem to ${topic.name}`}><Plus aria-hidden="true" />Add</button>
                <button type="button" className="btn btn-soft btn-sm" onClick={() => setAssigning({ topic })} disabled={!own.length} aria-label={`Assign all of ${topic.name}`}><UserPlus aria-hidden="true" />Assign all</button>
                <RowMenu label={`More for the topic ${topic.name}`} items={[
                  own.some((p) => p.assigned) && { text: 'Change deadline', icon: CalendarClock, onSelect: () => setDating(topic) },
                  { text: 'Rename', icon: Pencil, onSelect: () => setNaming({ topic }) },
                  { text: 'Delete topic', icon: Trash2, danger: true, onSelect: () => removeTopic(topic, own.length) },
                ]} />
              </div>
            )}
          >
            {rows(own)}
          </TopicFold>
        );
      })}
      {tab === 'problems' && data && loose.length > 0 && (topics.length ? (
        <TopicFold id="topic-none" title="No topic" note={summary(loose)} open={opened === 0} onToggle={() => toggle(0)}>{rows(loose)}</TopicFold>
      ) : (
        <section className="panel clay tm-panel" aria-labelledby="problems-heading">
          <h2 id="problems-heading">Your problems</h2>
          {rows(loose)}
        </section>
      ))}
      {adding && (
        <AddProblem topics={topics} topic={adding.topic} onClose={() => setAdding(null)} onAdded={(problem) => {
          setAdding(null);
          setFold(problem.topicId ?? 0);
          toast(`Added ${problem.title}${problem.given ? ` and gave it to ${plural(problem.given, 'student')}` : ''}`);
          load();
        }} />
      )}
      {uploading && <ProblemUpload topics={topics} topic={uploading.topic} onClose={() => setUploading(null)} onAdded={(topic) => { setFold(topic); load(); }} />}
      {naming && (
        <TopicName topic={naming.topic} onClose={() => setNaming(null)} onSaved={(message, saved) => {
          setNaming(null);
          setFold(saved.id);
          toast(message);
          load();
        }} />
      )}
      {dating && <TopicDeadline topic={dating} onClose={() => setDating(null)} onDone={(message) => { setDating(null); toast(message); load(); }} />}
      {assigning && <AssignProblem problem={assigning.problem} topic={assigning.topic} onClose={() => setAssigning(null)} onDone={(message) => { setAssigning(null); toast(message); load(); }} />}
      {moving && <MoveProblem problem={moving} topics={topics} onClose={() => setMoving(null)} onDone={(message, topic) => { setMoving(null); setFold(topic); toast(message); load(); }} />}
      {open && <ProblemSheet problemId={open} topics={topics} onClose={() => setOpen(null)} onChanged={load} />}
    </>
  );
}
