// Faculty: add a problem, assign it, and look at who has it.
import { CalendarClock, Plus, Send, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { Sheet, SheetActions } from '../../components/Sheet.jsx';
import { ErrorNote, Field, plural } from '../../components/ui.jsx';
import { sectionLabel, useSections } from '../classes/sections.js';
import { StudentPicker } from '../quizzes/StudentPicker.jsx';
import { Tag } from '../teams/parts.jsx';
import { OpenLink, siteLine } from './parts.jsx';
import { ProblemStatus } from './ProblemStatus.jsx';
import { filledTests, TestCases } from './TestCases.jsx';
import { TopicChoice, topicBody } from './TopicChoice.jsx';

/** A hint while typing; the server decides what the link really is. */
const looksCodeforces = (url) => /^(https?:\/\/)?(www\.|mirror\.|m[123]\.)?codeforces\.com\/(problemset\/problem|contest|gym)\//i.test(url.trim());

/** Names a new topic, or renames one. */
export function TopicName({ topic, onClose, onSaved }) {
  const [name, setName] = useState(topic?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async (event) => {
    event.preventDefault();
    if (!name.trim()) return setError('Give the topic a name');
    setBusy(true);
    setError('');
    try {
      const saved = await api(topic ? `/coding/topics/${topic.id}` : '/coding/topics', { method: topic ? 'PATCH' : 'POST', body: { name } });
      onSaved(topic ? `Renamed to ${saved.name}` : `Made the topic ${saved.name}`, saved);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
    return undefined;
  };

  return (
    <Sheet title={topic ? 'Rename topic' : 'New topic'} onClose={onClose} busy={busy}>
      <form className="form" onSubmit={save} noValidate>
        <Field label="Topic name"><input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="If statement" autoFocus /></Field>
        <ErrorNote>{error}</ErrorNote>
        <SheetActions onCancel={onClose} busy={busy}>
          <button type="submit" className="btn btn-primary clay" disabled={busy}>{topic ? 'Save' : 'Create topic'}</button>
        </SheetActions>
      </form>
    </Sheet>
  );
}

/** Moves one problem to another topic, or to none. */
export function MoveProblem({ problem, topics, onClose, onDone }) {
  const [topicId, setTopicId] = useState(String(problem.topicId ?? ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const moved = await api(`/coding/problems/${problem.id}`, { method: 'PATCH', body: { title: problem.title, topicId: topicId || null } });
      onDone(`Moved ${moved.title} to ${moved.topic ?? 'No topic'}`, moved.topicId ?? 0);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Sheet title={`Move ${problem.title}`} onClose={onClose} busy={busy}>
      <form className="form" onSubmit={save} noValidate>
        <Field label="Topic">
          <select value={topicId} onChange={(e) => setTopicId(e.target.value)}>
            <option value="">No topic</option>
            {topics.map((topic) => <option key={topic.id} value={topic.id}>{topic.name}</option>)}
          </select>
        </Field>
        <p className="ex-note">Students keep it and see it under the new topic.</p>
        <ErrorNote>{error}</ErrorNote>
        <SheetActions onCancel={onClose} busy={busy}>
          <button type="submit" className="btn btn-primary clay" disabled={busy || topicId === String(problem.topicId ?? '')}>Move</button>
        </SheetActions>
      </form>
    </Sheet>
  );
}

export function AddProblem({ topics, topic = '', onClose, onAdded }) {
  const [kind, setKind] = useState('link');
  const [topicId, setTopicId] = useState(topic);
  const [give, setGive] = useState(true);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [tests, setTests] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const own = kind === 'own';

  const save = async (event) => {
    event.preventDefault();
    if (!own && !url.trim()) return setError('Paste the problem’s link');
    if (own && !title.trim()) return setError('Give it a title');
    if (own && !text.trim()) return setError('Write the problem');
    setBusy(true);
    setError('');
    try {
      const given = filledTests(tests);
      onAdded(await api('/coding/problems', { method: 'POST', body: { url: own ? '' : url, title, description: text, ...(given.length ? { tests: given } : {}), ...topicBody(topicId, give) } }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
    return undefined;
  };

  return (
    <Sheet title="Add a problem" onClose={onClose} busy={busy}>
      <form className="form" onSubmit={save} noValidate>
        <div className="tabs neu-in cd-kind" role="tablist" aria-label="Where the problem comes from">
          <button type="button" role="tab" aria-selected={!own} onClick={() => { setKind('link'); setError(''); }}>From a link</button>
          <button type="button" role="tab" aria-selected={own} onClick={() => { setKind('own'); setError(''); }}>Write my own</button>
        </div>
        <TopicChoice topics={topics} topicId={topicId} onTopic={setTopicId} give={give} onGive={setGive} />
        {!own && <Field label="Problem link"><input value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" maxLength={500} placeholder="leetcode.com/problems/two-sum" /></Field>}
        {!own && url.trim() && (
          <div className="tm-flags">
            {looksCodeforces(url) ? <Tag kind="good">Codeforces: checked automatically, 15 XP</Tag> : <Tag kind="info">Judged on its test cases, 15 XP</Tag>}
          </div>
        )}
        <Field label={own ? 'Title' : 'Title (optional)'}><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} /></Field>
        <label className="field">
          {own ? 'Problem' : 'Description (optional)'}
          <textarea className="area neu-in" value={text} onChange={(e) => setText(e.target.value)} maxLength={5000} rows={own ? 8 : 3} />
        </label>
        {own && <div className="tm-flags"><Tag kind="info">Judged on its test cases, 15 XP</Tag></div>}
        {!looksCodeforces(url) && <TestCases tests={tests} onChange={setTests} disabled={busy} />}
        <ErrorNote>{error}</ErrorNote>
        <SheetActions onCancel={onClose} busy={busy}>
          <button type="submit" className="btn btn-primary clay" disabled={busy}><Plus aria-hidden="true" />Add to my list</button>
        </SheetActions>
      </form>
    </Sheet>
  );
}

const WHO = [['everyone', 'Everyone'], ['year', 'One year'], ['section', 'One section'], ['teams', 'Teams'], ['students', 'Chosen students']];

/** One deadline for every problem of a topic, for everyone who has them. */
export function TopicDeadline({ topic, onClose, onDone }) {
  const [due, setDue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const apply = async (value) => {
    setBusy(true);
    setError('');
    try {
      await api(`/coding/topics/${topic.id}/deadline`, { method: 'POST', body: { due: value } });
      onDone(value ? `Deadline set for ${topic.name}` : `Deadline removed from ${topic.name}`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Sheet title={`Deadline for ${topic.name}`} onClose={onClose} busy={busy}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); if (due) apply(due); else setError('Choose a date'); }} noValidate>
        <Field label="Deadline"><input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
        <p className="ex-note">It replaces the deadline of every problem in this topic, for everyone who has them.</p>
        <button type="button" className="btn btn-soft btn-sm self-start" disabled={busy} onClick={() => window.confirm(`Remove the deadline from ${topic.name}?`) && apply(null)}>Remove deadline</button>
        <ErrorNote>{error}</ErrorNote>
        <SheetActions onCancel={onClose} busy={busy}>
          <button type="submit" className="btn btn-primary clay" disabled={busy}><CalendarClock aria-hidden="true" />Set deadline</button>
        </SheetActions>
      </form>
    </Sheet>
  );
}

export function AssignProblem({ problem, topic, onClose, onDone }) {
  const [to, setTo] = useState('everyone');
  const [year, setYear] = useState('');
  const [teamIds, setTeamIds] = useState(() => new Set());
  const [teams, setTeams] = useState([]);
  const [sectionId, setSectionId] = useState('');
  const sections = useSections();
  const [studentIds, setStudentIds] = useState([]);
  const [due, setDue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/teams').then((data) => setTeams(data.items)).catch((err) => setError(err.message));
  }, []);

  const save = async (event) => {
    event.preventDefault();
    if (to === 'year' && !year) return setError('Choose a year');
    if (to === 'section' && !sectionId) return setError('Choose a section');
    if (to === 'teams' && !teamIds.size) return setError('Choose at least one team');
    if (to === 'students' && !studentIds.length) return setError('Choose students');
    setBusy(true);
    setError('');
    try {
      const body = { to, due, ...(to === 'year' ? { year } : {}), ...(to === 'section' ? { sectionId } : {}), ...(to === 'teams' ? { teamIds: [...teamIds] } : {}), ...(to === 'students' ? { studentIds } : {}) };
      if (topic) {
        const result = await api(`/coding/topics/${topic.id}/assign`, { method: 'POST', body });
        onDone(result.added ? `Gave ${plural(result.problems, 'problem')} to ${plural(result.students, 'student')}` : due ? 'They already had them; the deadline is updated' : 'They already have them');
      } else {
        const result = await api(`/coding/problems/${problem.id}/assign`, { method: 'POST', body });
        onDone(result.added ? `Assigned to ${plural(result.added, 'more student')}` : due ? 'They already had it; the deadline is updated' : 'They already have it');
      }
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
    return undefined;
  };

  return (
    <Sheet title={topic ? `Assign all of ${topic.name}` : `Assign ${problem.title}`} onClose={onClose} busy={busy}>
      <form className="form" onSubmit={save} noValidate>
        <fieldset className="tm-pickers">
          <legend>Who gets it</legend>
          {WHO.filter(([id]) => id !== 'section' || sections.length).map(([id, label]) => <label key={id} className="check"><input type="radio" name="assign-to" checked={to === id} onChange={() => { setTo(id); setError(''); }} />{label}</label>)}
        </fieldset>
        {to === 'year' && (
          <Field label="Year">
            <select value={year} onChange={(e) => setYear(e.target.value)}>
              <option value="">Choose a year</option>
              {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>Year {n}</option>)}
            </select>
          </Field>
        )}
        {to === 'section' && (
          <Field label="Section">
            <select value={sectionId} onChange={(e) => setSectionId(e.target.value)}>
              <option value="">Choose a section</option>
              {sections.map((section) => <option key={section.id} value={section.id}>{sectionLabel(section)}</option>)}
            </select>
          </Field>
        )}
        {to === 'teams' && (
          <fieldset className="tm-pickers cd-teams">
            <legend>Which teams ({teamIds.size} chosen)</legend>
            {!teams.length && <p className="ex-note">There are no teams yet.</p>}
            {teams.length > 1 && (
              <label className="check">
                <input type="checkbox" checked={teamIds.size === teams.length} onChange={(e) => setTeamIds(new Set(e.target.checked ? teams.map((t) => t.id) : []))} />All teams
              </label>
            )}
            {teams.map((team) => (
              <label key={team.id} className="check">
                <input type="checkbox" checked={teamIds.has(team.id)} onChange={() => setTeamIds((now) => {
                  const next = new Set(now);
                  if (!next.delete(team.id)) next.add(team.id);
                  return next;
                })} />{team.name}
              </label>
            ))}
          </fieldset>
        )}
        {to === 'students' && <StudentPicker chosen={studentIds} onChange={setStudentIds} />}
        <Field label="Deadline (optional)"><input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
        <p className="ex-note">Students who join later do not get it by themselves. Assigning again adds only those who do not have it.</p>
        <ErrorNote>{error}</ErrorNote>
        <SheetActions onCancel={onClose} busy={busy}>
          <button type="submit" className="btn btn-primary clay" disabled={busy}><Send aria-hidden="true" />{to === 'teams' && teamIds.size ? `Assign to ${plural(teamIds.size, 'team')}` : 'Assign'}</button>
        </SheetActions>
      </form>
    </Sheet>
  );
}

export function ProblemSheet({ problemId, topics, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [topicId, setTopicId] = useState('');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [tests, setTests] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const base = `/coding/problems/${problemId}`;

  useEffect(() => {
    api(base)
      .then((next) => { setData(next); setTitle(next.problem.title); setText(next.problem.description ?? ''); setTests(next.problem.tests ?? []); setTopicId(String(next.problem.topicId ?? '')); })
      .catch((err) => setError(err.message));
  }, [base]);

  const run = async (work) => {
    setBusy(true);
    setError('');
    try {
      await work();
      onChanged();
    } catch (err) {
      setError(err.message);
    }
    setBusy(false);
  };
  const change = (event) => {
    event.preventDefault();
    run(async () => {
      const problem = await api(base, { method: 'PATCH', body: { title, description: text, tests: filledTests(tests) } });
      setData((now) => ({ ...now, problem }));
      setTitle(problem.title);
      setText(problem.description ?? '');
      setTests(problem.tests ?? []);
    });
  };
  const move = (next) => {
    setTopicId(next);
    run(async () => {
      // The title goes with it, as saved: unsaved changes to the text stay on the screen.
      const problem = await api(base, { method: 'PATCH', body: { title: data.problem.title, topicId: next || null } });
      setData((now) => ({ ...now, problem }));
    });
  };
  const unassign = (body) => run(async () => {
    await api(`${base}/unassign`, { method: 'POST', body });
    setData(await api(base));
  });
  const deadline = (body) => run(async () => {
    await api(`${base}/deadline`, { method: 'POST', body });
    setData(await api(base));
  });
  const remove = () => {
    if (!window.confirm('Remove this problem from your list? Students lose it and their record of it. XP already earned stays.')) return;
    run(async () => {
      await api(base, { method: 'DELETE' });
      onClose();
    });
  };

  return (
    <Sheet title={data?.problem.title ?? 'Problem'} onClose={onClose} busy={busy}>
      {!data && !error && <div className="splash" role="status"><span className="spinner" aria-hidden="true" /><span className="sr-only">Loading</span></div>}
      <ErrorNote>{error}</ErrorNote>
      {data && (
        <>
          <p className="ex-note">{siteLine(data.problem)}</p>
          <div className="tm-actions"><OpenLink item={data.problem} /></div>
          {topics.length > 0 && (
            <>
              <Field label="Topic">
                <select value={topicId} onChange={(e) => move(e.target.value)} disabled={busy}>
                  <option value="">No topic</option>
                  {topics.map((topic) => <option key={topic.id} value={topic.id}>{topic.name}</option>)}
                </select>
              </Field>
              <p className="ex-note">Moves as soon as you choose. Students keep it and see it under the new topic.</p>
            </>
          )}
          {data.problem.description && <p className="cd-desc">{data.problem.description}</p>}
          <details className="cd-edit">
            <summary>Edit the problem</summary>
            <form className="form" onSubmit={change} noValidate>
              <Field label="Title"><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} /></Field>
              <label className="field">
                {data.problem.written ? 'Problem' : 'Description (optional)'}
                <textarea className="area neu-in" value={text} onChange={(e) => setText(e.target.value)} maxLength={5000} rows={data.problem.written ? 7 : 3} />
              </label>
              {!data.problem.auto && <TestCases tests={tests} onChange={setTests} disabled={busy} />}
              <button type="submit" className="btn btn-soft btn-sm self-start"
                disabled={busy || !title.trim() || (title === data.problem.title && text === (data.problem.description ?? '') && JSON.stringify(filledTests(tests)) === JSON.stringify(data.problem.tests ?? []))}>Save changes</button>
            </form>
          </details>
          <ProblemStatus title={data.problem.title} students={data.students} busy={busy} onDeadline={deadline} onTakeBack={(id) => unassign({ studentIds: [id] })} />
          <div className="tm-actions">
            {data.students.length > 0 && (
              <button type="button" className="btn btn-soft btn-sm" disabled={busy} onClick={() => window.confirm('Take this problem back from everyone?') && unassign({ all: true })}>Take back from everyone</button>
            )}
            <button type="button" className="btn btn-soft btn-sm danger" disabled={busy} onClick={remove}><Trash2 aria-hidden="true" />Remove from my list</button>
          </div>
        </>
      )}
    </Sheet>
  );
}
