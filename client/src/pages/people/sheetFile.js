// Reads Excel and CSV files in the browser. SheetJS is loaded only when it is needed.
const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_ROWS = 2000;
export const MAX_QUESTIONS = 500;
export const COLUMNS = ['regId', 'name', 'year', 'section', 'email', 'phone'];
export const OPTION_KEYS = ['a', 'b', 'c', 'd', 'e', 'f'];

const HEADINGS = {
  regId: ['id', 'registrationid', 'regid', 'regno', 'registrationnumber', 'rollno', 'rollnumber', 'roll', 'usn'],
  name: ['name', 'fullname', 'studentname', 'student'],
  year: ['year', 'yearofstudy'],
  section: ['section', 'sec'],
  email: ['email', 'emailid', 'mail', 'emailaddress'],
  phone: ['phone', 'mobile', 'mobileno', 'mobilenumber', 'phonenumber', 'contact'],
};

const QUESTION_HEADINGS = {
  type: ['type', 'questiontype'],
  question: ['question', 'questiontext'],
  answer: ['answer', 'correctanswer', 'correct', 'acceptedanswers', 'acceptedanswer'],
  explanation: ['explanation', 'reason'],
  ...Object.fromEntries(OPTION_KEYS.map((letter) => [letter, [`option${letter}`, letter]])),
};

const loadSheetJs = () => import('xlsx');

/** The file's first bytes, not its name, say what it is. */
function kindOf(bytes) {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'xlsx';
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return 'xls';
  // Plain text has no zero bytes.
  return bytes.subarray(0, 4000).includes(0) ? null : 'csv';
}

/** The first sheet as rows of cells. */
async function readGrid(file) {
  if (file.size > MAX_BYTES) throw new Error('The file is larger than 5 MB');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = kindOf(bytes);
  if (!kind) throw new Error('That is not an Excel or CSV file');

  const XLSX = await loadSheetJs();
  try {
    const book = kind === 'csv'
      // raw: keep text as typed, so IDs like 0012 are not turned into numbers.
      ? XLSX.read(new TextDecoder('utf-8').decode(bytes), { type: 'string', raw: true })
      : XLSX.read(bytes, { type: 'array' });
    return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true, defval: '', blankrows: true });
  } catch {
    throw new Error('The file could not be read');
  }
}

const headerOf = (grid) => (grid[0] ?? []).map((cell) => String(cell).toLowerCase().replace(/[^a-z]/g, ''));
const positions = (grid, headings) => {
  const header = headerOf(grid);
  return Object.fromEntries(Object.entries(headings).map(([column, names]) => [column, header.findIndex((cell) => names.includes(cell))]));
};
const cell = (cells, index) => (index < 0 ? '' : String(cells[index] ?? '').trim());

/** Rows below the heading, keeping their sheet row number and skipping empty ones. */
function dataRows(grid, at) {
  const rows = [];
  grid.slice(1).forEach((cells, index) => {
    const row = { row: index + 2 };
    for (const column of Object.keys(at)) row[column] = cell(cells, at[column]);
    if (Object.keys(at).some((column) => row[column])) rows.push(row);
  });
  return rows;
}

export async function readClassList(file) {
  const grid = await readGrid(file);
  const at = positions(grid, HEADINGS);
  if (at.regId < 0 || at.name < 0) throw new Error('The first row must have headings, including ID and Name');
  const rows = dataRows(grid, at);
  if (!rows.length) throw new Error('The file has headings but no students');
  if (rows.length > MAX_ROWS) throw new Error(`Upload at most ${MAX_ROWS} students at a time`);
  return rows;
}

const PROBLEM_HEADINGS = {
  url: ['link', 'url', 'problemlink', 'problemurl'],
  title: ['title', 'name', 'problemname'],
  description: ['description', 'details', 'problem', 'problemtext'],
  tests: ['tests', 'testcases', 'hiddentests', 'hiddentestcases'],
};

export async function readProblemFile(file) {
  const grid = await readGrid(file);
  const at = positions(grid, PROBLEM_HEADINGS);
  if (at.url < 0 && at.title < 0) throw new Error('The first row must have headings, including Link or Title');
  const rows = dataRows(grid, at).map((row) => ({ url: '', title: '', description: '', tests: '', ...row }));
  if (!rows.length) throw new Error('The file has headings but no problems');
  if (rows.length > 200) throw new Error('Upload at most 200 problems at a time');
  return rows;
}

export const downloadProblemTemplate = () =>
  download(
    [
      ['Link', 'Title', 'Description', 'Tests'],
      ['https://leetcode.com/problems/two-sum/', '', '', ''],
      [
        '', 'Even or odd',
        'Read a number and print Even or Odd.\n\nExample 1\nInput:\n7\nOutput:\nOdd',
        'Input:\n10\nOutput:\nEven\n\nInput:\n0\nOutput:\nEven',
      ],
    ],
    [42, 28, 60, 40], 'Problems', 'problems-template.xlsx',
  );

export async function readQuestionFile(file) {
  const grid = await readGrid(file);
  const at = positions(grid, QUESTION_HEADINGS);
  if (at.question < 0 || at.answer < 0) throw new Error('The first row must have headings, including Question and Answer');
  const rows = dataRows(grid, at);
  if (!rows.length) throw new Error('The file has headings but no questions');
  if (rows.length > MAX_QUESTIONS) throw new Error(`Upload at most ${MAX_QUESTIONS} questions at a time`);
  return rows;
}

const TASK_HEADINGS = {
  team: ['team', 'teamname', 'group', 'groupname'],
  title: ['task', 'title', 'tasktitle', 'taskname'],
  regId: [...HEADINGS.regId, 'assignee', 'assignto', 'assignedto', 'member'],
  due: ['due', 'duedate', 'dueon', 'deadline'],
  priority: ['priority'],
  details: ['details', 'description', 'notes'],
  milestone: ['milestone'],
};

/**
 * A due day as YYYY-MM-DD. Excel holds a date as a count of days; typed text may be day/month/year.
 * Anything else goes as it is, for the server to refuse by row.
 */
export function dueDay(text) {
  if (/^\d{5}(\.\d+)?$/.test(text)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(text)) * 86_400_000).toISOString().slice(0, 10);
  const parts = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  return parts ? `${parts[3]}-${parts[2].padStart(2, '0')}-${parts[1].padStart(2, '0')}` : text;
}

export async function readTaskFile(file, { needTeam = true } = {}) {
  const grid = await readGrid(file);
  const at = positions(grid, TASK_HEADINGS);
  if (at.title < 0 || (needTeam && at.team < 0)) throw new Error(`The first row must have headings, including ${needTeam ? 'Team and Task' : 'Task'}`);
  const empty = { team: '', title: '', regId: '', due: '', priority: '', details: '', milestone: '' };
  const rows = dataRows(grid, at).map((row) => ({ ...empty, ...row, due: dueDay(row.due ?? '') }));
  if (!rows.length) throw new Error('The file has headings but no tasks');
  if (rows.length > MAX_QUESTIONS) throw new Error(`Upload at most ${MAX_QUESTIONS} tasks at a time`);
  return rows;
}

export const downloadTaskTemplate = (team = 'Team Orbit') =>
  download(
    [['Team', 'Task', 'Roll no', 'Due', 'Priority', 'Details', 'Milestone'], [team, 'Draw the screens', '22CS001', '2030-12-05', 'high', 'On paper first', ''], [team, 'Write the report', '', '', '', '', '']],
    [18, 32, 12, 14, 10, 36, 16], 'Tasks', 'tasks-template.xlsx',
  );

const TEAM_HEADINGS = {
  team: ['team', 'teamname', 'group', 'groupname'],
  project: ['project', 'projecttitle', 'projectname', 'topic'],
  regId: HEADINGS.regId,
  lead: ['lead', 'teamlead', 'isteamlead', 'leader', 'teamleader'],
};

/** One row per member: which team, which student, and who leads. */
export async function readTeamFile(file) {
  const grid = await readGrid(file);
  const at = positions(grid, TEAM_HEADINGS);
  if (at.team < 0 || at.regId < 0) throw new Error('The first row must have headings, including Team and Roll no');
  const rows = dataRows(grid, at);
  if (!rows.length) throw new Error('The file has headings but no members');
  if (rows.length > MAX_QUESTIONS) throw new Error(`Upload at most ${MAX_QUESTIONS} rows at a time`);
  return rows;
}

export const downloadTeamTemplate = () =>
  download(
    [['Team', 'Project', 'Roll no', 'Lead'], ['Team Orbit', 'Library seat booking', '22CS001', 'yes'], ['Team Orbit', '', '22CS002', '']],
    [18, 32, 14, 8], 'Teams', 'teams-template.xlsx',
  );

/** A list of roll numbers: the ID column if there is one, otherwise the first column. */
export async function readRollNumbers(file) {
  const grid = await readGrid(file);
  const at = positions(grid, { regId: HEADINGS.regId }).regId;
  const column = at < 0 ? 0 : at;
  const list = grid.slice(at < 0 ? 0 : 1).map((cells) => cell(cells, column)).filter(Boolean);
  if (!list.length) throw new Error('No roll numbers found in the file');
  return list;
}

async function download(rows, widths, sheetName, fileName) {
  const XLSX = await loadSheetJs();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = widths.map((wch) => ({ wch }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, sheetName);
  XLSX.writeFile(book, fileName);
}

export const downloadTemplate = () =>
  download(
    [['ID', 'Name', 'Year', 'Section', 'Email', 'Phone'], ['22CS001', 'Aditi Sharma', 2, '', 'aditi@example.com', '9845012231']],
    [14, 26, 6, 9, 28, 14], 'Students', 'class-list-template.xlsx',
  );

const SAMPLES = {
  mcq: { type: 'Multiple choice', question: 'Which structure gives constant average lookup time?', options: ['Array', 'Hash table', 'Linked list', 'Stack'], answer: 'B', explanation: 'A hash table finds the bucket from the key.' },
  tf: { type: 'True/False', question: 'A max-heap keeps the largest key at the root', options: [], answer: 'True', explanation: '' },
  typed: { type: 'Typed', question: 'What is the height of a tree with only a root?', options: [], answer: '0 | zero', explanation: 'Height counts edges.' },
};

/** Columns follow the quiz's question types: a Type column only when there are several. */
export function downloadQuestionTemplate(types) {
  const several = types.length > 1;
  const options = types.includes('mcq');
  const header = [...(several ? ['Type'] : []), 'Question', ...(options ? ['Option A', 'Option B', 'Option C', 'Option D'] : []), 'Answer', 'Explanation'];
  const rows = types.map((type) => {
    const s = SAMPLES[type];
    return [...(several ? [s.type] : []), s.question, ...(options ? [0, 1, 2, 3].map((i) => s.options[i] ?? '') : []), s.answer, s.explanation];
  });
  const widths = header.map((name) => (name === 'Question' ? 48 : name === 'Explanation' ? 36 : 16));
  return download([header, ...rows], widths, 'Questions', 'questions-template.xlsx');
}
