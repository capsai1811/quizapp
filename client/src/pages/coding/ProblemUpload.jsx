// Coding problems from a file, under a topic if one is chosen.
import { useState } from 'react';
import { RowUpload } from '../../components/RowUpload.jsx';
import { downloadProblemTemplate, readProblemFile } from '../people/sheetFile.js';
import { plural } from '../../components/ui.jsx';
import { TopicChoice, topicBody } from './TopicChoice.jsx';

const send = ({ row, url, title, description, tests }) => ({ row, url, title, description, tests });

const describe = (row, good) => ({
  name: good?.title || row.title || row.url || 'No title',
  detail: good
    ? `${good.site} · ${good.auto ? 'checked automatically' : 'judged on test cases'}, 15 XP${good.hidden ? ` · ${plural(good.examples, 'example')} + ${plural(good.hidden, 'hidden test')}` : ''}`
    : row.url || row.description.slice(0, 80),
});

export function ProblemUpload({ topics, topic = '', onClose, onAdded }) {
  const [topicId, setTopicId] = useState(topic);
  const [give, setGive] = useState(true);
  return (
    <RowUpload
      title="Upload problems"
      noun="problem"
      columns="Link, Title, Description, Tests"
      help="A row with a link needs nothing else. A row without one is your own problem and needs a title and a description. Tests is optional: hidden test cases the student never sees, written as Input: and Output: lines, 20 cases in all with the examples. Up to 200 rows."
      footnote="To correct a row, change it in your file and upload again. Rows already added are not added twice."
      added="Assign them from your list."
      inputId="problem-file"
      read={readProblemFile}
      template={downloadProblemTemplate}
      url="/coding/problems/upload"
      extra={topicBody(topicId, give)}
      controls={<TopicChoice topics={topics} topicId={topicId} onTopic={setTopicId} give={give} onGive={setGive} many />}
      send={send}
      describe={describe}
      onClose={onClose}
      onAdded={() => onAdded(topicId ? Number(topicId) : 0)}
    />
  );
}
