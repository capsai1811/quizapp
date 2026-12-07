// Faculty settings for the whole app. Changes are kept on the screen until "Save changes";
// the server checks every one of them again.
import { Check, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { PageHeader } from '../components/Page.jsx';
import { ErrorNote, plural, useToast } from '../components/ui.jsx';
import { TYPE_TEXT } from './quizzes/format.js';
import { ProctorOptions } from './quizzes/ProctorOptions.jsx';

const TYPES = ['mcq', 'tf', 'typed'];
const MODES = [['off', 'Off'], ['warnings', 'Warnings only'], ['full', 'Full']];
const RULE_MODES = ['warnings', 'full'];
const PLAIN = ['questionTypes', 'proctorModes', 'proctorDefault', 'camera', 'allowCustom', 'photoDays', 'photoCeilingMb', 'pingSec', 'awayLimitSec', 'forcePasswordChange', 'customXp', 'xpMax'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Each mode's rules, one entry for each thing that can be changed in them. */
const ruleParts = ({ cameraRequired, fullscreen, clipboard, photos, checks }) => [cameraRequired, fullscreen, clipboard, photos, ...Object.values(checks)];

function changesIn(saved, draft) {
  let count = PLAIN.filter((key) => !same(saved[key], draft[key])).length;
  for (const mode of RULE_MODES) {
    const before = ruleParts(saved.rules[mode]);
    count += ruleParts(draft.rules[mode]).filter((part, i) => !same(part, before[i])).length;
  }
  return count;
}

/** Only what was changed is sent. */
function bodyFor(saved, draft) {
  const body = Object.fromEntries(PLAIN.filter((key) => !same(saved[key], draft[key])).map((key) => [key, draft[key]]));
  const rules = RULE_MODES.filter((mode) => !same(saved.rules[mode], draft.rules[mode]));
  if (rules.length) body.rules = Object.fromEntries(rules.map((mode) => [mode, draft.rules[mode]]));
  return body;
}

function Panel({ id, title, children }) {
  return (
    <section className="panel clay st-panel" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

function Toggle({ title, note, checked, onChange }) {
  return (
    <div className="toggle-row neu-in">
      <span><strong>{title}</strong><small>{note}</small></span>
      <button type="button" className="switch neu-in" role="switch" aria-checked={checked} aria-label={title} onClick={() => onChange(!checked)}><span className="knob clay" /></button>
    </div>
  );
}

/** Several may be chosen; the last one cannot be taken away. */
function Picks({ title, options, chosen, onChange }) {
  const flip = (id) => {
    if (chosen.includes(id)) {
      if (chosen.length > 1) onChange(chosen.filter((item) => item !== id));
    } else {
      onChange(options.map(([value]) => value).filter((value) => value === id || chosen.includes(value)));
    }
  };
  return (
    <>
      <h3>{title}</h3>
      <div className="st-picks" role="group" aria-label={title}>
        {options.map(([id, label]) => (
          <button key={id} type="button" className="pick" aria-pressed={chosen.includes(id)} onClick={() => flip(id)}>
            {chosen.includes(id) && <Check aria-hidden="true" />}{label}
          </button>
        ))}
      </div>
    </>
  );
}

/** A number as typed; the server says if it is out of range. */
function Amount({ label, note, value, min, max, onChange }) {
  return (
    <label className="st-num">
      <span>{label}{note && <small>{note}</small>}</span>
      <input type="number" inputMode="numeric" min={min} max={max} value={value} onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
    </label>
  );
}

export function Settings() {
  const toast = useToast();
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [mode, setMode] = useState('full');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/settings').then((data) => { setSaved(data); setDraft(data); }).catch((err) => setError(err.message));
  }, []);

  const changes = saved && draft ? changesIn(saved, draft) : 0;

  // Closing or reloading the page with unsaved changes asks first.
  useEffect(() => {
    if (!changes) return undefined;
    const ask = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [changes]);

  const set = (key, value) => {
    setDraft((now) => ({ ...now, [key]: value }));
    setError('');
  };
  const setRules = (next) => {
    setDraft((now) => ({ ...now, rules: { ...now.rules, [mode]: next } }));
    setError('');
  };
  const setModes = (modes) => {
    setDraft((now) => ({ ...now, proctorModes: modes, proctorDefault: modes.includes(now.proctorDefault) ? now.proctorDefault : modes[0] }));
    setError('');
  };

  const discard = () => {
    setDraft(saved);
    setError('');
  };
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const next = await api('/settings', { method: 'PUT', body: bodyFor(saved, draft) });
      setSaved(next);
      setDraft(next);
      toast('Settings saved');
    } catch (err) {
      setError(err.message);
    }
    setBusy(false);
  };

  return (
    <>
      <PageHeader eyebrow="Faculty" title="Settings" />
      {!draft && !error && <div className="splash" role="status"><span className="spinner" aria-hidden="true" /><span className="sr-only">Loading</span></div>}
      {!draft && <ErrorNote>{error}</ErrorNote>}
      {draft && (
        <fieldset className="st-grid" disabled={busy}>
          <legend className="sr-only">Settings</legend>
          <div className="st-col">
            <Panel id="st-quizzes" title="Quizzes">
              <Picks title="Question types allowed" options={TYPES.map((type) => [type, TYPE_TEXT[type]])} chosen={draft.questionTypes} onChange={(next) => set('questionTypes', next)} />
              <p className="ex-note">At least one. A quiz that already uses a type keeps it.</p>
            </Panel>

            <Panel id="st-proctoring" title="Proctoring">
              <Toggle title="Camera proctoring" note="Off stops the camera in every quiz" checked={draft.camera} onChange={(next) => set('camera', next)} />
              {!draft.camera && <p className="ex-note">No face or phone checks and no photos. Warnings for leaving the page, fullscreen and copy and paste stay. Students already in an exam keep the camera until they reload.</p>}
              <Picks title="Modes a quiz can use" options={MODES} chosen={draft.proctorModes} onChange={setModes} />
              <h3>Chosen to begin with</h3>
              <div className="pr-seg" role="group" aria-label="Chosen to begin with">
                {MODES.map(([id, label]) => (
                  <button key={id} type="button" className="pick" aria-pressed={draft.proctorDefault === id} disabled={!draft.proctorModes.includes(id)} onClick={() => set('proctorDefault', id)}>{label}</button>
                ))}
              </div>
              <Toggle title="A quiz may have its own rules" note="Shown as “Change what it checks” in the wizard" checked={draft.allowCustom} onChange={(next) => set('allowCustom', next)} />
              {!draft.allowCustom && <p className="ex-note">Every quiz follows the rules here. A quiz’s own rules are kept and come back if you switch this on again.</p>}
            </Panel>

            <Panel id="st-photos" title="Saved photos">
              <Amount label="Delete after (days)" value={draft.photoDays} min={1} max={365} onChange={(next) => set('photoDays', next)} />
              <Amount label="Most room they may take (MB)" note={`${draft.photoMbUsed} MB used now`} value={draft.photoCeilingMb} min={1} max={2000} onChange={(next) => set('photoCeilingMb', next)} />
            </Panel>

            <Panel id="st-exam" title="During an exam">
              <Amount label="Away limit (seconds)" note="Longer away counts as a warning" value={draft.awayLimitSec} min={5} max={600} onChange={(next) => set('awayLimitSec', next)} />
              <Amount label="Check-in every (seconds)" note="2 to 5" value={draft.pingSec} min={2} max={5} onChange={(next) => set('pingSec', next)} />
            </Panel>

            <Panel id="st-accounts" title="Accounts">
              <Toggle title="Change password at first sign-in" note="For new and reset accounts" checked={draft.forcePasswordChange} onChange={(next) => set('forcePasswordChange', next)} />
              {!draft.forcePasswordChange && <p className="st-warn">New and reset accounts will keep the shared default password. Anyone who knows it can sign in as them.</p>}
            </Panel>

            <Panel id="st-xp" title="XP and coding review">
              <Toggle title="Custom XP" note="Choose the XP when confirming, and give or take XP on a student's profile" checked={draft.customXp} onChange={(next) => set('customXp', next)} />
              {draft.customXp && <Amount label="Most XP at once" note="1 to 1000" value={draft.xpMax} min={1} max={1000} onChange={(next) => set('xpMax', next)} />}
              <p className="ex-note">Code for a problem with test cases is judged on Submit and gets its XP when every test passes. Late work still waits for you.</p>
            </Panel>
          </div>

          <div className="st-col">
            <Panel id="st-rules" title="Rules">
              <div className="tabs neu-in st-tabs" role="tablist" aria-label="Which quizzes">
                {RULE_MODES.map((id) => (
                  <button key={id} type="button" role="tab" aria-selected={mode === id} onClick={() => setMode(id)}>{id === 'full' ? 'Full' : 'Warnings only'}</button>
                ))}
              </div>
              <p className="ex-note">
                For quizzes without their own rules, published ones too. Avoid changing them during an exam.
                {mode === 'warnings' ? ' Nothing about a face is saved in this mode.' : ''}
              </p>
              <ProctorOptions
                key={mode}
                value={draft.rules[mode]}
                full={mode === 'full'}
                onChange={setRules}
                onReset={() => setRules(draft.factoryRules[mode])}
                resetLabel="Put back as it came"
              />
            </Panel>
          </div>
        </fieldset>
      )}
      {changes > 0 && (
        <div className="st-bar glass" role="region" aria-label="Unsaved changes">
          {error && <ErrorNote>{error}</ErrorNote>}
          <span role="status">{plural(changes, 'unsaved change')}</span>
          <button type="button" className="btn btn-soft btn-sm" onClick={discard} disabled={busy}><Undo2 aria-hidden="true" />Discard</button>
          <button type="button" className="btn btn-primary btn-sm clay" onClick={save} disabled={busy}><Check aria-hidden="true" />{busy ? 'Saving…' : 'Save changes'}</button>
        </div>
      )}
    </>
  );
}
