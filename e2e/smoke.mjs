// Browser checks for milestones 1 to 7: sign-in, people, quiz building, taking a quiz, results and reports,
// proctoring with the browser\u2019s pretend camera, XP, badges and leaderboards, role guards, theme switching,
// and layout at 320, 375, 768 and 1280 px in light and dark.
// Needs a MySQL server where *_test databases may be created and dropped:
//   TEST_DATABASE_URL=mysql://root@127.0.0.1:3399 node e2e/smoke.mjs [screenshot-folder]
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { chromium } from 'playwright';
import * as XLSX from 'xlsx';
import { createApp } from '../server/src/app.js';
import { loadConfig } from '../server/src/config.js';
import { migrate } from '../server/src/db/migrate.js';
import { createPool } from '../server/src/db/pool.js';
import { hashPassword } from '../server/src/lib/password.js';
import { fromJson } from '../server/src/lib/sql.js';

const BASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root@127.0.0.1:3399';
const NAME = 'quiz_e2e_test';
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });

const admin = await mysql.createConnection(BASE_URL);
await admin.query(`DROP DATABASE IF EXISTS ${NAME}`);
await admin.query(`CREATE DATABASE ${NAME} CHARACTER SET utf8mb4`);
await admin.end();
const url = new URL(BASE_URL);
url.pathname = `/${NAME}`;
const photoDir = mkdtempSync(join(tmpdir(), 'quiz-e2e-photos-'));
const fileDir = mkdtempSync(join(tmpdir(), 'quiz-e2e-files-'));
process.once('exit', () => {
  for (const dir of [photoDir, fileDir]) rmSync(dir, { recursive: true, force: true });
});
const config = loadConfig({ NODE_ENV: 'test', PHOTO_DIR: photoDir, FILE_DIR: fileDir, DATABASE_URL: url.href, JWT_SECRET: 'e2e-only-secret-0123456789-abcdefghijkl', DEFAULT_PASSWORD: 'Start#4821quiz' });
await migrate(config.databaseUrl);
const db = createPool(config);
const add = async (regId, role, name, mustChange) =>
  db.execute('INSERT INTO users (reg_id, role, name, year, password_hash, must_change_password) VALUES (?, ?, ?, ?, ?, ?)',
    [regId, role, name, role === 'student' ? 2 : null, await hashPassword('River7stone'), mustChange]);
await add('EMP014', 'faculty', 'Dr. Anil Rao', 1);
await add('22CS045', 'student', 'Riya Kulkarni', 0);

// A stand-in for Codeforces, so the checks never call the real site.
const submissions = new Map();
const codeforces = { submissions: async (name) => submissions.get(name.toLowerCase()) ?? [] };
const server = createApp({ config, db, codeforces }).listen(0);
const origin = `http://127.0.0.1:${server.address().port}`;
// A pretend camera, allowed without asking.
const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const results = [];
let apiCalls = 0; // all pages, to see which check comes near the per-minute limit
const check = async (name, fn) => {
  const calls = apiCalls;
  const started = Date.now();
  try {
    await fn();
    results.push(`ok    ${name} · ${apiCalls - calls} requests in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (error) {
    results.push(`FAIL  ${name}: ${error.message.split('\n').slice(0, 20).join(' | ')}`);
    // What was on screen when it failed.
    if (shots) {
      const open = browser.contexts().flatMap((context) => context.pages());
      for (const [i, page] of open.entries()) {
        await page.screenshot({ path: join(shots, `FAIL-${results.length}-${i}.png`), fullPage: true }).catch(() => {});
      }
    }
  }
  // Printed as it happens, so a slow or stuck run shows where it is.
  console.log(results.at(-1));
};

async function newPage(width = 1280, dark = false) {
  const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light' });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('response', (r) => r.status() === 429 && console.log(`429 ${new URL(r.url()).pathname} (${results.length} checks done)`));
  page.on('request', (r) => r.url().includes('/api/') && (apiCalls += 1));
  page.on('console', (m) => {
    // Refused requests (401 when signed out, 400 for a weak password) are expected and handled on screen.
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) page.errors.push(m.text());
  });
  return page;
}
async function signIn(page, regId, password = 'River7stone') {
  await page.goto(`${origin}/sign-in`);
  await page.fill('#regId', regId);
  await page.fill('#password', password);
  await page.click('button[type=submit]');
}
const overflow = async (page) => {
  const extra = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (extra > 0) {
    const culprits = await page.evaluate(() => [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5)
      .slice(-4).map((el) => `${el.tagName.toLowerCase()}.${el.className}`));
    throw new Error(`${page.url()} is ${extra}px too wide: ${culprits.join(', ')}`);
  }
  return extra;
};
const visible = (page, selector) => page.locator(selector).first().isVisible();

let facultyState;
await check('signed-out visit goes to sign-in', async () => {
  const page = await newPage();
  await page.goto(`${origin}/faculty/students`);
  await page.waitForURL('**/sign-in');
  assert.deepEqual(page.errors, []);
  if (shots) await page.screenshot({ path: join(shots, 'signin-light-1280.png') });
  await page.context().close();
});

await check('wrong password shows an error', async () => {
  const page = await newPage();
  await signIn(page, 'EMP014', 'wrong-pass-1');
  await page.getByRole('alert').waitFor();
  assert.match(await page.getByRole('alert').innerText(), /Wrong ID or password/);
  await page.context().close();
});

await check('faculty must change the starting password first', async () => {
  const page = await newPage();
  await signIn(page, 'emp014');
  await page.waitForURL('**/change-password');
  await page.goto(`${origin}/faculty`);
  await page.waitForURL('**/change-password');
  await page.fill('#current', 'River7stone');
  await page.fill('#next', 'password123');
  await page.fill('#repeat', 'password123');
  await page.click('button[type=submit]');
  await page.getByRole('alert').waitFor();
  assert.match(await page.getByRole('alert').innerText(), /too common/);
  await page.fill('#next', 'Mango42tree');
  await page.fill('#repeat', 'Mango42tree');
  await page.click('button[type=submit]');
  await page.waitForURL(/\/faculty$/);
  assert.match(await page.locator('#main .alert').innerText(), /Password changed/);
  assert.deepEqual(page.errors, []);
  facultyState = await page.context().storageState();
  await page.context().close();
});

await check('student lands on student home and cannot open faculty pages', async () => {
  const page = await newPage();
  await signIn(page, '22CS045');
  await page.waitForURL(/\/student$/);
  await page.goto(`${origin}/faculty/settings`);
  await page.waitForURL(/\/student$/);
  const api = await page.evaluate(() => fetch('/api/students', { headers: { 'X-Quiz-App': '1' } }).then((r) => r.status));
  assert.equal(api, 403);
  await page.context().close();
});

await check('theme menu changes the accent, and it survives a reload', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, storageState: facultyState });
  const page = await context.newPage();
  await page.goto(`${origin}/faculty`);
  await page.getByRole('button', { name: 'Theme', exact: true }).click();
  await page.getByRole('dialog', { name: 'Theme' }).getByRole('button', { name: 'Teal' }).click();
  const acc = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--acc').trim());
  assert.equal(await acc(), '#0e7c73');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog', { name: 'Theme' }).count(), 0);
  await page.reload();
  assert.equal(await acc(), '#0e7c73');
  await context.close();
});

for (const dark of [false, true]) {
  for (const width of [320, 375, 768, 1280]) {
    await check(`layout at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      for (const path of ['/faculty', '/faculty/profile', '/faculty/more']) {
        await page.goto(`${origin}${path}`);
        await page.locator('.page-title').waitFor();
        assert.ok((await overflow(page)) <= 0, `${path} scrolls sideways`);
      }
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), dark);
      assert.equal(await visible(page, '.sidebar'), width >= 768, 'sidebar');
      assert.equal(await visible(page, '.phone-nav'), width < 768, 'phone bar');
      if (shots && (width === 1280 || width === 375)) {
        await page.goto(`${origin}/faculty/profile`);
        await page.locator('.page-title').waitFor();
        await page.screenshot({ path: join(shots, `profile-${dark ? 'dark' : 'light'}-${width}.png`), fullPage: true });
      }
      const signPage = await browser.newPage({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light' });
      await signPage.goto(`${origin}/sign-in`);
      await signPage.locator('#regId').waitFor();
      assert.ok((await overflow(signPage)) <= 0, 'sign-in scrolls sideways');
      if (shots && width === 375) await signPage.screenshot({ path: join(shots, `signin-${dark ? 'dark' : 'light'}-375.png`), fullPage: true });
      await signPage.close();
      assert.deepEqual(errors, []);
      await context.close();
    });
  }
}

/* ---------- Milestone 2: people, subjects, upload, profile ---------- */
const asFaculty = async (width = 1280) => {
  const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: 'light', storageState: facultyState });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('response', (r) => r.status() === 429 && console.log(`429 ${new URL(r.url()).pathname} (${results.length} checks done)`));
  page.on('request', (r) => r.url().includes('/api/') && (apiCalls += 1));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && page.errors.push(m.text()));
  return page;
};
const done = async (page) => {
  assert.deepEqual(page.errors, []);
  await page.context().close();
};
const sheet = (page) => page.locator('dialog.sheet[open]');
const rowFor = (page, text) => page.locator('table.people tbody tr', { hasText: text });
const shot = async (page, name) => shots && page.screenshot({ path: join(shots, `${name}.png`) });

await check('add, edit, delete and restore a student', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/students`);
  await page.getByRole('button', { name: 'Add student' }).click();
  await sheet(page).getByLabel('Registration ID').fill('22cs500');
  await sheet(page).getByLabel('Full name').fill('Karthik Iyer');
  await sheet(page).getByLabel('Phone (optional)').fill('12');
  await sheet(page).getByRole('button', { name: 'Add student' }).click();
  assert.match(await sheet(page).getByRole('alert').innerText(), /Phone/);
  await sheet(page).getByLabel('Phone (optional)').fill('9886055120');
  await sheet(page).getByRole('button', { name: 'Add student' }).click();
  await rowFor(page, '22CS500').waitFor();

  await page.getByRole('button', { name: 'Actions for Karthik Iyer' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  await sheet(page).getByLabel('Year (optional)').selectOption('3');
  await sheet(page).getByRole('button', { name: 'Save changes' }).click();
  await sheet(page).waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'Actions for Karthik Iyer' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await sheet(page).getByRole('button', { name: 'Delete 1 student' }).click();
  await rowFor(page, '22CS500').waitFor({ state: 'detached' });
  await page.getByLabel('Status').selectOption('deleted');
  await page.getByRole('button', { name: 'Actions for Karthik Iyer' }).click();
  await page.getByRole('menuitem', { name: 'Restore' }).click();
  await sheet(page).getByRole('button', { name: 'Restore 1 student' }).click();
  await page.getByLabel('Status').selectOption('all');
  await rowFor(page, '22CS500').waitFor();
  await done(page);
});

await check('upload: untick, fix a bad row, create, then correct after creation', async () => {
  const csv = 'ID,Name,Year,Email,Phone\n22CS601,Asha Rao,2,asha@example.com,9000000601\n22CS602,Bala N,second,,\n22CS603,Chitra S,2,,\n22CS045,Already Here,2,,\n';
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/students`);
  await page.getByRole('button', { name: 'Upload list' }).click();
  await page.locator('#class-file').setInputFiles({ name: 'class.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  const dialog = sheet(page);
  await dialog.getByText('Year must be a number').waitFor();
  await dialog.getByText('already in use').waitFor();
  await dialog.getByLabel('Create row 4').uncheck();
  await dialog.locator('.urow', { hasText: 'Row 3' }).getByLabel('Year').fill('2');
  await dialog.getByRole('button', { name: 'Create 2 students' }).waitFor();
  await shot(page, 'upload-check');
  await dialog.getByRole('button', { name: 'Create 2 students' }).click();
  await dialog.getByText('Created 2 students').waitFor();

  // Correct a created student in the same table.
  await dialog.locator('.urow', { hasText: 'Row 2' }).getByLabel('Name').fill('Asha R. Rao');
  await dialog.getByRole('button', { name: 'Save 1 change' }).click();
  await dialog.getByText('Saved 1 change').waitFor();
  const [rows] = await db.query("SELECT reg_id, name, year FROM users WHERE reg_id LIKE '22CS60%' ORDER BY reg_id");
  assert.deepEqual(rows.map((r) => [r.reg_id, r.name, r.year]), [['22CS601', 'Asha R. Rao', 2], ['22CS602', 'Bala N', 2]]);
  await done(page);
});

await check('upload accepts an Excel file made from the template and refuses other files', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/students`);
  await page.getByRole('button', { name: 'Upload list' }).click();
  await page.locator('#class-file').setInputFiles({ name: 'photo.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from([0x89, 0x50, 0, 0, 1, 2, 3]) });
  await sheet(page).getByRole('alert').waitFor();
  assert.match(await sheet(page).getByRole('alert').innerText(), /not an Excel or CSV/);
  const download = page.waitForEvent('download');
  await sheet(page).getByRole('button', { name: 'Download the template' }).click();
  const file = await (await download).path();
  const { readFileSync } = await import('node:fs');
  await page.locator('#class-file').setInputFiles({ name: 'template.xlsx', mimeType: 'application/octet-stream', buffer: readFileSync(file) });
  await sheet(page).getByRole('button', { name: 'Create 1 student' }).waitFor();
  assert.equal(await sheet(page).locator('.urow').first().getByLabel('ID').inputValue(), '22CS001');
  await done(page);
});

await check('bulk edit, subjects, and faculty cannot remove themselves', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/students`);
  await page.locator('table.people tbody tr').first().waitFor();
  await page.getByRole('checkbox', { name: 'Select this page' }).check();
  await page.locator('.bulk').getByRole('button', { name: 'Edit' }).click();
  await sheet(page).getByLabel('Year').selectOption('4');
  await sheet(page).getByRole('button', { name: /^Update \d+ students$/ }).click();
  await sheet(page).waitFor({ state: 'detached' });

  await page.getByRole('tab', { name: 'Subjects' }).click();
  await page.getByRole('button', { name: 'Add subject' }).click();
  await sheet(page).getByLabel('Subject name').fill('Data Structures');
  await sheet(page).getByRole('button', { name: 'Add subject' }).click();
  await page.locator('.subjects li', { hasText: 'Data Structures' }).waitFor();

  await page.getByRole('tab', { name: 'Faculty' }).click();
  await page.getByRole('button', { name: 'Actions for Dr. Anil Rao' }).click();
  assert.deepEqual(await page.getByRole('menuitem').allInnerTexts(), ['Edit']);
  await done(page);
});

await check('profile: save details and choose an avatar from another style', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/profile`);
  await page.getByLabel('Email', { exact: true }).fill('anil@example.com');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Saved your details').waitFor();
  await page.getByRole('tab', { name: 'Animals' }).click();
  await page.getByRole('button', { name: 'Animals 3' }).click();
  await page.locator('.sidebar .avatar.art').waitFor();
  await page.getByText('Saved as you choose').waitFor();
  await page.reload();
  await page.locator('.sidebar .avatar.art').waitFor();
  for (const style of ['Buddy', 'People', 'Animals', 'Robots', 'Space', 'Pixel', 'Shapes']) {
    await page.getByRole('tab', { name: style }).click();
    assert.ok((await page.locator('.presets button svg').count()) >= 6, style);
    if (shots) await page.locator('#avatar-h').locator('..').screenshot({ path: join(shots, `avatars-${style}.png`) });
  }
  await done(page);
});

for (const width of [320, 375, 768, 1280]) {
  await check(`people screens at ${width}px`, async () => {
    const page = await asFaculty(width);
    for (const path of ['/faculty/students', '/faculty/students?tab=faculty', '/faculty/students?tab=subjects', '/faculty/profile']) {
      await page.goto(`${origin}${path}`);
      await page.locator('.page-title').waitFor();
      await page.waitForLoadState('networkidle');
      await overflow(page);
      if (path === '/faculty/students') await shot(page, `students-${width}`);
      if (path === '/faculty/profile') await shot(page, `me-${width}`);
    }
    if (width < 768) {
      // Bottom bar labels must not run into each other.
      const boxes = await page.locator('.phone-tab').evaluateAll((tabs) => tabs.map((t) => { const r = t.getBoundingClientRect(); return [r.left, r.right]; }));
      boxes.slice(1).forEach(([left], i) => assert.ok(left >= boxes[i][1] - 0.5, 'phone bar overlap'));
    }
    await page.goto(`${origin}/faculty/students`);
    await page.getByRole('button', { name: 'Add student' }).click();
    await overflow(page);
    await done(page);
  });
}

/* ---------- Milestone 3: quizzes and questions ---------- */
const card = (page, title) => page.locator('article.quiz', { hasText: title });
const addByHand = async (page, text, options, correct) => {
  await sheet(page).getByLabel('Question', { exact: true }).fill(text);
  for (const [i, option] of options.entries()) await sheet(page).getByLabel(`Option ${'ABCD'[i]}`, { exact: true }).fill(option);
  await sheet(page).getByLabel(`Option ${'ABCD'[correct]} is correct`).check();
};

await check('wizard: new subject, five steps, save, add questions by hand, publish', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/quizzes`);
  await page.getByRole('button', { name: 'New quiz' }).click();
  await sheet(page).getByRole('button', { name: 'Next' }).click();
  assert.match(await sheet(page).getByRole('alert').innerText(), /subject/);
  await sheet(page).getByRole('button', { name: 'New subject' }).click();
  await sheet(page).getByLabel('New subject name').fill('Algorithms');
  await sheet(page).getByRole('button', { name: 'Add', exact: true }).click();
  await sheet(page).getByLabel('Title').fill('Sorting check');
  await sheet(page).getByRole('button', { name: '45 min' }).click();
  await shot(page, 'wizard-basics');
  await sheet(page).getByRole('button', { name: 'Next' }).click();
  await sheet(page).getByRole('button', { name: 'More attempts' }).click();
  await sheet(page).getByLabel('Last date and time (optional)').fill('2030-01-15T17:30');
  await sheet(page).getByRole('button', { name: 'Next' }).click();
  await sheet(page).getByRole('button', { name: 'True / False' }).click();
  await sheet(page).getByRole('button', { name: 'Add by hand' }).click();

  await page.waitForURL(/\/faculty\/quizzes\/\d+$/);
  await addByHand(page, 'Best case of insertion sort?', ['O(n)', 'O(n log n)', 'O(n squared)'].concat(''), 0);
  await sheet(page).getByRole('button', { name: 'Save and add next' }).click();
  await sheet(page).getByText('Added 1 question').waitFor();
  await sheet(page).getByRole('button', { name: 'True / False' }).click();
  await sheet(page).getByLabel('Question', { exact: true }).fill('Merge sort is stable');
  await sheet(page).getByRole('button', { name: 'True', exact: true }).click();
  await sheet(page).getByRole('button', { name: 'Save', exact: true }).click();
  await sheet(page).waitFor({ state: 'detached' });
  assert.equal(await page.locator('.questions .question').count(), 2);

  await page.getByRole('button', { name: 'Move question 2 up' }).click();
  await page.locator('.questions .question').first().getByText('Merge sort is stable').waitFor();
  await shot(page, 'questions');
  await page.getByRole('button', { name: 'Publish quiz' }).click();
  await page.locator('.q-meta .badge', { hasText: 'Live' }).waitFor();
  const [[quiz]] = await db.query("SELECT duration_sec, max_attempts, status, question_types FROM tests WHERE title = 'Sorting check'");
  assert.deepEqual([quiz.duration_sec, quiz.max_attempts, quiz.status, typeof quiz.question_types === 'string' ? JSON.parse(quiz.question_types) : quiz.question_types], [2700, 2, 'live', ['mcq', 'tf']]);
  await done(page);
});

await check('question upload: fix a bad row, add, then edit an added one', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/quizzes`);
  await card(page, 'Sorting check').getByRole('link', { name: 'Manage questions' }).click();
  await page.getByRole('button', { name: 'Upload' }).click();
  const download = page.waitForEvent('download');
  await sheet(page).getByRole('button', { name: 'Download the template' }).click();
  const { readFileSync } = await import('node:fs');
  const template = readFileSync(await (await download).path());
  await page.locator('#question-file').setInputFiles({ name: 'template.xlsx', mimeType: 'application/octet-stream', buffer: template });
  await sheet(page).getByRole('button', { name: 'Add 2 questions' }).waitFor();
  // Closing with rows not yet added asks first.
  page.once('dialog', (d) => d.accept());
  await sheet(page).getByRole('button', { name: 'Close' }).click();
  await sheet(page).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  const csv = 'Type,Question,Option A,Option B,Answer,Explanation\nMultiple choice,"Quick sort picks a",pivot,heap,E,\nTrue/False,Heap sort is in place,,,True,\n';
  await page.locator('#question-file').setInputFiles({ name: 'q.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  const dialog = sheet(page);
  await dialog.getByText('points to an empty option').waitFor();
  await dialog.locator('.urow', { hasText: 'Row 2' }).getByLabel('Answer').fill('A');
  await dialog.getByRole('button', { name: 'Add 2 questions' }).waitFor();
  await shot(page, 'question-upload');
  await dialog.getByRole('button', { name: 'Add 2 questions' }).click();
  await dialog.getByText('Added 2 questions.').waitFor();
  await dialog.locator('.urow', { hasText: 'Row 2' }).getByRole('button', { name: 'Edit' }).click();
  const editor = page.locator('dialog.sheet[open]').last();
  await editor.getByLabel('Question', { exact: true }).fill('Quick sort picks which element first?');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('.questions').getByText('Quick sort picks which element first?').waitFor();
  await done(page);
});

await check('chosen students by roll number, then close, reopen, delete, restore and erase', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/quizzes`);
  await page.getByRole('button', { name: 'More actions for Sorting check' }).click();
  await page.getByRole('menuitem', { name: 'Edit settings' }).click();
  await sheet(page).getByRole('button', { name: '2. Who and when' }).click();
  await sheet(page).getByLabel('Chosen students').check();
  await page.locator('#roll-file').setInputFiles({ name: 'rolls.csv', mimeType: 'text/csv', buffer: Buffer.from('Roll no\n22CS045\n22CS601\nNOBODY1\n') });
  await sheet(page).getByText('Added 2 students').waitFor();
  assert.match(await sheet(page).getByRole('status').innerText(), /NOBODY1/);
  await sheet(page).getByRole('button', { name: 'Save changes' }).click();
  await sheet(page).waitFor({ state: 'detached' });
  await card(page, 'Sorting check').getByText('2 chosen').waitFor();

  await card(page, 'Sorting check').getByRole('button', { name: 'Close quiz' }).click();
  await sheet(page).getByRole('button', { name: 'Close quiz' }).click();
  await card(page, 'Sorting check').locator('.badge', { hasText: 'Closed' }).waitFor();
  await card(page, 'Sorting check').getByRole('button', { name: 'Reopen' }).click();
  await sheet(page).getByRole('button', { name: 'Reopen' }).click();
  await card(page, 'Sorting check').locator('.badge', { hasText: 'Live' }).waitFor();
  await shot(page, 'quiz-list');

  await page.getByRole('button', { name: 'More actions for Sorting check' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await sheet(page).getByRole('button', { name: 'Delete quiz' }).click();
  await card(page, 'Sorting check').waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: 'Deleted' }).click();
  await card(page, 'Sorting check').getByRole('button', { name: 'Restore' }).click();
  await sheet(page).getByRole('button', { name: 'Restore as draft' }).click();
  await page.getByRole('tab', { name: 'Quizzes' }).click();
  await card(page, 'Sorting check').locator('.badge', { hasText: 'Draft' }).waitFor();
  await page.getByRole('button', { name: 'More actions for Sorting check' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await sheet(page).getByRole('button', { name: 'Delete quiz' }).click();
  // The list is read again when the tab opens, so the delete must have finished first.
  await card(page, 'Sorting check').waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: 'Deleted' }).click();
  await card(page, 'Sorting check').getByRole('button', { name: 'Erase forever' }).click();
  assert.equal(await sheet(page).getByRole('button', { name: 'Erase forever' }).isDisabled(), true);
  await sheet(page).getByLabel('Type DELETE to confirm').fill('DELETE');
  await sheet(page).getByRole('button', { name: 'Erase forever' }).click();
  await card(page, 'Sorting check').waitFor({ state: 'detached' });
  const [[{ n }]] = await db.query("SELECT COUNT(*) AS n FROM tests WHERE title = 'Sorting check'");
  assert.equal(n, 0);
  await done(page);
});

// A quiz with long text, to stress the layouts.
const [longQuiz] = await db.query(
  `INSERT INTO tests (title, subject_id, status, duration_sec, question_types, created_by) SELECT
     'A very long quiz title about balanced binary search trees, rotations and amortised analysis', (SELECT id FROM subjects LIMIT 1), 'draft', 1800, '["mcq","typed"]', id
     FROM users WHERE reg_id = 'EMP014'`);
await db.query('INSERT INTO questions (test_id, position, kind, body, options, answer_idx) VALUES (?, 1, ?, ?, ?, 0)',
  [longQuiz.insertId, 'mcq', 'Antidisestablishmentarianism_'.repeat(6), JSON.stringify(['x'.repeat(90), 'short'])]);

// The checks above run faster than any person and use up one account's requests per minute,
// so the layout checks below sign in as a second faculty member.
await add('EMP099', 'faculty', 'Layout Check', 0);
{
  const page = await newPage();
  await signIn(page, 'EMP099');
  await page.waitForURL(/\/faculty$/);
  facultyState = await page.context().storageState();
  await page.context().close();
}

for (const width of [320, 375, 768, 1280]) {
  await check(`quiz screens at ${width}px`, async () => {
    const page = await asFaculty(width);
    await page.goto(`${origin}/faculty/quizzes`);
    await page.locator('article.quiz').first().waitFor();
    await overflow(page);
    await shot(page, `quizzes-${width}`);
    await page.goto(`${origin}/faculty/quizzes/${longQuiz.insertId}`);
    await page.locator('.question').waitFor();
    await overflow(page);
    await shot(page, `question-list-${width}`);
    await page.goto(`${origin}/faculty/quizzes`);
    await page.getByRole('button', { name: 'New quiz' }).click();
    for (const step of ['1. Basics', '4. Fairness']) await sheet(page).getByRole('button', { name: step }).click().catch(() => {});
    const wide = await sheet(page).locator('.sheet-body').evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(wide <= 0, `wizard scrolls sideways by ${wide}px`);
    await shot(page, `wizard-${width}`);
    await done(page);
  });
}

/* ---------- Milestone 4: the student takes quizzes ---------- */
const [[teacher]] = await db.query("SELECT id FROM users WHERE reg_id = 'EMP014'");
const [[anySubject]] = await db.query('SELECT id FROM subjects LIMIT 1');
const examQuiz = async (title, { proctored = 'warnings', attempts = 2, minSubmit = 0, report = 1, minutes = 20 } = {}) => {
  const [made] = await db.query(
    `INSERT INTO tests (title, subject_id, status, duration_sec, min_submit_sec, max_attempts, proctored, allow_report, question_types, created_by)
     VALUES (?, ?, 'live', ?, ?, ?, ?, ?, '["mcq","tf","typed"]', ?)`,
    [title, anySubject.id, minutes * 60, minSubmit, attempts, proctored, report, teacher.id],
  );
  await db.query(
    `INSERT INTO questions (test_id, position, kind, body, options, answer_idx, accepted, explanation) VALUES
     (?, 1, 'mcq', 'Which structure is first in, first out?', '["Stack","Queue","Tree","Set"]', 1, NULL, 'A queue serves in order, so π ≤ 4 here.'),
     (?, 2, 'tf', 'A stack is last in, first out.', '["True","False"]', 0, NULL, NULL),
     (?, 3, 'typed', 'What is 2 + 3?', NULL, NULL, '["5"]', NULL),
     (?, 4, 'mcq', 'Which operation removes from a stack?', '["pop","peek"]', 0, NULL, NULL)`,
    [made.insertId, made.insertId, made.insertId, made.insertId],
  );
  await db.query('UPDATE tests SET shuffle_questions = 0 WHERE id = ?', [made.insertId]);
  return made.insertId;
};
await db.query('UPDATE tests SET deleted_at = UTC_TIMESTAMP() WHERE deleted_at IS NULL');
const flow = await examQuiz('Queues and stacks');
await add('22CS050', 'student', 'Layout Student', 0);

const asStudent = async (regId = '22CS045', width = 1280, dark = false) => {
  const page = await newPage(width, dark);
  await signIn(page, regId);
  await page.waitForURL(/\/student$/);
  return page;
};
const chip = (page, n) => page.locator('.ex-strip .ex-chip').nth(n - 1);
const colour = (locator) => locator.evaluate((el) => getComputedStyle(el).backgroundColor);
const rgb = { green: 'rgb(27, 122, 74)', yellow: 'rgb(245, 189, 31)', red: 'rgb(200, 54, 61)', purple: 'rgb(139, 47, 181)' };
const setHidden = (page, hidden) => page.evaluate((value) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const submitNow = async (page) => {
  await page.getByRole('button', { name: 'Review & submit' }).click();
  await sheet(page).getByRole('button', { name: 'Submit quiz' }).click();
  await page.waitForURL(/\/student\/results\//);
};

const until = async (what, fn, ms = 40_000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
};

/** Closes the "new badge" pop-up, however many badges it has to announce. */
const meetBadges = async (page) => {
  const popup = page.locator('dialog.sheet[open]', { hasText: 'A new badge' });
  await popup.waitFor();
  while (await popup.count()) await popup.getByRole('button', { name: /^(Nice|Next)$/ }).click();
};

let student;
await check('student list shows the live quiz, and Begin needs consent', async () => {
  student = await asStudent();
  await student.goto(`${origin}/student/quizzes`);
  const live = card(student, 'Queues and stacks');
  await live.getByText('LIVE NOW').waitFor();
  assert.equal(await student.locator('.nav-item .count').innerText(), 'Live');
  await live.getByRole('link', { name: 'Begin proctored exam' }).click();
  await student.getByText('3 warnings submit your paper').waitFor();
  const begin = student.getByRole('button', { name: 'Begin' });
  assert.ok(await begin.isDisabled());
  await shot(student, 'student-start');
  await student.getByLabel('I have read the rules').check();
  await begin.click();
  await student.waitForURL(/\/student\/exam\/\d+$/);
  await student.locator('.ex-paper').waitFor();
  assert.equal(await student.locator('.sidebar').count(), 0, 'no sidebar in the exam');
});

await check('question colours: red not visited, yellow not answered, green answered, purple flagged', async () => {
  const page = student;
  assert.deepEqual([await colour(chip(page, 1)), await colour(chip(page, 2))], [rgb.yellow, rgb.red]);
  await page.getByRole('button', { name: 'Queue' }).click();
  assert.equal(await colour(chip(page, 1)), rgb.green);
  // With no submit lock, a save must never show one, not even for a moment.
  await page.getByText(/^Saved \d/).waitFor();
  assert.equal(await page.getByText(/Submit unlocks/).count(), 0);
  await page.getByRole('button', { name: 'Save & next' }).click();
  await page.getByRole('button', { name: 'Flag for review' }).click();
  assert.equal(await colour(chip(page, 2)), rgb.purple);
  // Keys: choose option 1, then move with the arrows.
  await page.locator('.ex-paper').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('1');
  assert.equal(await chip(page, 2).locator('i').count(), 1, 'flagged and answered shows a green dot');
  await page.keyboard.press('ArrowRight');
  await page.getByLabel('Your answer').fill('5');
  await page.keyboard.press('ArrowLeft');
  assert.ok(await page.getByLabel('Your answer').isVisible(), 'arrows move the cursor while typing');
  assert.deepEqual([await colour(chip(page, 3)), await colour(chip(page, 4))], [rgb.green, rgb.red]);
  await page.getByRole('button', { name: /^Not visited/ }).click();
  assert.equal(await page.locator('.ex-strip .ex-chip').count(), 1);
  await page.getByRole('button', { name: /^All/ }).click();
  await shot(page, 'student-exam');
});

await check('answers survive a reload and an offline spell', async () => {
  const page = student;
  await page.getByText(/^Saved \d/).waitFor();
  await page.reload();
  await page.getByLabel('Your answer').waitFor();
  assert.equal(await page.getByLabel('Your answer').inputValue(), '5');
  assert.equal(await colour(chip(page, 1)), rgb.green);
  assert.equal(await page.getByText(/Warning \d of 3/).count(), 0, 'a reload is not a warning');
  await page.context().setOffline(true);
  await page.getByLabel('Your answer').fill('6');
  await page.getByText('Offline. Will save when you reconnect.').waitFor();
  await page.context().setOffline(false);
  await page.getByText(/^Saved \d/).waitFor();
  const [[{ state }]] = await db.query('SELECT state FROM test_attempts WHERE test_id = ?', [flow]);
  assert.ok(Object.values((typeof state === 'string' ? JSON.parse(state) : state).answers).includes('6'));
  await page.getByLabel('Your answer').fill('5');
});

await check('leaving the tab warns, and the review list leads back to questions', async () => {
  const page = student;
  await setHidden(page, true);
  await page.waitForTimeout(300);
  await setHidden(page, false);
  await page.getByText('Warning 1 of 3.').waitFor();
  await sheet(page).getByRole('button', { name: 'Back to the quiz' }).click();
  await page.getByText('Warnings: 1 of 3').waitFor();
  await page.getByRole('button', { name: 'Review & submit' }).click();
  await sheet(page).getByText('1 question has no answer').waitFor();
  await page.waitForTimeout(300);
  await shot(page, 'student-review');
  await sheet(page).getByRole('button', { name: /^Question 4/ }).click();
  await page.getByText('Question 4 of 4').waitFor();
});

await check('submit shows the result; the report waits for the last attempt', async () => {
  const page = student;
  await submitNow(page);
  await page.getByText('You submitted your quiz').waitFor();
  assert.match(await page.locator('.ex-score').innerText(), /3\s*\/ 4/);
  await page.locator('.ex-stat', { hasText: '+45 XP' }).waitFor();
  await page.locator('.rw-earned', { hasText: '+45 XP earned' }).getByText('45 XP. 55 to level 2').waitFor();
  await page.getByText('The report opens after your last attempt').waitFor();
  assert.equal(await page.getByRole('button', { name: /Download report/ }).count(), 0);
  // The first quiz earns a badge, announced once.
  await sheet(page).getByText('Quiz Starter, Bronze').waitFor();
  await shot(page, 'student-unlock');
  await meetBadges(page);
  await until('the badge to be marked seen', async () => (await db.query('SELECT MIN(seen_tier) AS n FROM user_badges'))[0][0].n > 0);
  await page.reload();
  await page.locator('.rw-earned').waitFor();
  assert.equal(await sheet(page).count(), 0, 'a seen badge does not pop up again');
  await shot(page, 'student-result');
  // Going back does not reopen the exam.
  await page.goto(`${origin}/student/quizzes`);
  await page.getByRole('button', { name: /^Done/ }).click();
  await card(page, 'Queues and stacks').getByText('best score, 75%').waitFor();
});

await check('three warnings submit the second attempt, then the report downloads in three formats', async () => {
  const page = student;
  await card(page, 'Queues and stacks').getByRole('link', { name: /Take again/ }).click();
  await page.getByLabel('I have read the rules').check();
  await page.getByRole('button', { name: 'Begin' }).click();
  await page.locator('.ex-paper').waitFor();
  for (let i = 1; i <= 3; i += 1) {
    await setHidden(page, true);
    await page.waitForTimeout(200);
    await setHidden(page, false);
    if (i < 3) {
      await sheet(page).getByRole('button', { name: 'Back to the quiz' }).click();
      await page.waitForTimeout(3100); // one leaving is counted once
    }
  }
  await page.waitForURL(/\/student\/results\//);
  await page.getByText('Submitted automatically after 3 warnings').waitFor();
  for (const [label, ext, signature] of [['Excel (.xlsx)', 'xlsx', 'PK'], ['PDF', 'pdf', '%PDF'], ['Word (.docx)', 'docx', 'PK']]) {
    await page.getByRole('button', { name: /Download report/ }).click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: label }).click()]);
    assert.equal(download.suggestedFilename(), `Queues and stacks - 22CS045.${ext}`);
    const bytes = readFileSync(await download.path());
    assert.equal(bytes.subarray(0, signature.length).toString(), signature, ext);
    assert.ok(bytes.length > 800, `${ext} is empty`);
    if (shots) await download.saveAs(join(shots, `report.${ext}`));
  }
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

await check('submit lock counts down, and time running out submits by itself', async () => {
  const locked = await examQuiz('Locked and short', { proctored: 'off', attempts: 1, minSubmit: 600, minutes: 20 });
  const page = await asStudent();
  await page.goto(`${origin}/student/quizzes/${locked}`);
  await page.getByLabel('I have read the rules').check();
  await page.getByRole('button', { name: 'Begin' }).click();
  await page.getByRole('button', { name: /Submit unlocks in (9|10):\d\d/ }).waitFor();
  assert.equal(await page.getByText(/Warnings:/).count(), 0, 'no warnings when proctoring is off');
  await page.getByRole('button', { name: 'Queue' }).click();
  await page.getByText(/^Saved \d/).waitFor();
  // Leave six seconds on the clock.
  await db.query('UPDATE test_attempts SET started_at = UTC_TIMESTAMP(3) - INTERVAL 1194 SECOND WHERE test_id = ?', [locked]);
  await page.reload();
  await page.locator('.ex-timer.red').waitFor();
  await page.waitForURL(/\/student\/results\//, { timeout: 20_000 });
  await page.getByText('Time ran out').waitFor();
  assert.match(await page.locator('.ex-score').innerText(), /1\s*\/ 4/);
  assert.deepEqual(page.errors.filter((text) => !/ERR_INTERNET_DISCONNECTED/.test(text)), []);
  await page.context().close();
});

const layoutQuiz = await examQuiz('A very long quiz title about balanced binary search trees, rotations and amortised analysis', { proctored: 'full' });
await db.query("UPDATE questions SET body = ?, options = ? WHERE test_id = ? AND position = 1",
  ['Antidisestablishmentarianism_'.repeat(6), JSON.stringify(['x'.repeat(90), 'short']), layoutQuiz]);
let layoutAttempt;
let layoutResult;
await check('a second student finishes a quiz with nothing answered', async () => {
  const page = await asStudent('22CS050');
  await page.goto(`${origin}/student/quizzes/${flow}`);
  await page.getByLabel('I have read the rules').check();
  await page.getByRole('button', { name: 'Begin' }).click();
  await page.locator('.ex-paper').waitFor();
  await submitNow(page);
  layoutResult = page.url().split('/').pop();
  await page.context().close();
});

for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`student screens at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const page = await asStudent('22CS050', width, dark);
      const see = async (path, ready, name) => {
        if (path) await page.goto(`${origin}${path}`);
        await page.locator(ready).first().waitFor();
        await overflow(page);
        await shot(page, `${name}-${dark ? 'dark' : 'light'}-${width}`);
      };
      await see('/student/quizzes', 'article.quiz', 'my-quizzes');
      if (!layoutAttempt) {
        await see(`/student/quizzes/${layoutQuiz}`, '.ex-rules', 'start');
        await page.getByLabel('I have read the rules').check();
        await page.getByRole('button', { name: 'Begin' }).click();
        await page.waitForURL(/\/student\/exam\//);
        layoutAttempt = page.url().split('/').pop();
      }
      await see(`/student/exam/${layoutAttempt}`, '.ex-paper', 'exam');
      await see(`/student/results/${layoutResult}`, '.ex-score', 'result');
      await page.context().close();
    });
  }
}

/* ---------- Milestone 5: head counts, ranking, attempts, downloads and reports ---------- */
// A third faculty account, again to stay under the per-account request limit.
await add('EMP101', 'faculty', 'Results Check', 0);
{
  const page = await newPage();
  await signIn(page, 'EMP101');
  await page.waitForURL(/\/faculty$/);
  facultyState = await page.context().storageState();
  await page.context().close();
}
await add('22CS060', 'student', 'Tara Taking', 0);
await add('22CS061', 'student', 'Lalit Left', 0);
await add('22CS062', 'student', 'Nisha Nothing', 0);
const userId = async (regId) => (await db.query('SELECT id FROM users WHERE reg_id = ?', [regId]))[0][0].id;
const [flowQuestions] = await db.query('SELECT id, kind FROM questions WHERE test_id = ? ORDER BY position', [flow]);
const openAttempt = async (regId, minutesQuiet) => db.query(
  `INSERT INTO test_attempts (test_id, user_id, attempt_no, paper, state, started_at, last_seen_at)
   VALUES (?, ?, 1, ?, ?, UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE, UTC_TIMESTAMP(3) - INTERVAL ? MINUTE)`,
  [flow, await userId(regId), JSON.stringify(flowQuestions.map((q) => ({ q: q.id, k: q.kind, o: q.kind === 'typed' ? null : [0, 1] }))),
    JSON.stringify({ answers: { [flowQuestions[0].id]: 1 }, flags: [], visited: [], at: 0, rev: 1, srv: {} }), minutesQuiet],
);
await openAttempt('22CS060', 0);
await openAttempt('22CS061', 4);

const grab = async (page, start, name, signature) => {
  const [download] = await Promise.all([page.waitForEvent('download'), start()]);
  assert.equal(download.suggestedFilename(), name);
  const bytes = readFileSync(await download.path());
  assert.equal(bytes.subarray(0, signature.length).toString(), signature, name);
  assert.ok(bytes.length > 800, `${name} is empty`);
  if (shots) await download.saveAs(join(shots, name));
  return bytes;
};
const sheetRows = (bytes, name) => XLSX.utils.sheet_to_json(XLSX.read(bytes).Sheets[name], { header: 1, defval: '' });
const FILES = [['Excel (.xlsx)', 'xlsx', 'PK'], ['PDF', 'pdf', '%PDF'], ['Word (.docx)', 'docx', 'PK']];

await check('dashboard tiles open the three lists, ranked, with search', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty`);
  const quiz = card(page, 'Queues and stacks');
  await quiz.getByRole('button', { name: /^Taking now: 1,/ }).waitFor();
  await quiz.getByRole('button', { name: /^Submitted: 2,/ }).waitFor();
  await shot(page, 'dashboard');
  await quiz.getByRole('button', { name: /^Submitted/ }).click();
  const rows = sheet(page).locator('.fc-row');
  await rows.first().waitFor();
  assert.match(await rows.nth(0).innerText(), /Riya Kulkarni[\s\S]*Gold[\s\S]*3 \/ 4/);
  assert.match(await rows.nth(1).innerText(), /Layout Student[\s\S]*Silver/);
  await shot(page, 'panel-submitted');
  // A searched student keeps their true place.
  await sheet(page).getByLabel('Search by name or ID').fill('22cs050');
  await page.waitForFunction(() => document.querySelectorAll('dialog[open] .fc-row').length === 1);
  assert.match(await rows.first().innerText(), /Silver/);
  await sheet(page).getByLabel('Search by name or ID').fill('');
  await sheet(page).getByRole('tab', { name: /^Taking now/ }).click();
  await sheet(page).getByText('1 of 4 answered').waitFor();
  assert.match(await rows.first().innerText(), /Tara Taking[\s\S]*left/);
  await shot(page, 'panel-taking');
  await sheet(page).getByRole('tab', { name: /^Not started/ }).click();
  await sheet(page).locator('.fc-row', { hasText: 'Lalit Left' }).getByText('Started, left').waitFor();
  await sheet(page).locator('.fc-row', { hasText: 'Nisha Nothing' }).getByText('Not started').waitFor();
  await done(page);
});

await check('attempts: give and take back an extra attempt, for one and for several', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/quizzes`);
  const more = page.getByRole('button', { name: 'More actions for Queues and stacks' });
  // A menu closes when the page scrolls, so finish scrolling to its button before opening it.
  await more.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await more.click();
  await page.getByRole('menuitem', { name: 'Attempts' }).click();
  const riya = sheet(page).locator('.fc-row', { hasText: 'Riya Kulkarni' });
  await riya.getByText('2 used of 2').waitFor();
  assert.ok(await riya.getByRole('button', { name: /^Remove an attempt/ }).isDisabled(), 'nothing to take back yet');
  await riya.getByRole('button', { name: /one more attempt/ }).click();
  await riya.getByText('2 used of 3').waitFor();
  await riya.getByRole('button', { name: /^Remove an attempt/ }).click();
  await riya.getByText('2 used of 2').waitFor();
  await sheet(page).getByLabel('Select Nisha Nothing').check();
  await sheet(page).getByLabel('Select Lalit Left').check();
  await sheet(page).getByText('2 selected').waitFor();
  await shot(page, 'attempts');
  await sheet(page).getByRole('button', { name: 'Give 1 more' }).click();
  await sheet(page).locator('.fc-row', { hasText: 'Nisha Nothing' }).getByText('0 used of 3').waitFor();
  const [[{ n }]] = await db.query('SELECT SUM(extra) AS n FROM test_attempt_grants WHERE test_id = ?', [flow]);
  assert.equal(Number(n), 2);
  await done(page);
});

await check('results download: Excel by default, PDF and Word from the drop-down', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/quizzes`);
  const quiz = card(page, 'Queues and stacks');
  const bytes = await grab(page, () => quiz.getByRole('button', { name: /^Results for/ }).click(), 'Queues and stacks - results.xlsx', 'PK');
  const rows = sheetRows(bytes, 'Results');
  assert.deepEqual(rows[0].slice(0, 7), ['Roll no', 'Student', 'Q1', 'Q2', 'Q3', 'Q4', 'Score']);
  assert.deepEqual(rows[1].slice(0, 6), ['Answer key', '', 'B', 'True', '5', 'A']);
  assert.deepEqual([rows[2][0], rows[2][6], rows[3][0], rows[3][6]], ['22CS045', 3, '22CS050', 0]);
  const absent = rows.findIndex((row) => row[0] === 'Did not attempt');
  assert.ok(absent > 3, 'students who did not attempt are listed at the end');
  assert.ok(rows.slice(absent + 1).some((row) => row[0] === '22CS062'));
  for (const [label, ext, signature] of FILES.slice(1)) {
    await quiz.getByRole('button', { name: /^Choose a results format/ }).click();
    await grab(page, () => page.getByRole('menuitem', { name: label }).click(), `Queues and stacks - results.${ext}`, signature);
  }
  await done(page);
});

await check('reports: pick quizzes, read the three views, export three formats', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/reports`);
  assert.ok(await page.getByRole('button', { name: 'Export the report' }).isDisabled());
  assert.equal(await page.getByLabel('Pass mark %').inputValue(), '40');
  await page.getByRole('checkbox', { name: /Queues and stacks/ }).check();
  await page.getByRole('checkbox', { name: /Locked and short/ }).check();
  await page.getByRole('button', { name: 'Show report' }).click();
  const row = (text) => page.locator('.fc-sheet tbody tr', { hasText: text });
  assert.match(await row('Queues and stacks').innerText(), /2\s+38%\s+75%\s+50%/);
  await shot(page, 'reports');
  await page.getByRole('tab', { name: 'By student' }).click();
  assert.match(await row('22CS045').innerText(), /Riya Kulkarni\s+25%\s+75%|Riya Kulkarni\s+75%\s+25%/);
  await page.getByRole('tab', { name: 'Hardest questions' }).click();
  await row('Which operation').first().waitFor();
  const name = `Quiz report ${new Date().toISOString().slice(0, 10)}`;
  for (const [label, ext, signature] of FILES) {
    await page.getByRole('button', { name: 'Export the report' }).click();
    const bytes = await grab(page, () => page.getByRole('menuitem', { name: label }).click(), `${name}.${ext}`, signature);
    if (ext === 'xlsx') assert.deepEqual(XLSX.read(bytes).SheetNames, ['By quiz', 'By student', 'Hardest questions']);
  }
  // Changing a choice clears the report, so an export never differs from the screen.
  await page.getByLabel('Year').selectOption('2');
  assert.equal(await page.locator('.fc-sheet').count(), 0);
  await done(page);
});

await check('a closed quiz moves to Recently closed, with Missed on its card', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty`);
  await card(page, 'Locked and short').getByRole('button', { name: 'Close quiz' }).click();
  await sheet(page).getByRole('button', { name: 'Close quiz' }).click();
  const row = page.locator('.fc-closed li', { hasText: 'Locked and short' });
  await row.getByText('25%').waitFor();
  await row.getByRole('button', { name: /^Results for/ }).waitFor();
  await page.goto(`${origin}/faculty/quizzes`);
  await card(page, 'Locked and short').getByRole('button', { name: /^Missed: \d+,/ }).waitFor();
  await done(page);
});

await check('student home leads to the Quizzes page', async () => {
  const page = await asStudent('22CS062');
  await page.getByRole('link', { name: /^All quizzes/ }).click();
  await page.waitForURL(/\/student\/quizzes$/);
  await page.context().close();
});

// Long names, to stress the layouts.
await db.query("UPDATE users SET name = 'Venkatanarasimharajuvaripeta Subrahmanyeswara Sai Krishna' WHERE reg_id = '22CS050'");
const inside = async (locator, what) => {
  const wide = await locator.evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(wide <= 0, `${what} scrolls sideways by ${wide}px`);
};
for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`results screens at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const page = await context.newPage();
      page.errors = [];
      page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('response', (r) => r.status() === 429 && console.log(`429 ${new URL(r.url()).pathname} (${results.length} checks done)`));
  page.on('request', (r) => r.url().includes('/api/') && (apiCalls += 1));
      const mode = `${dark ? 'dark' : 'light'}-${width}`;
      await page.goto(`${origin}/faculty`);
      await page.locator('.fc-closed li').first().waitFor();
      await overflow(page);
      await shot(page, `dashboard-${mode}`);
      await card(page, 'Queues and stacks').getByRole('button', { name: /^Submitted/ }).click();
      await sheet(page).locator('.fc-row').first().waitFor();
      await inside(sheet(page).locator('.sheet-body'), 'side panel');
      await shot(page, `panel-${mode}`);
      await sheet(page).getByRole('button', { name: 'Close' }).click();
      await card(page, 'Queues and stacks').getByRole('button', { name: /^More actions/ }).click();
      await page.getByRole('menuitem', { name: 'Attempts' }).click();
      await sheet(page).locator('.fc-row').first().waitFor();
      await sheet(page).getByLabel('Select Riya Kulkarni').check();
      await inside(sheet(page).locator('.sheet-body'), 'attempts');
      await shot(page, `attempts-${mode}`);
      await sheet(page).getByRole('button', { name: 'Close' }).click();
      await page.goto(`${origin}/faculty/quizzes`);
      await page.locator('article.quiz').first().waitFor();
      await overflow(page);
      await shot(page, `quiz-cards-${mode}`);
      await page.goto(`${origin}/faculty/reports`);
      await page.getByRole('checkbox', { name: /Queues and stacks/ }).check();
      await page.getByRole('button', { name: 'Show report' }).click();
      await page.locator('.fc-sheet').waitFor();
      await overflow(page);
      await shot(page, `reports-${mode}`);
      await page.getByRole('tab', { name: 'By student' }).click();
      await overflow(page);
      assert.deepEqual(page.errors, []);
      await context.close();
    });
  }
}

/* ---------- Milestone 6: camera, screen rules, review and the integrity report ---------- */
await db.query('UPDATE tests SET deleted_at = UTC_TIMESTAMP() WHERE deleted_at IS NULL');
const watchedQuiz = await examQuiz('Watched paper', { proctored: 'full', attempts: 1 });
// Short times so the checks fire quickly here; strict fullscreen to see the cover.
await db.query('UPDATE tests SET proctor_custom = ? WHERE id = ?',
  [JSON.stringify({ fullscreen: 'strict', clipboard: 'record', photos: 3, checks: { noFace: { on: true, seconds: 2, tell: true } } }), watchedQuiz]);
await add('22CS070', 'student', 'Camera Student', 0);
await add('22CS071', 'student', 'Blocked Student', 0);
const eventsOf = async (quizId) => (await db.query(
  'SELECT e.type FROM proctor_events e JOIN test_attempts a ON a.id = e.attempt_id WHERE a.test_id = ? ORDER BY e.id', [quizId]))[0].map((row) => row.type);

await check('check files come from this server, compressed and kept by the browser', async () => {
  const wasm = await fetch(`${origin}/proctor/0.10.21/wasm/vision_wasm_internal.wasm`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.deepEqual([wasm.status, wasm.headers.get('content-type'), wasm.headers.get('content-encoding')], [200, 'application/wasm', 'gzip']);
  assert.match(wasm.headers.get('cache-control'), /immutable/);
  const model = await fetch(`${origin}/proctor/0.10.21/models/blaze_face_short_range.tflite`);
  assert.equal((await model.arrayBuffer()).byteLength, 229_746);
  const missing = await fetch(`${origin}/proctor/0.10.21/models/nothing.tflite`, { headers: { Accept: '*/*' } });
  assert.equal(missing.status, 404);
  const policy = (await fetch(`${origin}/`)).headers.get('content-security-policy');
  assert.match(policy, /script-src 'self' 'wasm-unsafe-eval'/);
});

await check('a blocked camera is explained, and a quiz that needs it cannot begin', async () => {
  const page = await newPage(375);
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
  });
  await signIn(page, '22CS071');
  await page.waitForURL(/\/student$/);
  await page.goto(`${origin}/student/quizzes/${watchedQuiz}`);
  await page.locator('.ex-check', { hasText: 'The camera is blocked' }).waitFor();
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  await page.getByLabel('I have read the rules').check();
  assert.ok(await page.getByRole('button', { name: 'Begin' }).isDisabled());
  await overflow(page);
  await shot(page, 'start-blocked-375');
  await page.context().close();
});

let watched;
await check('start screen: camera preview, both models load, and the rules say what is saved', async () => {
  watched = await asStudent('22CS070');
  watched.violationsSeen = [];
  watched.on('console', (m) => /Content Security Policy/i.test(m.text()) && watched.errors.push(m.text()));
  await watched.goto(`${origin}/student/quizzes/${watchedQuiz}`);
  await watched.getByText('Up to 3 photos may be saved').waitFor();
  await watched.getByText('No video is recorded or sent.').waitFor();
  await watched.getByText('Camera is on').waitFor();
  await watched.getByText('Face check is ready').waitFor({ timeout: 60_000 });
  await watched.getByText('Phone check is ready').waitFor({ timeout: 60_000 });
  assert.ok(await watched.locator('.pr-cam video').evaluate((video) => video.videoWidth > 0));
  await shot(watched, 'start-camera');
  await watched.getByLabel('I have read the rules').check();
  await watched.getByRole('button', { name: 'Begin' }).click();
  await watched.waitForURL(/\/student\/exam\/\d+$/);
  await watched.locator('.ex-paper').waitFor();
  assert.ok(await watched.evaluate(() => Boolean(document.fullscreenElement)), 'Begin goes fullscreen');
});

await check('the exam notices no face, records it and saves photos', async () => {
  // Chromium's pretend camera shows a test pattern with no face in it.
  await watched.locator('.pr-notice', { hasText: 'No face in view' }).waitFor({ timeout: 40_000 });
  await watched.locator('.pr-cam em', { hasText: 'No face' }).waitFor();
  await shot(watched, 'exam-camera');
  await until('the no-face event', async () => (await eventsOf(watchedQuiz)).includes('no_face'));
  await until('the first photo', async () => (await db.query('SELECT COUNT(*) AS n FROM proctor_captures'))[0][0].n > 0);
  const [[photo]] = await db.query('SELECT file_name AS name, bytes, reason FROM proctor_captures ORDER BY id LIMIT 1');
  const data = readFileSync(join(config.photoDir, photo.name));
  assert.deepEqual([data[0], data[1], data.length], [0xff, 0xd8, photo.bytes]);
  assert.ok(data.length <= 250 * 1024);
});

await check('paste and right-click are blocked and recorded', async () => {
  const blocked = await watched.evaluate(() => {
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    document.querySelector('.ex-paper').dispatchEvent(menu);
    return menu.defaultPrevented;
  });
  assert.ok(blocked);
  await watched.getByText('Copy, paste and right-click are off during this quiz.').waitFor();
  await until('the clipboard event', async () => (await eventsOf(watchedQuiz)).includes('clipboard'));
});

await check('strict fullscreen: leaving covers the paper, counts one warning, and returning uncovers it', async () => {
  await watched.evaluate(() => document.exitFullscreen());
  await watched.getByText('Return to fullscreen to carry on').waitFor();
  await watched.getByText('Warning 1 of 3.').waitFor();
  assert.equal(await watched.locator('.ex-paper').count(), 0);
  assert.equal(await watched.locator('.ex-strip').count(), 0);
  await shot(watched, 'exam-cover');
  await watched.getByRole('button', { name: 'Return to fullscreen' }).click();
  await watched.locator('.ex-paper').waitFor();
  assert.equal(await watched.locator('dialog[open]').count(), 0);
  await watched.getByText('Warnings: 1 of 3').waitFor();
});

await check('submitting leaves fullscreen and stops the camera', async () => {
  const track = await watched.evaluateHandle(() => document.querySelector('.pr-cam video').srcObject.getVideoTracks()[0]);
  await submitNow(watched);
  await until('fullscreen to end', async () => watched.evaluate(() => !document.fullscreenElement));
  await until('the camera to stop', async () => (await track.evaluate((item) => item.readyState)) === 'ended', 8000);
  assert.deepEqual(watched.errors, []);
  await watched.context().close();
});

await check('faculty can tune each check in the wizard', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/quizzes`);
  await page.getByRole('button', { name: 'New quiz' }).click();
  await sheet(page).getByLabel('Subject').selectOption({ index: 1 });
  await sheet(page).getByLabel('Title').fill('Tuned quiz');
  await sheet(page).getByRole('button', { name: '5. Proctoring' }).click();
  await sheet(page).getByRole('radio', { name: /^Full/ }).check();
  await sheet(page).getByRole('button', { name: 'Change what it checks' }).click();
  await sheet(page).getByRole('group', { name: 'Fullscreen' }).getByRole('button', { name: 'Strict' }).click();
  await sheet(page).getByRole('switch', { name: 'Phone in view' }).click();
  await sheet(page).getByLabel('Photos per attempt').fill('5');
  await inside(sheet(page).locator('.sheet-body'), 'wizard options');
  await shot(page, 'wizard-checks');
  await sheet(page).getByRole('button', { name: 'Save draft' }).click();
  await page.getByText('Saved as a draft').waitFor();
  const [[row]] = await db.query("SELECT proctor_custom AS custom FROM tests WHERE title = 'Tuned quiz'");
  const custom = typeof row.custom === 'string' ? JSON.parse(row.custom) : row.custom;
  assert.deepEqual([custom.fullscreen, custom.photos, custom.checks.phone.on], ['strict', 5, false]);
  await done(page);
});

await check('proctoring review: levels, one attempt with photos and timeline, export, backup and clear', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/proctoring`);
  const row = page.locator('.pr-row', { hasText: 'Camera Student' });
  await row.waitFor();
  assert.match(await row.innerText(), /1 warning[\s\S]*No face seen/);
  await page.getByText(/^Photos: .+ of 100 MB$/).waitFor();
  await shot(page, 'review');
  await row.click();
  await sheet(page).locator('.pr-time').getByText('Left fullscreen (warning 1)').waitFor();
  await sheet(page).locator('.pr-time').getByText(/^No face in view for \d+ s$/).waitFor();
  await sheet(page).locator('.pr-time').getByText('Tried to open the right-click menu').waitFor();
  await until('the photo to show', async () => sheet(page).locator('.pr-photos img').first().evaluate((img) => img.naturalWidth > 0));
  await inside(sheet(page).locator('.sheet-body'), 'attempt panel');
  await shot(page, 'review-attempt');
  await sheet(page).getByRole('button', { name: 'Close' }).click();

  const excel = await grab(page, () => page.getByRole('button', { name: 'Export the integrity report to Excel' }).click(), 'Integrity report - Watched paper.xlsx', 'PK');
  assert.ok(sheetRows(excel, 'Attempts').some((line) => line[1] === 'Camera Student'));
  await page.getByRole('button', { name: 'Choose an export format' }).click();
  await grab(page, () => page.getByRole('menuitem', { name: 'PDF' }).click(), 'Integrity report - Watched paper.pdf', '%PDF');

  const [backup] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Backup all (.zip)' }).click()]);
  const zip = readFileSync(await backup.path());
  assert.match(backup.suggestedFilename(), /^proctoring-photos-\d{4}-\d\d-\d\d\.zip$/);
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  assert.ok(zip.includes('manifest.csv'));

  await page.getByRole('button', { name: 'Clear photos' }).click();
  await sheet(page).getByLabel('Which photos').selectOption('all');
  await sheet(page).getByText(/^This removes \d+ photos?/).waitFor();
  const remove = sheet(page).getByRole('button', { name: /^Remove/ });
  assert.ok(await remove.isDisabled());
  await sheet(page).getByLabel('Type DELETE to confirm').fill('DELETE');
  await remove.click();
  await page.getByText(/^Removed \d+ photos?$/).waitFor();
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM proctor_captures'))[0][0].n, 0);
  assert.equal(readdirSync(config.photoDir).length, 0);
  await done(page);
});

await add('EMP150', 'faculty', 'Review Check', 0);
{
  const page = await newPage();
  await signIn(page, 'EMP150');
  await page.waitForURL(/\/faculty$/);
  facultyState = await page.context().storageState();
  await page.context().close();
}
for (const width of [320, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`proctoring review at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const page = await context.newPage();
      page.errors = [];
      page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('response', (r) => r.status() === 429 && console.log(`429 ${new URL(r.url()).pathname} (${results.length} checks done)`));
  page.on('request', (r) => r.url().includes('/api/') && (apiCalls += 1));
      await page.goto(`${origin}/faculty/proctoring`);
      await page.locator('.pr-row').first().waitFor();
      await overflow(page);
      await shot(page, `review-${dark ? 'dark' : 'light'}-${width}`);
      await page.locator('.pr-row').first().click();
      await sheet(page).locator('.pr-time li').first().waitFor();
      await inside(sheet(page).locator('.sheet-body'), 'attempt panel');
      assert.deepEqual(page.errors, []);
      await context.close();
    });
  }
}

/* ---------- Milestone 7: XP, badges, leaderboards and the camera switch ---------- */
// A fresh faculty account and fresh students, with the points set so the places are known.
await add('EMP102', 'faculty', 'Rewards Check', 0);
{
  const page = await newPage();
  await signIn(page, 'EMP102');
  await page.waitForURL(/\/faculty$/);
  facultyState = await page.context().storageState();
  await page.context().close();
}
await add('22CS080', 'student', 'Rewa Rewards', 0);
await add('22CS081', 'student', 'Hidden Hari', 0);
await add('22CS082', 'student', 'Equal Esha', 0);
await db.query('DELETE FROM user_xp');
await db.query('INSERT INTO user_xp (user_id, xp) VALUES (?, 300), (?, 150)', [await userId('22CS081'), await userId('22CS082')]);
await db.query('INSERT INTO user_profiles (user_id, anonymous) VALUES (?, 1)', [await userId('22CS081')]);
const rankedQuiz = await examQuiz('Ranking paper', { proctored: 'off', attempts: 2, report: 0 });
await db.query('UPDATE tests SET show_leaderboard = 1 WHERE id = ?', [rankedQuiz]);

let rewa;
await check('home: level, streak, rank, what to do next, and recent scores', async () => {
  rewa = await asStudent('22CS080');
  await rewa.locator('.rw-stat', { hasText: 'Level 1' }).getByText('100 XP to level 2').waitFor();
  await rewa.locator('.rw-stat', { hasText: 'Streak' }).getByText('Best: 1 day').waitFor();
  await rewa.locator('.rw-stat', { hasText: 'Rank in year 2' }).getByText('Earn points to be ranked').waitFor();
  await rewa.getByRole('link', { name: 'Begin Ranking paper' }).click();
  await rewa.getByLabel('I have read the rules').check();
  await rewa.getByRole('button', { name: 'Begin' }).click();
  await rewa.locator('.ex-paper').waitFor();
  await rewa.getByRole('button', { name: 'Queue' }).click();
  await rewa.getByText(/^Saved \d/).waitFor();
  await submitNow(rewa);
  await meetBadges(rewa);
  await rewa.getByRole('link', { name: 'See your achievements' }).waitFor();
  await rewa.goto(`${origin}/student`);
  await rewa.locator('.rw-stat', { hasText: 'Rank in year 2' }).getByText('Among your year').waitFor();
  await rewa.getByRole('link', { name: 'Result of Ranking paper: 1 of 4' }).waitFor();
  assert.equal(await sheet(rewa).count(), 0);
  await shot(rewa, 'home');
});

await check('leaderboard: everyone by name, your own row is marked, tabs switch', async () => {
  await rewa.goto(`${origin}/student/leaderboard`);
  const rows = rewa.locator('.rw-row');
  await rows.nth(2).waitFor();
  // Hari once chose to hide their name; that choice is gone.
  assert.match(await rows.nth(0).innerText(), /Hidden Hari[\s\S]*300 XP/);
  assert.match(await rows.nth(1).innerText(), /Equal Esha[\s\S]*150 XP/);
  assert.match(await rows.nth(2).innerText(), /Rewa Rewards \(you\)[\s\S]*15 XP/);
  assert.equal(await rewa.getByText(/anonymous|hide your name/i).count(), 0);
  assert.equal(await rewa.getByRole('tab', { name: 'My year' }).getAttribute('aria-selected'), 'true');
  assert.equal(await rewa.getByRole('tab', { name: 'Everyone' }).count(), 0, 'students rank within their class only');
  await rows.nth(2).waitFor();
  await shot(rewa, 'leaderboard');
});

await check('leaderboard: a long list loads as you scroll, and your row stays on screen', async () => {
  const [made] = await db.query("SELECT id FROM users WHERE role = 'student' AND id NOT IN (SELECT user_id FROM user_xp) ORDER BY id");
  assert.ok(made.length > 0);
  // Enough students above to push the list past one page of 20.
  for (let i = 0; i < 24; i += 1) await add(`22CS9${String(i).padStart(2, '0')}`, 'student', `Filler ${String(i).padStart(2, '0')}`, 0);
  await db.query("INSERT INTO user_xp (user_id, xp) SELECT id, 1000 + id FROM users WHERE reg_id LIKE '22CS9%'");
  await rewa.setViewportSize({ width: 375, height: 700 });
  await rewa.reload();
  const own = rewa.locator('.rw-row.me');
  await own.waitFor();
  const onScreen = async () => {
    const box = await own.boundingBox();
    return box.y >= 0 && box.y + box.height <= 700;
  };
  assert.ok(await onScreen(), 'own row at the top of the page');
  await overflow(rewa);
  await shot(rewa, 'leaderboard-375');
  await until('every row to load', async () => {
    await rewa.mouse.wheel(0, 900);
    return (await rewa.locator('.rw-row').count()) === 27;
  });
  assert.ok(await onScreen(), 'own row after scrolling');
  await rewa.evaluate(() => window.scrollTo(0, 0));
  assert.ok(await onScreen(), 'own row back at the top');
  await rewa.setViewportSize({ width: 1280, height: 860 });
  await db.query("DELETE FROM users WHERE reg_id LIKE '22CS9%'");
});

await check('a closed quiz that allows it shows its ranking', async () => {
  await rewa.goto(`${origin}/student/quizzes`);
  await rewa.getByRole('button', { name: /^Done/ }).click();
  assert.equal(await rewa.getByRole('button', { name: 'Ranking for Ranking paper' }).count(), 0, 'not while it is open');
  await db.query("UPDATE tests SET status = 'completed' WHERE id = ?", [rankedQuiz]);
  await rewa.reload();
  await rewa.getByRole('button', { name: /^Done/ }).click();
  await rewa.getByRole('button', { name: 'Ranking for Ranking paper' }).click();
  await sheet(rewa).locator('.rw-row.me', { hasText: '1 / 4' }).waitFor();
  await inside(sheet(rewa).locator('.sheet-body'), 'ranking panel');
  await shot(rewa, 'quiz-ranking');
  await sheet(rewa).getByRole('button', { name: 'Close' }).click();
});

await check('achievements: a year of activity, badges, and choosing what to show', async () => {
  await rewa.goto(`${origin}/student/achievements`);
  await rewa.getByText('1 of 7 badges').waitFor();
  assert.equal(await rewa.locator('.rw-heat i').count(), 364);
  assert.equal(await rewa.locator('.rw-heat i.l2').count(), 1, 'today: signed in and finished one quiz');
  const tipInPanel = async () => {
    const panel = await rewa.locator('section[aria-labelledby="activity-heading"]').boundingBox();
    const tip = await rewa.locator('.rw-tip').boundingBox();
    assert.ok(tip.x >= panel.x && tip.x + tip.width <= panel.x + panel.width, 'the label stays inside the panel');
  };
  await rewa.locator('.rw-heat i.l2').hover();
  await rewa.locator('.rw-tip', { hasText: '1 quiz finished' }).waitFor();
  await tipInPanel();
  await rewa.locator('.rw-heat i').first().hover();
  await rewa.locator('.rw-tip', { hasText: 'No activity' }).waitFor();
  await tipInPanel();
  await rewa.getByRole('heading', { name: 'Activity' }).hover();
  await rewa.locator('.rw-tip').waitFor({ state: 'detached' });
  await rewa.getByText('0 of 5 shown beside your name').waitFor();
  const box = rewa.locator('.rw-badge', { hasText: 'Quiz Starter' }).getByLabel('Show beside my name');
  await box.check();
  await rewa.getByText('1 of 5 shown beside your name').waitFor();
  await until('the choice to be saved', async () => (await db.query('SELECT COUNT(*) AS n FROM user_badges WHERE shown = 1'))[0][0].n === 1);
  await rewa.reload();
  assert.ok(await rewa.locator('.rw-badge', { hasText: 'Quiz Starter' }).getByLabel('Show beside my name').isChecked());
  await shot(rewa, 'achievements');
  await rewa.goto(`${origin}/student/leaderboard`);
  await rewa.locator('.rw-row.me').getByRole('img', { name: 'Quiz Starter, Bronze' }).waitFor();
  await done(rewa);
});

await check('faculty leaderboard: real names, search, year filter and three kinds of export', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/leaderboard`);
  const rows = page.locator('.rw-row');
  await rows.nth(2).waitFor();
  assert.match(await rows.nth(0).innerText(), /Hidden Hari/);
  assert.equal(await page.getByText(/anonymous/i).count(), 0);
  await shot(page, 'standings');
  await page.getByLabel('Search by name or ID').fill('rewa');
  await page.getByText('1 student found').waitFor();
  assert.match(await rows.nth(0).innerText(), /^[\s\S]*3[\s\S]*Rewa Rewards/);
  await page.getByLabel('Year', { exact: true }).selectOption('3');
  await page.getByRole('heading', { name: 'Nothing matches' }).waitFor();
  await page.getByLabel('Year', { exact: true }).selectOption('');
  await page.getByLabel('Search by name or ID').fill('');
  await page.getByText('3 students with points').waitFor();
  const excel = await grab(page, () => page.getByRole('button', { name: 'Export the leaderboard to Excel' }).click(), 'Leaderboard.xlsx', 'PK');
  assert.deepEqual(sheetRows(excel, 'Leaderboard').slice(1).map((line) => line[2]), ['Hidden Hari', 'Equal Esha', 'Rewa Rewards']);
  for (const [label, ext, signature] of [['PDF', 'pdf', '%PDF'], ['Word (.docx)', 'docx', 'PK']]) {
    await page.getByRole('button', { name: 'Choose a leaderboard format' }).click();
    await grab(page, () => page.getByRole('menuitem', { name: label }).click(), `Leaderboard.${ext}`, signature);
  }
  await done(page);
});

await check('camera proctoring can be switched off for the whole app, and back on', async () => {
  const quiz = await examQuiz('Switch paper', { proctored: 'full', attempts: 1 });
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/settings`);
  const toggle = page.getByRole('switch', { name: 'Camera proctoring' });
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  await toggle.click();
  await page.getByText('1 unsaved change').waitFor();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Settings saved').waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  await shot(page, 'settings-camera-off');

  await page.goto(`${origin}/faculty/quizzes`);
  await page.getByRole('button', { name: 'New quiz' }).click();
  await sheet(page).getByLabel('Subject').selectOption({ index: 1 });
  await sheet(page).getByLabel('Title').fill('Never saved');
  await sheet(page).getByRole('button', { name: '5. Proctoring' }).click();
  await sheet(page).getByText('Camera proctoring is switched off in Settings.').waitFor();
  await shot(page, 'wizard-camera-off');
  await page.goto(`${origin}/faculty/proctoring`);
  await page.getByText('Camera proctoring is switched off. New attempts record warnings and screen rules only.').waitFor();

  const taker = await asStudent('22CS082');
  await taker.goto(`${origin}/student/quizzes/${quiz}`);
  await taker.locator('.ex-rules').waitFor();
  assert.equal(await taker.locator('.pr-cam').count(), 0, 'no camera is asked for');
  assert.equal(await taker.getByText(/photos? may be saved/).count(), 0);
  await taker.getByText('3 warnings submit your paper').waitFor();
  await done(taker);

  await page.goto(`${origin}/faculty/settings`);
  await toggle.click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Settings saved').waitFor();
  await done(page);
});

const settingsNow = async () => Object.fromEntries((await db.query('SELECT name, value FROM settings'))[0]
  .map((row) => [row.name, fromJson(row.value)]));

await check('settings are kept until saved, discarded or saved together', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/settings`);
  const bar = page.getByRole('region', { name: 'Unsaved changes' });
  const types = page.getByRole('group', { name: 'Question types allowed' });
  await types.getByRole('button', { name: 'Typed answer' }).click();
  await page.getByRole('switch', { name: 'Change password at first sign-in' }).click();
  await page.getByText('Anyone who knows it can sign in as them.', { exact: false }).waitFor();
  await bar.getByText('2 unsaved changes').waitFor();
  await bar.getByRole('button', { name: 'Discard' }).click();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await types.getByRole('button', { name: 'Typed answer' }).getAttribute('aria-pressed'), 'true');

  // The last type cannot be taken away.
  for (const name of ['Typed answer', 'True / False', 'Multiple choice']) await types.getByRole('button', { name }).click();
  assert.equal(await types.getByRole('button', { name: 'Multiple choice' }).getAttribute('aria-pressed'), 'true');
  await bar.getByRole('button', { name: 'Discard' }).click();

  // Something the server refuses is explained, and nothing is saved.
  await page.getByLabel('Away limit (seconds)').fill('6');
  await bar.getByRole('button', { name: 'Save changes' }).click();
  await bar.getByText('The away limit must be at least 8 seconds').waitFor();
  assert.equal((await settingsNow()).away_limit_sec, undefined);

  await page.getByLabel('Away limit (seconds)').fill('20');
  await page.getByRole('group', { name: 'Modes a quiz can use' }).getByRole('button', { name: 'Off' }).click();
  const begin = page.getByRole('group', { name: 'Chosen to begin with' });
  assert.equal(await begin.getByRole('button', { name: 'Off' }).isDisabled(), true);
  assert.equal(await begin.getByRole('button', { name: 'Warnings only' }).getAttribute('aria-pressed'), 'true');
  await begin.getByRole('button', { name: 'Full' }).click();
  await page.getByRole('switch', { name: 'A quiz may have its own rules' }).click();
  await page.getByRole('group', { name: 'Fullscreen' }).getByRole('button', { name: 'Strict' }).click();
  await page.getByLabel('Photos per attempt').fill('5');
  await page.getByRole('tab', { name: 'Warnings only' }).click();
  await page.getByRole('group', { name: 'Copy, paste and right-click' }).getByRole('button', { name: 'Allow' }).click();
  await shot(page, 'settings-changed');
  await bar.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Settings saved').waitFor();
  await bar.waitFor({ state: 'detached' });
  const now = await settingsNow();
  assert.deepEqual([now.away_limit_sec, now.proctor_modes, now.proctor_default, now.quiz_custom], [20, ['warnings', 'full'], 'full', false]);
  assert.deepEqual([now.proctor_rules.full.fullscreen, now.proctor_rules.full.photos, now.proctor_rules.warnings.clipboard], ['strict', 5, 'off']);

  // The wizard follows: the usual mode is chosen, and there are no rules to change per quiz.
  await page.goto(`${origin}/faculty/quizzes`);
  await page.getByRole('button', { name: 'New quiz' }).click();
  await sheet(page).getByLabel('Subject').selectOption({ index: 1 });
  await sheet(page).getByLabel('Title').fill('Never saved either');
  await sheet(page).getByRole('button', { name: '5. Proctoring' }).click();
  await sheet(page).getByText('What it checks is set in Settings, the same for every quiz.').waitFor();
  assert.equal(await sheet(page).getByRole('button', { name: 'Change what it checks' }).count(), 0);
  assert.equal(await sheet(page).getByRole('radio', { name: /^Off/ }).count(), 0);
  assert.equal(await sheet(page).getByRole('radio', { name: /^Full/ }).isChecked(), true);
  await shot(page, 'wizard-no-custom');

  // Put things back as they came, from the screen.
  await page.goto(`${origin}/faculty/settings`);
  await page.getByRole('button', { name: 'Put back as it came' }).click();
  await page.getByRole('tab', { name: 'Warnings only' }).click();
  await page.getByRole('button', { name: 'Put back as it came' }).click();
  await page.getByRole('group', { name: 'Modes a quiz can use' }).getByRole('button', { name: 'Off' }).click();
  await page.getByRole('group', { name: 'Chosen to begin with' }).getByRole('button', { name: 'Off' }).click();
  await page.getByRole('switch', { name: 'A quiz may have its own rules' }).click();
  await page.getByLabel('Away limit (seconds)').fill('15');
  await bar.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Settings saved').waitFor();
  const back = await settingsNow();
  assert.deepEqual([back.away_limit_sec, back.proctor_default, back.quiz_custom, back.proctor_rules.full.fullscreen, back.proctor_rules.full.photos], [15, 'off', true, 'record', 3]);
  await done(page);
});

for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`settings screen at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 760 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const page = await context.newPage();
      page.errors = [];
      page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('response', (r) => r.status() === 429 && console.log(`429 ${new URL(r.url()).pathname} (${results.length} checks done)`));
  page.on('request', (r) => r.url().includes('/api/') && (apiCalls += 1));
      await page.goto(`${origin}/faculty/settings`);
      await page.getByRole('switch', { name: 'Camera proctoring' }).click();
      await page.getByRole('switch', { name: 'Change password at first sign-in' }).click();
      const bar = page.getByRole('region', { name: 'Unsaved changes' });
      await bar.waitFor();
      await overflow(page);
      // The bar stays in sight, clear of the phone's bottom menu.
      await page.evaluate(() => window.scrollTo(0, 0));
      const box = await bar.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 760, `bar at ${box.y}`);
      if (width < 768) {
        const nav = await page.locator('.phone-nav').boundingBox();
        assert.ok(box.y + box.height <= nav.y, 'the bar is above the bottom menu');
      }
      // Every choice shows its whole label.
      const spilled = await page.locator('.pick').evaluateAll((list) => list.filter((el) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent));
      assert.deepEqual(spilled, []);
      await shot(page, `settingspage-${dark ? 'dark' : 'light'}-${width}`);
      if (shots) await page.screenshot({ path: join(shots, `settingspage-full-${dark ? 'dark' : 'light'}-${width}.png`), fullPage: true });
      await done(page);
    });
  }
}

for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`reward screens at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const page = await asStudent('22CS080', width, dark);
      const see = async (target, path, ready, name) => {
        await target.goto(`${origin}${path}`);
        await target.locator(ready).first().waitFor();
        await target.waitForLoadState('networkidle');
        await overflow(target);
        await shot(target, `${name}-${dark ? 'dark' : 'light'}-${width}`);
      };
      await see(page, '/student', '.rw-stat', 'home');
      await see(page, '/student/leaderboard', '.rw-row', 'leaderboard');
      await see(page, '/student/achievements', '.rw-badge', 'achievements');
      await done(page);
      const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const staff = await context.newPage();
      staff.errors = [];
      staff.on('pageerror', (e) => staff.errors.push(e.message));
      await see(staff, '/faculty/leaderboard', '.rw-row', 'standings');
      await see(staff, '/faculty/settings', '.switch', 'settings');
      await done(staff);
    });
  }
}

/* ---------- Teams: faculty, lead and member ---------- */
await add('EMP103', 'faculty', 'Teams Check', 0);
{
  const page = await newPage();
  await signIn(page, 'EMP103');
  await page.waitForURL(/\/faculty$/);
  facultyState = await page.context().storageState();
  await page.context().close();
}
await add('22CS090', 'student', 'Lata Lead', 0);
await add('22CS091', 'student', 'Mohan Member', 0);
await add('22CS092', 'student', 'Nila Member', 0);
await add('22CS093', 'student', 'Om Outside', 0);

await check('faculty create a team with a lead, and open it', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/teams`);
  await page.getByRole('heading', { name: 'No teams yet' }).waitFor();
  await page.getByRole('button', { name: 'New team' }).click();
  await sheet(page).getByLabel('Team name').fill('Team Orbit');
  await sheet(page).getByLabel('Project').fill('Library seat booking');
  for (const regId of ['22CS090', '22CS091', '22CS092']) {
    await sheet(page).getByLabel('Search students').fill(regId);
    await sheet(page).locator('.picker-list li', { hasText: regId }).getByRole('checkbox').check();
  }
  await sheet(page).getByLabel('Team lead').selectOption({ label: 'Lata Lead' });
  await inside(sheet(page).locator('.sheet-body'), 'team form');
  await shot(page, 'team-form');
  await sheet(page).getByRole('button', { name: 'Create team' }).click();
  await page.waitForURL(/\/faculty\/teams\/\d+$/);
  await page.getByRole('heading', { name: 'Team Orbit' }).waitFor();
  assert.equal(await page.locator('.tm-member').count(), 3);
  await done(page);
});

await check('upload teams from a sheet: a bad row is explained and the rest are created', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/teams`);
  await page.getByRole('button', { name: 'Upload teams' }).click();
  const csv = 'Team,Project,Roll no,Lead\nTeam Banyan,Attendance,22CS093,yes\nTeam Banyan,,22CS999,\n';
  await page.locator('#team-file').setInputFiles({ name: 'teams.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await sheet(page).getByText('No student with this roll number').waitFor();
  await shot(page, 'team-upload');
  await sheet(page).getByRole('button', { name: 'Create 1 team' }).click();
  await page.getByText('Created 1 team. 1 row left out').waitFor();
  await page.locator('.tm-card', { hasText: 'Team Banyan' }).getByText('Lead: Om Outside').waitFor();
  await done(page);
});

let lata;
let mohan;
await check('the lead adds a milestone and assigns a task on My team', async () => {
  lata = await asStudent('22CS090');
  await lata.goto(`${origin}/student/team`);
  await lata.getByText('Library seat booking · You are the lead').waitFor();
  await lata.getByRole('button', { name: 'Add milestone' }).click();
  await sheet(lata).getByLabel('Milestone').fill('Booking screens');
  await sheet(lata).getByLabel('Due (optional)').fill('2030-01-15');
  await sheet(lata).getByRole('button', { name: 'Save' }).click();
  await lata.locator('.rw-stat', { hasText: 'Next milestone' }).getByText('Booking screens · 0 of 0 tasks').waitFor();
  await lata.getByRole('button', { name: 'Assign task' }).click();
  await sheet(lata).getByLabel('Task').fill('Draw the seat map');
  await sheet(lata).getByLabel('Assign to').selectOption({ label: 'Mohan Member' });
  await sheet(lata).getByLabel('Milestone').selectOption({ label: 'Booking screens' });
  await sheet(lata).getByLabel('Due (optional)').fill('2030-01-10');
  await sheet(lata).getByLabel('Priority').selectOption('high');
  await sheet(lata).getByRole('button', { name: 'Assign' }).click();
  await lata.locator('.tm-member', { hasText: 'Mohan Member' }).getByText('0 of 1 task').waitFor();
});

await check('a member starts it, is blocked, then sends it for review; no assigning for them', async () => {
  mohan = await asStudent('22CS091');
  await mohan.goto(`${origin}/student/team`);
  await mohan.getByText('Lead: Lata Lead').first().waitFor();
  assert.equal(await mohan.getByRole('button', { name: 'Assign task' }).count(), 0);
  assert.equal(await mohan.getByRole('button', { name: 'Add milestone' }).count(), 0);
  await mohan.getByRole('button', { name: 'Start: Draw the seat map' }).click();
  await mohan.getByRole('button', { name: 'Send for review: Draw the seat map' }).click();
  await sheet(mohan).getByRole('button', { name: 'I am blocked' }).click();
  await sheet(mohan).getByLabel('What is blocking you').fill('No access to the plan file');
  await sheet(mohan).getByRole('button', { name: 'Mark as blocked' }).click();
  await sheet(mohan).getByText('Blocked: No access to the plan file').waitFor();
  assert.equal(await sheet(mohan).getByRole('button', { name: 'Mark done' }).count(), 0);
  assert.equal(await sheet(mohan).getByRole('button', { name: 'Change' }).count(), 0);
  await shot(mohan, 'task-blocked');
  await sheet(mohan).getByRole('button', { name: 'No longer blocked' }).click();
  await sheet(mohan).getByRole('button', { name: 'Send for review' }).click();
  await sheet(mohan).getByLabel('Note for the reviewer (optional)').fill('Map is on the branch');
  await sheet(mohan).locator('form').first().getByRole('button', { name: 'Send for review' }).click();
  await sheet(mohan).getByText('Map is on the branch').waitFor();
  await sheet(mohan).getByRole('button', { name: 'Close' }).click();
});

await check('the lead sends it back with a reason, then marks it done', async () => {
  await lata.reload();
  await lata.locator('.rw-stat', { hasText: 'Needs you' }).getByText('1 to review').waitFor();
  await lata.getByRole('tab', { name: 'Tasks' }).click();
  const card = lata.getByRole('region', { name: 'In review' }).getByRole('button', { name: /Draw the seat map/ });
  await card.click();
  await sheet(lata).getByRole('button', { name: 'Send back' }).click();
  await sheet(lata).getByRole('button', { name: 'Send back' }).click();
  await sheet(lata).getByText('Give a short reason').waitFor();
  await sheet(lata).getByLabel('What needs changing').fill('Add the second floor');
  await sheet(lata).getByRole('button', { name: 'Send back' }).click();
  await sheet(lata).locator('.tm-thread', { hasText: 'sent it back' }).waitFor();
  await sheet(lata).getByLabel('Write a comment').fill('Ask me if the plan is unclear');
  await sheet(lata).getByRole('button', { name: 'Post' }).click();
  await sheet(lata).locator('.tm-thread', { hasText: 'Ask me if the plan is unclear' }).waitFor();
  await inside(sheet(lata).locator('.sheet-body'), 'task panel');
  await shot(lata, 'task-sheet');
  await sheet(lata).getByRole('button', { name: 'Close' }).click();

  await mohan.reload();
  await mohan.getByRole('button', { name: 'Send for review: Draw the seat map' }).click();
  await sheet(mohan).getByRole('button', { name: 'Send for review' }).click();
  await sheet(mohan).locator('form').first().getByRole('button', { name: 'Send for review' }).click();
  await sheet(mohan).getByText('In review', { exact: true }).waitFor();
  await done(mohan);

  await lata.reload();
  await lata.getByRole('tab', { name: 'Tasks' }).click();
  await lata.getByRole('region', { name: 'In review' }).getByRole('button', { name: /Draw the seat map/ }).click();
  await sheet(lata).getByRole('button', { name: 'Mark done' }).click();
  await sheet(lata).getByText('Done', { exact: true }).first().waitFor();
  await sheet(lata).getByRole('button', { name: 'Close' }).click();
  await lata.getByRole('region', { name: 'Done' }).getByRole('button', { name: /Draw the seat map/ }).waitFor();
  await shot(lata, 'board');
  await lata.getByRole('tab', { name: 'Overview' }).click();
  await lata.locator('.rw-stat', { hasText: 'Project' }).getByText('100 % done').waitFor();
  await done(lata);
});

await check('faculty list shows progress and exports; a team can be edited and removed', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/teams`);
  await page.locator('.tm-card', { hasText: 'Team Orbit' }).getByText('1 of 1 task done · Lead: Lata Lead').waitFor();
  await shot(page, 'teams');
  const excel = await grab(page, () => page.getByRole('button', { name: 'Export the teams to Excel' }).click(), 'Teams.xlsx', 'PK');
  assert.deepEqual(sheetRows(excel, 'Teams').slice(1).map((line) => line[4]), ['Om Outside', 'Lata Lead', 'Mohan Member', 'Nila Member']);
  await page.locator('.tm-card', { hasText: 'Team Banyan' }).click();
  await page.getByRole('button', { name: 'Edit team' }).click();
  await sheet(page).getByLabel('Team name').fill('Team Cedar');
  await sheet(page).getByRole('button', { name: 'Save team' }).click();
  await page.getByRole('heading', { name: 'Team Cedar' }).waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.waitForURL(/\/faculty\/teams$/);
  await page.locator('.tm-card').first().waitFor();
  assert.equal(await page.locator('.tm-card').count(), 1);
  await done(page);
});

await check('a student without a team is told so', async () => {
  const page = await asStudent('22CS093');
  await page.goto(`${origin}/student/team`);
  await page.getByRole('heading', { name: 'You are not in a team yet' }).waitFor();
  await done(page);
});

await check('topics: the lead makes one, a member writes what they learnt', async () => {
  const lead = await asStudent('22CS090');
  await lead.goto(`${origin}/student/team`);
  await lead.getByRole('tab', { name: 'Learn' }).click();
  await lead.getByRole('button', { name: 'New topic' }).click();
  await sheet(lead).getByLabel('Topic', { exact: true }).fill('How sign-in works');
  await sheet(lead).getByLabel('Link 1 (optional)').fill('developer.mozilla.org/en-US/docs/Web/HTTP');
  await sheet(lead).getByLabel('Mohan Member').check();
  await sheet(lead).getByLabel('Nila Member').check();
  await inside(sheet(lead).locator('.sheet-body'), 'topic form');
  await sheet(lead).getByRole('button', { name: 'Create topic' }).click();
  await lead.locator('.tm-line', { hasText: 'How sign-in works' }).getByText('Not started').waitFor();

  const member = await asStudent('22CS091');
  await member.goto(`${origin}/student/team`);
  await member.getByRole('tab', { name: 'Learn' }).click();
  assert.equal(await member.getByRole('button', { name: 'New topic' }).count(), 0);
  await member.getByRole('button', { name: 'How sign-in works' }).click();
  assert.equal(await sheet(member).getByRole('link').first().getAttribute('rel'), 'noopener noreferrer');
  await sheet(member).getByRole('button', { name: 'I learnt it' }).click();
  await sheet(member).getByText('Write a line on what you learnt').waitFor();
  await sheet(member).getByLabel('What you learnt').fill('The server signs a token.');
  await sheet(member).getByRole('button', { name: 'I learnt it' }).click();
  await sheet(member).getByRole('button', { name: 'Not yet after all' }).waitFor();
  await shot(member, 'topic-sheet');
  await sheet(member).getByRole('button', { name: 'Close' }).click();
  await done(member);

  await lead.reload();
  await lead.getByRole('tab', { name: 'Learn' }).click();
  await lead.locator('.tm-line', { hasText: 'How sign-in works' }).getByText('1 of 2 learnt').waitFor();
  await lead.getByText('The server signs a token.').waitFor();
  await shot(lead, 'learn');
  await done(lead);
});

await check('resources: links and files are added, downloaded, pinned and removed by the right people', async () => {
  const member = await asStudent('22CS091');
  await member.goto(`${origin}/student/team`);
  await member.getByRole('tab', { name: 'Resources' }).click();
  await member.getByRole('button', { name: 'Add link' }).click();
  await sheet(member).getByLabel('Link', { exact: true }).fill('javascript:alert(1)');
  await sheet(member).getByRole('button', { name: 'Add', exact: true }).click();
  await sheet(member).getByText('Link is not a web address').waitFor();
  await sheet(member).getByLabel('Link', { exact: true }).fill('github.com/example/seat-booking');
  await sheet(member).getByLabel('Title (optional)').fill('Source code');
  await sheet(member).getByRole('button', { name: 'Add', exact: true }).click();
  await member.locator('.tm-resource', { hasText: 'Source code' }).waitFor();

  await member.locator('#team-resource').setInputFiles({ name: 'page.html', mimeType: 'text/html', buffer: Buffer.from('<p>hi</p>') });
  await member.getByText(/^Choose one of: pdf/).waitFor();
  const pdf = Buffer.from('%PDF-1.4\n' + 'sample '.repeat(200));
  await member.locator('#team-resource').setInputFiles({ name: 'Problem statement.pdf', mimeType: 'application/pdf', buffer: pdf });
  const row = member.locator('.tm-resource', { hasText: 'Problem statement.pdf' });
  await row.waitFor();
  const [download] = await Promise.all([member.waitForEvent('download'), row.getByRole('link', { name: /^Download/ }).click()]);
  assert.equal(download.suggestedFilename(), 'Problem statement.pdf');
  assert.deepEqual(readFileSync(await download.path()), pdf);
  assert.equal(await member.getByRole('button', { name: /^Pin / }).count(), 0, 'a member cannot pin');
  assert.equal(readdirSync(config.fileDir).length, 1);

  const other = await asStudent('22CS092');
  await other.goto(`${origin}/student/team`);
  await other.getByRole('tab', { name: 'Resources' }).click();
  await other.locator('.tm-resource').first().waitFor();
  assert.equal(await other.getByRole('button', { name: /^Remove / }).count(), 0, 'not theirs to remove');
  await done(other);

  const lead = await asStudent('22CS090');
  await lead.goto(`${origin}/student/team`);
  await lead.getByRole('tab', { name: 'Resources' }).click();
  await lead.getByRole('button', { name: 'Pin Source code' }).click();
  await lead.getByRole('button', { name: 'Unpin Source code' }).waitFor();
  assert.match(await lead.locator('.tm-resource').first().innerText(), /Source code[\s\S]*Pinned/);
  await shot(lead, 'resources');
  lead.once('dialog', (dialog) => dialog.accept());
  await lead.getByRole('button', { name: 'Remove Problem statement.pdf' }).click();
  await lead.locator('.tm-resource', { hasText: 'Problem statement' }).waitFor({ state: 'detached' });
  assert.equal(readdirSync(config.fileDir).length, 0);
  await done(lead);
  // The refused file is the one expected error on the member's page.
  await member.context().close();
});

await check('weekly updates: a member posts one with a blocker, and the lead sees it', async () => {
  const member = await asStudent('22CS092');
  await member.goto(`${origin}/student/team`);
  await member.getByRole('button', { name: 'Post update' }).click();
  await member.getByText('Say what you did and what is next').waitFor();
  await member.getByLabel('Done', { exact: true }).fill('Sketched the screens');
  await member.getByLabel('Next', { exact: true }).fill('Sign-in screen');
  await member.getByLabel('Blocked by (optional)').fill('No server yet');
  await member.getByRole('button', { name: 'Post update' }).click();
  await member.getByText('Posted. You can change it until the week ends.').waitFor();
  await member.getByRole('button', { name: 'Update my post' }).waitFor();
  await shot(member, 'update-posted');
  await done(member);

  const lead = await asStudent('22CS090');
  await lead.goto(`${origin}/student/team`);
  await lead.getByText('Nila Member: No server yet').waitFor();
  await lead.locator('.tm-member', { hasText: 'Nila Member' }).getByText('1 blocked').waitFor();
  await lead.getByRole('tab', { name: 'Updates' }).click();
  await lead.getByRole('region', { name: /^Week of/ }).getByText('Done: Sketched the screens').waitFor();
  await shot(lead, 'updates');
  await done(lead);

  const staff = await asFaculty();
  await staff.goto(`${origin}/faculty/teams`);
  await staff.locator('.tm-card', { hasText: 'Team Orbit' }).click();
  await staff.getByRole('tab', { name: 'Updates' }).click();
  await staff.getByText('Done: Sketched the screens').waitFor();
  assert.equal(await staff.getByRole('button', { name: 'Post update' }).count(), 0, 'faculty do not post updates');
  await done(staff);
});

// Long words, to stress the layouts.
await db.query("UPDATE teams SET project = ? WHERE name = 'Team Orbit'", ['Antidisestablishmentarianism_'.repeat(5)]);
const [[orbit]] = await db.query("SELECT id, lead_id AS leadId FROM teams WHERE name = 'Team Orbit'");
await db.query("INSERT INTO team_tasks (team_id, title, assignee_id, status, blocked_reason) VALUES (?, ?, ?, 'doing', ?)",
  [orbit.id, 'Verylongtaskname'.repeat(8), orbit.leadId, 'x'.repeat(200)]);
await db.query('UPDATE team_topics SET title = ?, links = ? WHERE team_id = ?', ['Verylongtopicname'.repeat(7), JSON.stringify(['https://example.com/' + 'a'.repeat(200)]), orbit.id]);
await db.query('UPDATE team_resources SET title = ?, url = ? WHERE team_id = ?', ['Verylongresourcename'.repeat(6), 'https://example.com/' + 'b'.repeat(200), orbit.id]);
await db.query('UPDATE team_updates SET done_text = ? WHERE team_id = ?', ['c'.repeat(400), orbit.id]);
for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`team screens at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const page = await asStudent('22CS090', width, dark);
      const look = async (target, name) => {
        await target.waitForLoadState('networkidle');
        await overflow(target);
        await shot(target, `${name}-${dark ? 'dark' : 'light'}-${width}`);
      };
      await page.goto(`${origin}/student/team`);
      await page.locator('.tm-member').first().waitFor();
      await look(page, 'my-team');
      await page.getByRole('tab', { name: 'Tasks' }).click();
      // On a phone, one column at a time.
      if (width < 768) await page.getByRole('group', { name: 'Which column' }).getByRole('button', { name: /^Doing/ }).click();
      await page.locator('.tm-task').first().waitFor();
      await look(page, 'my-tasks');
      await page.locator('.tm-task:visible').first().click();
      await sheet(page).locator('.tm-say').waitFor();
      await inside(sheet(page).locator('.sheet-body'), 'task panel');
      await sheet(page).getByRole('button', { name: 'Close' }).click();
      for (const [tab, ready, name] of [['Learn', '.tm-link', 'my-learn'], ['Resources', '.tm-resource', 'my-resources'], ['Updates', '.tm-line', 'my-updates']]) {
        await page.getByRole('tab', { name: tab }).click();
        await page.locator(ready).first().waitFor();
        await look(page, name);
      }
      await page.getByRole('tab', { name: 'Learn' }).click();
      await page.locator('.tm-link').first().click();
      await inside(sheet(page).locator('.sheet-body'), 'topic panel');
      await sheet(page).getByRole('button', { name: 'Close' }).click();
      if (width < 768) {
        await page.goto(`${origin}/student/more`);
        await page.getByRole('link', { name: 'Achievements' }).waitFor();
        await overflow(page);
        const boxes = await page.locator('.phone-tab').evaluateAll((tabs) => tabs.map((t) => { const r = t.getBoundingClientRect(); return [r.left, r.right]; }));
        boxes.slice(1).forEach(([left], i) => assert.ok(left >= boxes[i][1] - 0.5, 'phone bar overlap'));
      }
      await done(page);

      const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const staff = await context.newPage();
      staff.errors = [];
      staff.on('pageerror', (e) => staff.errors.push(e.message));
      await staff.goto(`${origin}/faculty/teams`);
      await staff.locator('.tm-card').first().waitFor();
      await look(staff, 'teams');
      await staff.goto(`${origin}/faculty/teams/${orbit.id}`);
      await staff.locator('.tm-member').first().waitFor();
      await look(staff, 'team-detail');
      await done(staff);
    });
  }
}

/* ---------- Coding practice, screenshots and XP ---------- */
// The same team as above: Lata leads Mohan and Nila. The long words from the layout checks are put right first.
await db.query("UPDATE teams SET project = 'Library seat booking' WHERE name = 'Team Orbit'");
await add('EMP104', 'faculty', 'Coding Check', 0);
{
  const page = await newPage();
  await signIn(page, 'EMP104');
  await page.waitForURL(/\/faculty$/);
  facultyState = await page.context().storageState();
  await page.context().close();
}
const lataId = await userId('22CS090');
const mohanId = await userId('22CS091');
const xpOf = async (id) => Number((await db.query('SELECT COALESCE(MAX(xp), 0) AS xp FROM user_xp WHERE user_id = ?', [id]))[0][0].xp);
const tabOf = (page, name) => page.getByRole('tab', { name });
const loaded = (image) => image.evaluate(async (img) => {
  img.loading = 'eager';
  await img.decode();
  return img.naturalWidth;
});
/* Two real pictures: a small one that goes as it is, and a noisy one the browser has to shrink. */
const drawn = async (width, height, block) => {
  const page = await browser.newPage();
  const data = await page.evaluate(([w, h, size]) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const draw = canvas.getContext('2d');
    for (let x = 0; x < w; x += size) {
      for (let y = 0; y < h; y += size) {
        draw.fillStyle = `hsl(${Math.random() * 360} 70% ${Math.random() * 100}%)`;
        draw.fillRect(x, y, size, size);
      }
    }
    return canvas.toDataURL('image/png').split(',')[1];
  }, [width, height, block]);
  await page.close();
  return Buffer.from(data, 'base64');
};
const small = { name: 'code.png', mimeType: 'image/png', buffer: await drawn(640, 400, 80) };
/**
 * Work sent as screenshots before the page stopped taking them, written into the database the way the old upload
 * wrote it: it still has to be reviewed, decided, kept and paid out as before.
 */
const sendShots = async (who, regId, title, files, extra = {}) => {
  const [[problem]] = await db.query('SELECT id FROM coding_problems WHERE title = ?', [title]);
  const uid = await userId(regId);
  const [[due]] = await db.query("SELECT DATE_FORMAT(due_on, '%Y-%m-%d') AS due FROM coding_assignments WHERE problem_id = ? AND user_id = ?", [problem.id, uid]);
  const late = due?.due && new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone }).format(new Date()) > due.due ? 1 : 0;
  const at = new Date(Math.floor(Date.now() / 1000) * 1000);
  await db.query(
    `INSERT INTO coding_solves (problem_id, user_id, status, proof_url, note, sent_at, late) VALUES (?, ?, 'waiting', ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE status = 'waiting', proof_url = VALUES(proof_url), note = VALUES(note), sent_at = VALUES(sent_at), late = VALUES(late), reason = NULL,
                             solved_at = NULL, decided_by = NULL, decided_at = NULL, faculty_only = 0, lead_checked_by = NULL, lead_checked_at = NULL`,
    [problem.id, uid, extra.url ?? null, extra.note ?? null, at, late],
  );
  await db.query('DELETE FROM coding_shots WHERE problem_id = ? AND user_id = ?', [problem.id, uid]);
  mkdirSync(join(fileDir, 'coding'), { recursive: true });
  for (const [position, file] of files.entries()) {
    const name = `${problem.id}-${uid}-${randomBytes(9).toString('hex')}.png`;
    writeFileSync(join(fileDir, 'coding', name), file.buffer);
    await db.query(
      'INSERT INTO coding_shots (problem_id, user_id, position, stored_name, mime, bytes, file_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [problem.id, uid, position, name, 'image/png', file.buffer.length, createHash('sha256').update(file.buffer).digest('hex')],
    );
  }
  await who.reload();
};

await check('faculty add problems by link or written, and assign from the list', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('heading', { name: 'No problems yet' }).waitFor();
  for (const [url, title, hint] of [
    ['codeforces.com/problemset/problem/4/A', 'Watermelon', 'Codeforces: checked automatically, 15 XP'],
    ['leetcode.com/problems/two-sum', 'Two Sum', 'Judged on its test cases, 15 XP'],
  ]) {
    await page.getByRole('button', { name: 'Add problem' }).click();
    await sheet(page).getByLabel('Problem link').fill(url);
    await sheet(page).getByText(hint).waitFor();
    await sheet(page).getByLabel('Title (optional)').fill(title);
    await sheet(page).getByRole('button', { name: 'Add to my list' }).click();
    await page.getByRole('button', { name: title, exact: true }).waitFor();
  }
  await page.getByRole('button', { name: 'Add problem' }).click();
  await sheet(page).getByRole('tab', { name: 'Write my own' }).click();
  await sheet(page).getByRole('button', { name: 'Add to my list' }).click();
  await sheet(page).getByText('Give it a title').waitFor();
  await sheet(page).getByLabel('Title').fill('Even or odd');
  await sheet(page).getByLabel('Problem', { exact: true }).fill('Read a number and print Even or Odd. <b>not bold</b>');
  await inside(sheet(page).locator('.sheet-body'), 'written problem form');
  await shot(page, 'coding-write');
  await sheet(page).getByRole('button', { name: 'Add to my list' }).click();
  await page.getByRole('button', { name: 'Even or odd', exact: true }).waitFor();

  for (const title of ['Watermelon', 'Even or odd']) {
    await page.getByRole('button', { name: `Assign ${title}` }).click();
    await sheet(page).getByLabel('Teams', { exact: true }).check();
    await sheet(page).getByLabel('Team Orbit', { exact: true }).check();
    await inside(sheet(page).locator('.sheet-body'), 'assign form');
    await sheet(page).getByRole('button', { name: 'Assign to 1 team' }).click();
    await page.locator('.cd-problem', { hasText: title }).getByText('0 of 3 solved').waitFor();
  }
  await shot(page, 'coding-faculty');
  await done(page);
});

await check('a lead assigns from the faculty list to their team', async () => {
  const lead = await asStudent('22CS090');
  await lead.goto(`${origin}/student/coding`);
  await tabOf(lead, /team$/i).click();
  await lead.getByRole('button', { name: 'Assign to my team' }).click();
  await sheet(lead).getByLabel('Problem').selectOption({ label: 'Two Sum (LeetCode · 15 XP)' });
  await sheet(lead).getByLabel('Mohan Member').check();
  await sheet(lead).getByRole('button', { name: 'Assign', exact: true }).click();
  await lead.locator('.cd-who', { hasText: 'Two Sum' }).getByText('Mohan Member').waitFor();
  assert.equal(await lead.getByRole('button', { name: 'Take Watermelon back from Mohan Member' }).count(), 0, 'what faculty gave stays');
  await done(lead);
});
// "Even or odd", which faculty gave the whole team, counts as the lead's for Mohan, so the lead looks first.
await db.query(
  "UPDATE coding_assignments SET assigned_by = ?, via = 'lead' WHERE user_id = ? AND problem_id = (SELECT id FROM coding_problems WHERE title = 'Even or odd')",
  [lataId, mohanId],
);

let solver;
const mineRow = (title) => solver.locator('.cd-mine', { hasText: title });
await check('a student connects Codeforces and a solve adds 15 XP', async () => {
  solver = await asStudent('22CS091');
  await solver.goto(`${origin}/student/coding`);
  assert.equal(await solver.getByRole('tab').count(), 0, 'only a lead has tabs');
  await solver.getByRole('button', { name: 'Connect Codeforces' }).click();
  await sheet(solver).getByLabel('Your Codeforces name').fill('Mohan_cf');
  await sheet(solver).getByRole('button', { name: 'Continue' }).click();
  await sheet(solver).getByRole('link', { name: /Open problem \d+A/ }).waitFor();
  await shot(solver, 'connect');
  await sheet(solver).getByRole('button', { name: 'Check', exact: true }).click();
  await sheet(solver).getByText(/No compile error for problem/).waitFor();
  const [[held]] = await db.query('SELECT challenge_key AS challenge FROM coding_handles WHERE user_id = ?', [mohanId]);
  const [contest, index] = held.challenge.split('-');
  const sent = (contestId, letter, verdict) => ({ verdict, creationTimeSeconds: Math.floor(Date.now() / 1000) + 2, problem: { contestId: Number(contestId), index: letter } });
  submissions.set('mohan_cf', [sent(contest, index, 'COMPILATION_ERROR'), sent(4, 'A', 'OK')]);
  // The server asks for a few seconds between tries.
  await solver.waitForTimeout(10_500);
  await sheet(solver).getByRole('button', { name: 'Check', exact: true }).click();
  await solver.getByText('Codeforces: Mohan_cf · verified').waitFor();
  await mineRow('Watermelon').getByText('+15 XP').waitFor();
  await solver.getByText('1 of 3 problems solved · 15 XP from coding').waitFor();
});

await check('a written problem is read as plain text; with no tests it is not open, and earlier screenshots are kept', async () => {
  await solver.getByRole('button', { name: 'Read Even or odd' }).click();
  await sheet(solver).getByText('<b>not bold</b>', { exact: false }).waitFor();
  assert.equal(await sheet(solver).getByRole('button', { name: 'Solve' }).count(), 0, 'no tests: nothing to submit');
  await sheet(solver).getByRole('button', { name: 'Close' }).click();
  await mineRow('Even or odd').getByText('Not open for submitting yet').waitFor();
  await sendShots(solver, '22CS091', 'Even or odd', [small, small], { note: 'Used the % operator' });
  await mineRow('Even or odd').getByText('With your team lead').waitFor();
  const [rows] = await db.query('SELECT mime, bytes FROM coding_shots WHERE user_id = ? ORDER BY position', [mohanId]);
  assert.deepEqual(rows.map((row) => [row.mime, row.bytes]), [['image/png', small.buffer.length], ['image/png', small.buffer.length]]);
  assert.equal(readdirSync(join(fileDir, 'coding')).length, 2);

  await solver.getByRole('button', { name: 'See what I sent for Even or odd' }).click();
  assert.ok((await loaded(sheet(solver).locator('.cd-big').first())) > 0, 'the stored picture comes back');
  await sheet(solver).getByRole('button', { name: 'Close' }).click();
});

await check('the lead looks first and passes it on; only faculty give the 15 XP', async () => {
  const before = await xpOf(mohanId);
  const lead = await asStudent('22CS090');
  await lead.goto(`${origin}/student/coding`);
  await tabOf(lead, 'Screenshots · 1').click();
  const card = lead.locator('.cd-card');
  await card.getByText('Mohan Member', { exact: false }).waitFor();
  assert.ok((await loaded(card.locator('.cd-pic img'))) > 0, 'the lead can see it');
  await card.getByRole('button', { name: /Look at Mohan Member/ }).click();
  await sheet(lead).getByText('Note: Used the % operator').waitFor();
  await sheet(lead).getByText('1 of 2', { exact: true }).waitFor();
  await sheet(lead).getByRole('button', { name: 'Next screenshot' }).click();
  assert.ok((await loaded(sheet(lead).locator('.cd-big'))) > 0);
  await inside(sheet(lead).locator('.sheet-body'), 'screenshot viewer');
  await shot(lead, 'coding-viewer');
  await sheet(lead).getByRole('button', { name: 'Send back Even or odd for Mohan Member' }).click();
  await sheet(lead).getByRole('button', { name: 'Send back', exact: true }).click();
  await sheet(lead).getByText('Give a short reason').waitFor();
  await sheet(lead).getByLabel('What is wrong').fill('The result line is cut off');
  await sheet(lead).getByRole('button', { name: 'Send back', exact: true }).click();
  await lead.getByText('Nothing to check.').waitFor();

  await solver.reload();
  await mineRow('Even or odd').getByText('Sent back: The result line is cut off').waitFor();
  await sendShots(solver, '22CS091', 'Even or odd', [small]);
  await mineRow('Even or odd').getByText('With your team lead').waitFor();

  await lead.reload();
  await tabOf(lead, 'Screenshots · 1').click();
  assert.equal(await lead.getByRole('button', { name: /^Confirm .+ for / }).count(), 0, 'a lead cannot give XP');
  await shot(lead, 'coding-lead-check');
  await lead.getByRole('button', { name: 'Send Even or odd for Mohan Member to faculty' }).click();
  await lead.getByText('Nothing to check.').waitFor();
  await lead.getByRole('button', { name: /^With faculty/ }).click();
  await lead.locator('.cd-card').getByText(/Checked by Lata Lead \(team lead\)/).waitFor();
  await done(lead);
  assert.equal(await xpOf(mohanId), before, 'no XP yet');
  await solver.reload();
  await mineRow('Even or odd').getByText('With your faculty').waitFor();

  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  await tabOf(page, 'Results · 1').click();
  await page.locator('.cd-card').getByText(/Checked by Lata Lead \(team lead\)/).waitFor();
  await overflow(page);
  await shot(page, 'coding-faculty-checked');
  await page.getByRole('button', { name: 'Confirm Even or odd for Mohan Member' }).click();
  await page.getByText('Nothing to check.').waitFor();
  await page.getByRole('button', { name: /^Confirmed/ }).click();
  await page.locator('.cd-card').getByText(/Confirmed by Coding Check/).waitFor();
  await done(page);
  assert.equal(await xpOf(mohanId), before + 15);
  await solver.reload();
  await mineRow('Even or odd').getByText('+15 XP').waitFor();
});

await check('faculty see a copied file, confirm, and undo with the XP taken back', async () => {
  // Lata sends the very same file Mohan did, for a problem given to both.
 
  const lead = await asStudent('22CS090');
  await lead.goto(`${origin}/student/coding`);
  await sendShots(lead, '22CS090', 'Even or odd', [small]);
  await lead.locator('.cd-mine', { hasText: 'Even or odd' }).getByText('With your faculty').waitFor();
  await done(lead);

  const before = await xpOf(lataId);
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/coding`);
  await tabOf(page, 'Results · 1').click();
  const card = page.locator('.cd-card', { hasText: 'Lata Lead' });
  await card.getByText('Same file as Mohan Member').waitFor();
  assert.ok((await loaded(card.locator('.cd-pic img'))) > 0, 'faculty can see it');
  await shot(page, 'coding-review');
  await page.getByRole('button', { name: 'Confirm Even or odd for Lata Lead' }).click();
  await page.getByText('Nothing to check.').waitFor();
  assert.equal(await xpOf(lataId), before + 15);
  await page.getByRole('button', { name: /^Confirmed/ }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Undo Even or odd for Lata Lead' }).click();
  await tabOf(page, 'Results · 1').waitFor();
  assert.equal(await xpOf(lataId), before);

  await page.getByRole('tab', { name: 'Problems' }).click();
  await page.getByRole('button', { name: 'Even or odd', exact: true }).click();
  await sheet(page).getByText('Status: 3 students').waitFor();
  await sheet(page).getByText('Edit the problem').click();
  await sheet(page).getByRole('textbox', { name: /^Problem/ }).fill('Print Even or Odd.');
  await sheet(page).getByRole('button', { name: 'Save changes' }).click();
  await until('the new text to be saved', async () => (await db.query("SELECT description FROM coding_problems WHERE title = 'Even or odd'"))[0][0].description === 'Print Even or Odd.');
  await inside(sheet(page).locator('.sheet-body'), 'problem panel');
  await shot(page, 'coding-problem');
  await done(page);
  await done(solver);
});

// Long words, to stress the layouts. Mohan's solve goes back to waiting so a card with a picture shows.
await db.query("UPDATE coding_problems SET title = ?, description = ? WHERE title = 'Even or odd'", ['Verylongproblemname'.repeat(6), 'w'.repeat(300)]);
await db.query('UPDATE coding_solves SET status = ?, proof_url = ?, note = ?, lead_checked_by = NULL, lead_checked_at = NULL WHERE user_id = ?', ['waiting', 'https://example.com/' + 'p'.repeat(200), 'n'.repeat(200), mohanId]);
// Lata's own was sent back, so she can read the long problem and upload again.
await db.query("UPDATE coding_solves SET status = 'rejected', reason = ?, decided_at = UTC_TIMESTAMP() WHERE user_id = ?", ['r'.repeat(200), lataId]);
for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`coding screens at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const mode = `${dark ? 'dark' : 'light'}-${width}`;
      const page = await asStudent('22CS090', width, dark);
      await page.goto(`${origin}/student/coding`);
      await page.locator('.cd-mine').first().waitFor();
      await overflow(page);
      await shot(page, `coding-${mode}`);
      await page.getByRole('button', { name: /^Read Verylong/ }).click();
      await inside(sheet(page).locator('.sheet-body'), 'read panel');
      await sheet(page).getByRole('button', { name: 'Close' }).click();
      await page.getByRole('tab', { name: /team$/i }).click();
      await page.locator('.cd-who').first().waitFor();
      await overflow(page);
      await page.getByRole('tab', { name: /^Screenshots/ }).click();
      await page.locator('.cd-card').first().waitFor();
      await overflow(page);
      await shot(page, `coding-lead-${mode}`);
      if (width < 768) {
        await page.goto(`${origin}/student/more`);
        await page.getByRole('link', { name: 'Leaderboard' }).waitFor();
      }
      await done(page);
      const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const staff = await context.newPage();
      staff.errors = [];
      staff.on('pageerror', (e) => staff.errors.push(e.message));
      staff.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && staff.errors.push(m.text()));
      await staff.goto(`${origin}/faculty/coding`);
      await staff.locator('.cd-problem').first().waitFor();
      await overflow(staff);
      await shot(staff, `coding-faculty-${mode}`);
      await staff.getByRole('tab', { name: /^Results/ }).click();
      await staff.getByRole('button', { name: /^With team leads/ }).click();
      await staff.locator('.cd-card').first().waitFor();
      await overflow(staff);
      await shot(staff, `coding-review-${mode}`);
      await staff.getByRole('button', { name: /Look at Mohan/ }).click();
      await inside(sheet(staff).locator('.sheet-body'), 'viewer');
      await sheet(staff).getByRole('button', { name: 'Close' }).click();
      await done(staff);
    });
  }
}

/* ---------- Sections ---------- */
// Run last: once sections exist, a new team has to name one.
for (const [regId, name] of [['SEC001', 'Sita Section'], ['SEC002', 'Tarun Section'], ['SEC003', 'Uday Section'], ['SEC004', 'Vani Section']]) await add(regId, 'student', name, 0);
await db.query("UPDATE users SET year = 4 WHERE reg_id LIKE 'SEC0%'");
const pickRow = (page, text) => sheet(page).locator('.cl-pick li', { hasText: text });

await check('classes: add a section, put students in it, and make a team there', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/classes`);
  await page.getByRole('heading', { name: 'Year 4' }).waitFor();
  await page.getByRole('button', { name: 'Add section', exact: true }).first().click();
  await sheet(page).getByLabel('Year').selectOption('4');
  await sheet(page).getByLabel('Section name').fill('A');
  await sheet(page).getByRole('button', { name: 'Add section' }).click();
  await page.getByRole('heading', { level: 1, name: 'Year 4 · Section A' }).waitFor();

  await page.getByRole('button', { name: 'Add students' }).click();
  await pickRow(page, 'SEC001').getByRole('checkbox').check();
  await pickRow(page, 'SEC002').getByRole('checkbox').check();
  await sheet(page).getByRole('button', { name: 'Add 2 students' }).click();
  await page.locator('.cl-list li', { hasText: 'Tarun Section' }).waitFor();

  await page.getByRole('button', { name: 'Add students' }).click();
  await sheet(page).locator('#roll-file').setInputFiles({ name: 'roll.csv', mimeType: 'text/csv', buffer: Buffer.from('ID\nsec003\nNOPE999\n') });
  await sheet(page).getByText('No student with this roll number').waitFor();
  await shot(page, 'section-upload');
  await sheet(page).getByRole('button', { name: 'Add 1 student' }).click();
  await page.getByRole('tab', { name: 'Students · 3' }).waitFor();

  await page.getByRole('tab', { name: /^Teams/ }).click();
  await page.getByRole('button', { name: 'New team' }).click();
  assert.ok(await sheet(page).getByRole('combobox', { name: /^Section/ }).isDisabled(), 'the section is already chosen');
  await sheet(page).getByLabel('Team name').fill('Section Stars');
  for (const regId of ['SEC001', 'SEC002']) await sheet(page).locator('.picker-list label', { hasText: regId }).getByRole('checkbox').check();
  assert.equal(await sheet(page).locator('.picker-list label', { hasText: '22CS090' }).count(), 0, 'only this section is offered');
  await sheet(page).getByLabel('Team lead').selectOption({ label: 'Sita Section' });
  await sheet(page).getByRole('button', { name: 'Create team' }).click();
  await page.locator('.page-head .eyebrow', { hasText: 'Year 4 · Section A' }).waitFor();
  await done(page);
});

await check('classes: semesters, moving a student, and the students list', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/classes`);
  await page.getByLabel('Year 4 runs').selectOption({ label: 'Semester 7' });
  await until('the semester to be saved', async () => (await db.query('SELECT term FROM class_years WHERE year = 4'))[0][0]?.term === 1);
  await page.getByRole('button', { name: 'Add a section to year 4' }).click();
  await sheet(page).getByLabel('Section name').fill('B');
  await sheet(page).getByRole('button', { name: 'Add section' }).click();
  await page.getByText('Semester 7 · 0 students').waitFor();

  await page.getByRole('button', { name: 'Add students' }).click();
  await pickRow(page, 'SEC002').getByText('will move and leave Section Stars').waitFor();
  await pickRow(page, 'SEC002').getByRole('checkbox').check();
  await sheet(page).getByText('1 student will leave their team.').waitFor();
  await shot(page, 'section-move');
  await sheet(page).getByRole('button', { name: 'Add 1 student' }).click();
  await page.locator('.cl-list li', { hasText: 'Tarun Section' }).waitFor();

  // Section A: its team has one member fewer; removing the lead says what it does.
  await page.goto(`${origin}/faculty/classes`);
  await page.getByRole('link', { name: /Section A 2 students/ }).click();
  await page.getByRole('button', { name: 'Actions for Sita Section' }).click();
  await page.getByRole('menuitem', { name: 'Remove from section' }).click();
  await sheet(page).getByText('which will need a new lead').waitFor();
  await sheet(page).getByRole('button', { name: 'Cancel' }).click();

  // A section with students cannot be removed.
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Actions for Year 4 · Section A' }).click();
  await page.getByRole('menuitem', { name: 'Remove section' }).click();
  await page.getByText('Only an empty section can be removed').waitFor();

  await page.goto(`${origin}/faculty/classes`);
  await page.getByRole('link', { name: 'See who' }).first().waitFor();
  await page.goto(`${origin}/faculty/students?year=4&section=none`);
  await rowFor(page, 'Vani Section').waitFor();
  assert.equal(await rowFor(page, 'Sita Section').count(), 0);

  await rowFor(page, 'Vani Section').getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const label = await page.evaluate(() => [...document.querySelectorAll('dialog[open] select option')].find((o) => o.textContent === 'Year 4 · Section A').value);
  await sheet(page).getByRole('combobox', { name: /^Section/ }).selectOption(label);
  await sheet(page).getByRole('button', { name: 'Update 1 student' }).click();
  await until('Vani to be in section A', async () => (await db.query("SELECT s.name FROM users u JOIN sections s ON s.id = u.section_id WHERE u.reg_id = 'SEC004'"))[0][0]?.name === 'A');

  await sheet(page).waitFor({ state: 'detached' });

  // Moving a team member in bulk says so first.
  await page.getByLabel('Section', { exact: true }).selectOption({ label: 'Year 4 · Section A' });
  await rowFor(page, 'Sita Section').getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await sheet(page).getByRole('combobox', { name: /^Section/ }).selectOption({ label: 'No section' });
  await sheet(page).getByText('1 student will leave their team.').waitFor();
  await sheet(page).getByRole('button', { name: 'Cancel' }).click();
  await done(page);

  const student = await asStudent('SEC002', 375, false);
  await student.goto(`${origin}/student/profile`);
  await student.getByText('Year 4 · Section B').waitFor();
  await done(student);
});

for (const width of [320, 375, 768, 1280]) {
  for (const dark of [false, true]) {
    await check(`classes screens at ${width}px ${dark ? 'dark' : 'light'}`, async () => {
      const mode = `${dark ? 'dark' : 'light'}-${width}`;
      const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: dark ? 'dark' : 'light', storageState: facultyState });
      await context.addInitScript(() => localStorage.removeItem('quiz-appearance'));
      const page = await context.newPage();
      page.errors = [];
      page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('response', (r) => r.status() === 429 && console.log(`429 ${new URL(r.url()).pathname} (${results.length} checks done)`));
  page.on('request', (r) => r.url().includes('/api/') && (apiCalls += 1));
      page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && page.errors.push(m.text()));
      await page.goto(`${origin}/faculty/classes`);
      await page.locator('.cl-card strong').first().waitFor();
      await overflow(page);
      await shot(page, `classes-${mode}`);
      await page.getByRole('link', { name: /Section A 3 students/ }).click();
      await page.locator('.cl-list li').first().waitFor();
      await overflow(page);
      await shot(page, `section-${mode}`);
      await page.getByRole('button', { name: 'Add students' }).click();
      await sheet(page).locator('.cl-pick li').first().waitFor();
      await inside(sheet(page).locator('.sheet-body'), 'add students panel');
      await sheet(page).getByRole('button', { name: 'Close' }).click();
      await page.getByRole('tab', { name: /^Teams/ }).click();
      await page.locator('.tm-card').first().waitFor();
      await overflow(page);
      if (width < 768) {
        await page.goto(`${origin}/faculty/more`);
        await page.getByRole('link', { name: 'Classes' }).waitFor();
      }
      await done(page);
    });
  }
}

/* ---------- Section rankings, limits and moving up ---------- */
await db.query(`INSERT INTO user_xp (user_id, xp) SELECT id, id * 10 FROM users WHERE reg_id LIKE 'SEC0%'
  ON DUPLICATE KEY UPDATE xp = VALUES(xp)`);

await check('section leaderboards: year ranking, filter, export, the section tab and the student tab', async () => {
  const page = await asFaculty();
  await page.goto(`${origin}/faculty/classes`);
  await page.locator('.cl-year', { hasText: 'Year 4' }).getByRole('link', { name: 'Year ranking' }).click();
  await page.locator('.rw-row', { hasText: 'Sita Section' }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'Year' }).inputValue(), '4');
  await page.getByRole('combobox', { name: 'Section' }).selectOption({ label: 'Section A' });
  await page.locator('.rw-row', { hasText: 'Tarun Section' }).waitFor({ state: 'detached' });
  const excel = await grab(page, () => page.getByRole('button', { name: 'Export the leaderboard to Excel' }).click(), 'Leaderboard.xlsx', 'PK');
  assert.ok(sheetRows(excel, 'Leaderboard').slice(1).every((line) => line[4] === 'A'), 'only section A');
  await shot(page, 'ranking-section');

  await page.goto(`${origin}/faculty/classes`);
  await page.getByRole('link', { name: /Section A 3 students/ }).click();
  await page.getByRole('tab', { name: 'Leaderboard' }).click();
  await page.locator('.rw-row', { hasText: 'Sita Section' }).waitFor();
  assert.equal(await page.locator('.rw-row', { hasText: 'Tarun Section' }).count(), 0);
  await shot(page, 'section-ranking-tab');
  await done(page);

  const student = await asStudent('SEC002', 375, false);
  await student.goto(`${origin}/student/leaderboard`);
  await student.getByRole('tab', { name: 'My section', selected: true }).waitFor();
  await student.getByText('Year 4 · Section B · 1 student with points').waitFor();
  await student.getByRole('tab', { name: 'My year' }).click();
  await student.locator('.rw-row').nth(1).waitFor();
  await overflow(student);
  await done(student);
});

await check('sections can limit a quiz, narrow a report and be given a coding problem', async () => {
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/quizzes`);
  await page.getByRole('button', { name: 'New quiz' }).click();
  await sheet(page).getByLabel('Subject').selectOption({ index: 1 });
  await sheet(page).getByLabel('Title').fill('Only section B');
  await sheet(page).getByRole('button', { name: /^Next/ }).click();
  await sheet(page).getByRole('combobox', { name: 'Year' }).selectOption('4');
  await sheet(page).getByRole('button', { name: 'Section B' }).click();
  assert.equal(await sheet(page).getByRole('button', { name: 'Section B' }).getAttribute('aria-pressed'), 'true');
  await inside(sheet(page).locator('.sheet-body'), 'quiz sections');
  await shot(page, 'quiz-sections');
  await sheet(page).getByRole('button', { name: 'Save draft' }).click();
  await until('the quiz to be limited', async () => (await db.query(
    "SELECT s.name FROM tests t JOIN test_sections x ON x.test_id = t.id JOIN sections s ON s.id = x.section_id WHERE t.title = 'Only section B'",
  ))[0][0]?.name === 'B');

  await page.goto(`${origin}/faculty/reports`);
  await page.getByRole('combobox', { name: 'Section' }).waitFor();
  await page.getByRole('combobox', { name: 'Year' }).selectOption('4');
  await page.getByRole('combobox', { name: 'Section' }).selectOption({ label: 'Section B' });
  await overflow(page);
  await done(page);
});

await check('next semester, then finishing the last year', async () => {
  await add('MOV001', 'student', 'Meera Mover', 0);
  await db.query("UPDATE users SET year = 3 WHERE reg_id = 'MOV001'");
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/classes`);
  await page.getByRole('button', { name: 'Next semester for year 4' }).click();
  await until('semester 8', async () => (await db.query('SELECT term FROM class_years WHERE year = 4'))[0][0]?.term === 2);
  await page.getByRole('button', { name: 'Move year 4 up' }).click();
  await sheet(page).getByText('Year 4 is the last year.').waitFor();
  await inside(sheet(page).locator('.sheet-body'), 'finish year panel');
  await shot(page, 'finish-year');
  await sheet(page).getByRole('button', { name: /^Switch off \d+ students?$/ }).click();
  await until('the year to be switched off', async () => (await db.query("SELECT COUNT(*) AS n FROM users WHERE reg_id LIKE 'SEC0%' AND active = 1"))[0][0].n === 0);
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM sections WHERE year = 4'))[0][0].n, 0);

  await page.getByRole('button', { name: 'Move year 3 up' }).waitFor();
  await page.getByRole('button', { name: 'Move year 3 up' }).click();
  await sheet(page).getByText('Year 3 moves to year 4.').waitFor();
  await shot(page, 'move-up');
  await sheet(page).getByRole('button', { name: /^Move \d+ students?$/ }).click();
  await until('year 3 to be empty', async () => (await db.query("SELECT COUNT(*) AS n FROM users WHERE role = 'student' AND year = 3 AND active = 1 AND deleted_at IS NULL"))[0][0].n === 0);
  await overflow(page);
  await done(page);
});

/* ---------- Problem files, team rankings and backup ---------- */
await check('faculty upload problems from a file, checked before anything is added', async () => {
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('button', { name: 'Upload problems' }).click();
  const [[before]] = await db.query('SELECT COUNT(*) AS n FROM coding_problems');
  const csv = ['Link,Title,Description', 'https://leetcode.com/problems/valid-anagram/,,', ',Largest of three,"Read three numbers.\nPrint the largest."', 'leetcode.com/problems/two-sum,,'].join('\n');
  await sheet(page).locator('#problem-file').setInputFiles({ name: 'problems.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await sheet(page).locator('.count.ok b', { hasText: '2' }).waitFor();
  await sheet(page).getByText('That problem is already in your list').waitFor();
  await inside(sheet(page).locator('.sheet-body'), 'problem upload');
  await shot(page, 'coding-file');
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM coding_problems'))[0][0].n, before.n, 'nothing added by checking');
  await sheet(page).getByRole('button', { name: 'Add 2 problems' }).click();
  await sheet(page).getByText('Added 2 problems').waitFor();
  await sheet(page).getByRole('button', { name: 'Finish' }).click();
  await page.getByRole('button', { name: 'Valid anagram', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Largest of three', exact: true }).waitFor();
  await overflow(page);
  await done(page);
});

await check('students see the top teams of their section and year', async () => {
  const section = async (name) => (await db.query('INSERT INTO sections (year, name) VALUES (2, ?)', [name]))[0].insertId;
  const [a, b] = [await section('R'), await section('S')];
  const team = async (name, sectionId, regIds, xp) => {
    const [made] = await db.query('INSERT INTO teams (name, section_id) VALUES (?, ?)', [name, sectionId]);
    for (const [i, regId] of regIds.entries()) {
      await add(regId, 'student', `Ranked ${regId}`, 0);
      const id = await userId(regId);
      await db.query('UPDATE users SET section_id = ? WHERE id = ?', [sectionId, id]);
      await db.query('INSERT INTO team_members (user_id, team_id) VALUES (?, ?)', [id, made.insertId]);
      await db.query('INSERT INTO user_xp (user_id, xp) VALUES (?, ?)', [id, xp[i]]);
    }
  };
  await team('Falcons', a, ['TMB001', 'TMB002'], [100, 200]);
  await team('A very long team name that has to wrap on a phone', a, ['TMB003'], [400]);
  await team('Herons', b, ['TMB004'], [900]);
  for (const width of [320, 1280]) {
    const student = await asStudent('TMB001', width);
    await student.goto(`${origin}/student/leaderboard`);
    await student.getByRole('tab', { name: 'Teams' }).click();
    const rows = student.locator('.rw-team');
    await rows.nth(1).waitFor();
    assert.match(await rows.nth(0).innerText(), /A very long team name[\s\S]*400 XP each/);
    assert.match(await rows.nth(1).innerText(), /Falcons \(your team\)[\s\S]*2 members · 300 XP in all[\s\S]*150 XP each/);
    await student.getByText('top team: A very long team name').waitFor();
    await overflow(student);
    await shot(student, `team-board-section-${width}`);
    await student.getByRole('tab', { name: 'My year' }).click();
    await rows.nth(2).waitFor();
    assert.match(await rows.nth(0).innerText(), /Herons[\s\S]*Section S[\s\S]*900 XP each/);
    assert.equal(await student.getByText('Ranked TMB004').count(), 0, 'no student is named');
    await overflow(student);
    await shot(student, `team-board-year-${width}`);
    await student.getByRole('tab', { name: 'Students' }).click();
    await student.locator('.rw-row.me').waitFor();
    await done(student);
  }
});

await check('faculty add team tasks from a file, from the Teams page and inside a team; a lead cannot', async () => {
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/teams`);
  await page.getByRole('button', { name: 'Upload tasks' }).click();
  // A real date cell from Excel, and one typed day first.
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['Team', 'Task', 'Roll no', 'Due', 'Priority'],
    ['Falcons', 'From a file: screens', 'TMB002', new Date(Date.UTC(2030, 11, 5)), 'High'],
    ['Herons', 'From a file: report', '', '07/12/2030', ''],
    ['Falcons', 'From a file: wrong member', 'TMB004', '', ''],
  ], { cellDates: false }), 'Tasks');
  await sheet(page).locator('#task-file').setInputFiles({ name: 'tasks.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) });
  await sheet(page).locator('.count.ok b', { hasText: '2' }).waitFor();
  await sheet(page).getByText('TMB004 is not in Falcons').waitFor();
  await inside(sheet(page).locator('.sheet-body'), 'task upload');
  await shot(page, 'task-file');
  await sheet(page).getByRole('button', { name: 'Add 2 tasks' }).click();
  await sheet(page).getByText('Added 2 tasks').waitFor();
  await sheet(page).getByRole('button', { name: 'Finish' }).click();
  const [made] = await db.query("SELECT title, DATE_FORMAT(due_on, '%Y-%m-%d') AS due, priority FROM team_tasks WHERE title LIKE 'From a file%' ORDER BY title");
  assert.deepEqual(made.map((row) => [row.due, row.priority]), [['2030-12-07', 'normal'], ['2030-12-05', 'high']]);
  await overflow(page);

  const [[falcons]] = await db.query("SELECT id FROM teams WHERE name = 'Falcons'");
  await page.goto(`${origin}/faculty/teams/${falcons.id}`);
  await page.getByRole('button', { name: 'Upload tasks' }).click();
  await sheet(page).locator('#task-file').setInputFiles({ name: 'tasks.csv', mimeType: 'text/csv', buffer: Buffer.from('Task\nFrom a file: inside the team') });
  await sheet(page).getByRole('button', { name: 'Add 1 task' }).click();
  await sheet(page).getByRole('button', { name: 'Finish' }).click();
  await page.getByRole('tab', { name: 'Tasks' }).click();
  await page.getByText('From a file: inside the team').first().waitFor();
  await overflow(page);
  await done(page);

  await db.query('UPDATE teams SET lead_id = (SELECT id FROM users WHERE reg_id = ?) WHERE id = ?', ['TMB001', falcons.id]);
  const lead = await asStudent('TMB001', 375);
  await lead.goto(`${origin}/student/team`);
  await lead.getByRole('tab', { name: 'Tasks' }).click();
  await lead.getByRole('button', { name: 'Assign task' }).waitFor();
  assert.equal(await lead.getByRole('button', { name: 'Upload tasks' }).count(), 0, 'a lead has no upload');
  await done(lead);
});

await check('faculty keep problems under a topic: upload, assign all, add one later, move and delete', async () => {
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('button', { name: 'New topic' }).click();
  await sheet(page).getByRole('button', { name: 'Create topic' }).click();
  await sheet(page).getByText('Give the topic a name').waitFor();
  await sheet(page).getByLabel('Topic name').fill('If statement');
  await sheet(page).getByRole('button', { name: 'Create topic' }).click();
  const topic = page.locator('.cd-topic', { has: page.getByRole('heading', { name: 'If statement' }) });
  await topic.getByText('No problems yet').waitFor();
  assert.equal(await topic.getByRole('button', { name: 'Assign all of If statement' }).isDisabled(), true);

  await topic.getByRole('button', { name: 'Upload problems to If statement' }).click();
  const csv = ['Title,Description', 'Positive or negative,Read a number.', 'Pass or fail,Read a mark.'].join('\n');
  await sheet(page).locator('#problem-file').setInputFiles({ name: 'if.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await sheet(page).getByRole('button', { name: 'Add 2 problems' }).click();
  await sheet(page).getByRole('button', { name: 'Finish' }).click();
  await topic.getByText('2 problems · not assigned yet').waitFor();

  await topic.getByRole('button', { name: 'Assign all of If statement' }).click();
  await sheet(page).getByLabel('Teams', { exact: true }).check();
  await sheet(page).getByLabel('Falcons', { exact: true }).check();
  await sheet(page).getByRole('button', { name: 'Assign to 1 team' }).click();
  await topic.getByText('2 problems · 0 of 4 solved').waitFor();

  await topic.getByRole('button', { name: 'Add a problem to If statement' }).click();
  assert.equal(await sheet(page).getByLabel(/Also give it to the 2 students who have this topic/).isChecked(), true);
  await sheet(page).getByRole('tab', { name: 'Write my own' }).click();
  await sheet(page).getByLabel('Title').fill('Largest of two');
  await sheet(page).getByLabel('Problem', { exact: true }).fill('Read two numbers.');
  await inside(sheet(page).locator('.sheet-body'), 'add to a topic');
  await shot(page, 'topic-add');
  await sheet(page).getByRole('button', { name: 'Add to my list' }).click();
  await topic.getByText('3 problems · 0 of 6 solved').waitFor();
  await overflow(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await overflow(page);
  await shot(page, 'topics-faculty-320');
  await page.setViewportSize({ width: 375, height: 860 });

  // Tapping anywhere on a row opens the problem; its Assign button still only assigns.
  const row = topic.locator('.cd-problem', { hasText: 'Pass or fail' });
  await row.locator('small').first().click();
  await sheet(page).getByText('Edit the problem').click();
  assert.equal(await sheet(page).count(), 1);
  // The topic changes as soon as it is chosen.
  await sheet(page).getByRole('combobox', { name: 'Topic' }).selectOption('');
  await until('the problem to move', async () => (await db.query("SELECT topic_id AS t FROM coding_problems WHERE title = 'Pass or fail'"))[0][0].t === null);
  await sheet(page).getByRole('button', { name: 'Close' }).click();
  await row.waitFor({ state: 'detached' });
  await topic.locator('.cd-problem', { hasText: 'Largest of two' }).getByRole('button', { name: 'Assign Largest of two' }).click();
  await sheet(page).getByRole('heading', { name: 'Assign Largest of two' }).waitFor();
  assert.equal(await sheet(page).count(), 1);
  await sheet(page).getByRole('button', { name: 'Close' }).click();
  await done(page);
});

await check('a student sees problems by topic, with New and Completed; a tap opens one', async () => {
  const id = await userId('TMB001');
  await db.query("INSERT INTO coding_solves (problem_id, user_id, status, solved_at) SELECT id, ?, 'solved', UTC_TIMESTAMP() FROM coding_problems WHERE title = 'Positive or negative'", [id]);
  const student = await asStudent('TMB001', 320);
  await student.goto(`${origin}/student/coding`);
  const topic = student.locator('.cd-topic', { has: student.getByRole('heading', { name: 'If statement' }) });
  await topic.getByText('1 of 2 done').waitFor();
  await topic.getByText('1 new').waitFor();
  await topic.locator('.cd-mine', { hasText: 'Positive or negative' }).getByText('Completed').waitFor();
  await topic.locator('.cd-mine', { hasText: 'Largest of two' }).getByText('New', { exact: true }).waitFor();
  await student.getByRole('heading', { name: 'No topic' }).waitFor();
  await overflow(student);
  await shot(student, 'topics-student-320');
  await topic.locator('.cd-mine', { hasText: 'Largest of two' }).locator('small').first().click();
  await sheet(student).getByText('Read two numbers.').waitFor();
  await sheet(student).getByRole('button', { name: 'Close' }).click();

  await db.query("INSERT INTO coding_solves (problem_id, user_id, status, solved_at) SELECT id, ?, 'solved', UTC_TIMESTAMP() FROM coding_problems WHERE title = 'Largest of two'", [id]);
  await student.reload();
  await topic.locator('.cd-topic-head').getByText('Completed').waitFor();
  await done(student);

  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'More for the topic If statement' }).click();
  await page.getByRole('menuitem', { name: 'Delete topic' }).click();
  await page.getByRole('heading', { name: 'Your problems' }).waitFor();
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM coding_problems WHERE title IN ('Positive or negative', 'Pass or fail', 'Largest of two')"))[0][0].n, 3);
  await done(page);
});

await check('tapping a quiz card opens it, for faculty and for students', async () => {
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/quizzes`);
  const card = page.locator('article.quiz').first();
  await card.locator('.facts-row').click();
  await page.waitForURL(/\/faculty\/quizzes\/\d+$/);
  // A button inside the card keeps doing its own thing.
  await page.goto(`${origin}/faculty/quizzes`);
  await card.getByRole('button', { name: /^More actions/ }).click();
  await page.getByRole('menuitem', { name: 'Edit settings' }).click();
  await sheet(page).waitFor();
  assert.match(page.url(), /\/faculty\/quizzes$/);
  await done(page);

  const student = await asStudent('22CS080', 375);
  await student.goto(`${origin}/student`);
  await student.locator('.rw-line', { has: student.locator('.rw-score') }).first().locator('small').click();
  await student.waitForURL(/\/student\/results\/\d+$/);
  await student.goto(`${origin}/student/quizzes`);
  await student.getByRole('button', { name: /^Done/ }).click();
  await student.locator('article.quiz').first().locator('.facts-row').click();
  await student.waitForURL(/\/student\/results\/\d+$/);
  await done(student);
});

await check('topics open one at a time, several teams are chosen at once, and deadlines can be changed', async () => {
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  for (const name of ['Alpha topic', 'Beta topic']) {
    await page.getByRole('button', { name: 'New topic' }).click();
    await sheet(page).getByLabel('Topic name').fill(name);
    await sheet(page).getByRole('button', { name: 'Create topic' }).click();
    await page.getByRole('button', { name, exact: true }).waitFor();
    await page.getByRole('button', { name: `Add a problem to ${name}` }).click();
    await sheet(page).getByRole('tab', { name: 'Write my own' }).click();
    await sheet(page).getByLabel('Title').fill(`${name} problem`);
    await sheet(page).getByLabel('Problem', { exact: true }).fill('Do it.');
    await sheet(page).getByRole('button', { name: 'Add to my list' }).click();
    await page.getByRole('button', { name: `${name} problem`, exact: true }).waitFor();
  }
  const fold = (name) => page.getByRole('button', { name, exact: true });
  assert.equal(await fold('Beta topic').getAttribute('aria-expanded'), 'true');
  assert.equal(await fold('Alpha topic').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.getByRole('button', { name: 'Alpha topic problem', exact: true }).count(), 0, 'closed topics hide their problems');
  await fold('Alpha topic').click();
  await page.getByRole('button', { name: 'Alpha topic problem', exact: true }).waitFor();
  assert.equal(await fold('Beta topic').getAttribute('aria-expanded'), 'false');
  // Tapping anywhere on the heading works too.
  await page.locator('.cd-topic', { has: fold('Beta topic') }).locator('.cd-topic-head small').click();
  assert.equal(await fold('Beta topic').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.getByRole('button', { name: 'Alpha topic problem', exact: true }).count(), 0);
  await overflow(page);
  await shot(page, 'accordion-faculty');
  // Uploading into a closed topic opens it, so what was added is seen.
  await page.getByRole('button', { name: 'Upload problems', exact: true }).click();
  await sheet(page).getByLabel('Topic').selectOption({ label: 'Alpha topic' });
  await sheet(page).locator('#problem-file').setInputFiles({ name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from('Title,Description\nAlpha from a file,Do it.') });
  await sheet(page).getByRole('button', { name: 'Add 1 problem' }).click();
  await sheet(page).getByRole('button', { name: 'Finish' }).click();
  await page.getByRole('button', { name: 'Alpha from a file', exact: true }).waitFor();
  assert.equal(await fold('Alpha topic').getAttribute('aria-expanded'), 'true');
  await fold('Beta topic').click();

  await page.getByRole('button', { name: 'Assign all of Beta topic' }).click();
  await sheet(page).getByLabel('Teams', { exact: true }).check();
  await sheet(page).getByRole('button', { name: 'Assign', exact: true }).click();
  await sheet(page).getByText('Choose at least one team').waitFor();
  await sheet(page).getByLabel('Falcons', { exact: true }).check();
  await sheet(page).getByLabel('Herons', { exact: true }).check();
  await sheet(page).getByLabel('Deadline (optional)').fill('2020-01-02');
  await inside(sheet(page).locator('.sheet-body'), 'assign to teams');
  await shot(page, 'assign-teams');
  await sheet(page).getByRole('button', { name: 'Assign to 2 teams' }).click();
  const row = page.locator('.cd-problem', { hasText: 'Beta topic problem' });
  await row.getByText('0 of 3 solved · due 2 Jan').waitFor();
  await row.getByText('3 overdue').waitFor();
  await overflow(page);

  await row.locator('small').first().click();
  await sheet(page).getByText('Status: 3 students').waitFor();
  await sheet(page).getByRole('button', { name: /^Overdue/ }).click();
  assert.equal(await sheet(page).locator('.cd-student').count(), 3);
  await inside(sheet(page).locator('.sheet-body'), 'status panel');
  await shot(page, 'status-panel');
  await sheet(page).getByLabel('Tick Ranked TMB001').check();
  await sheet(page).getByLabel('Deadline', { exact: true }).fill('2030-03-04');
  await sheet(page).getByRole('button', { name: 'Set for 1 ticked' }).click();
  await until('one deadline to move', async () => (await db.query(
    "SELECT COUNT(*) AS n FROM coding_assignments a JOIN coding_problems p ON p.id = a.problem_id WHERE p.title = 'Beta topic problem' AND a.due_on = '2030-03-04'",
  ))[0][0].n === 1);
  await sheet(page).getByRole('button', { name: /^All/ }).click();
  await sheet(page).getByText(/due 4 Mar/).waitFor();
  await page.setViewportSize({ width: 320, height: 800 });
  await inside(sheet(page).locator('.sheet-body'), 'status panel at 320');
  await sheet(page).getByRole('button', { name: 'Close' }).click();
  await row.getByText('0 of 3 solved · dates vary').waitFor();
  await overflow(page);
  await done(page);
});

await check('late work is not accepted until faculty approve it in the Late work tab', async () => {
  const id = await userId('TMB002');
  const xp = async () => Number((await db.query('SELECT COALESCE(MAX(xp), 0) AS xp FROM user_xp WHERE user_id = ?', [id]))[0][0].xp);
  const before = await xp();
  const student = await asStudent('TMB002', 320);
  await student.goto(`${origin}/student/coding`);
  const mine = student.locator('.cd-mine', { hasText: 'Beta topic problem' });
  await student.getByRole('button', { name: 'Beta topic', exact: true }).waitFor();
  if (await student.getByRole('button', { name: 'Beta topic', exact: true }).getAttribute('aria-expanded') === 'false') await student.getByRole('button', { name: 'Beta topic', exact: true }).click();
  await mine.getByText('Overdue').waitFor();
  await overflow(student);
  await sendShots(student, 'TMB002', 'Beta topic problem', [small]);
  if (await student.getByRole('button', { name: 'Beta topic', exact: true }).getAttribute('aria-expanded') === 'false') await student.getByRole('button', { name: 'Beta topic', exact: true }).click();
  await mine.getByText('Late: waiting for approval').waitFor();
  await overflow(student);
  await shot(student, 'late-student');
  assert.equal(await xp(), before, 'no XP yet');

  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('tab', { name: 'Late work · 1' }).click();
  const card = page.locator('.cd-card');
  await card.getByText('Deadline was 2 Jan').waitFor();
  await overflow(page);
  await shot(page, 'late-faculty');
  await page.getByRole('button', { name: 'Approve Beta topic problem for Ranked TMB002' }).click();
  await page.getByText('No late work to approve.').waitFor();
  await page.getByRole('button', { name: /^Approved/ }).click();
  await page.locator('.cd-card', { hasText: 'Ranked TMB002' }).waitFor();
  assert.equal(await xp(), before + 15);
  await page.getByRole('tab', { name: 'Late work', exact: true }).waitFor();
  await done(page);
  await student.reload();
  await student.getByRole('button', { name: 'Beta topic', exact: true }).waitFor();
  if (await student.getByRole('button', { name: 'Beta topic', exact: true }).getAttribute('aria-expanded') === 'false') await student.getByRole('button', { name: 'Beta topic', exact: true }).click();
  await mine.getByText('Completed').waitFor();
  await mine.getByText('Late', { exact: true }).waitFor();
  await done(student);
});

await check('faculty extend late work, one or many, and move a problem to another topic', async () => {
  // Two late screenshots, waiting.
  const [[problem]] = await db.query("SELECT id FROM coding_problems WHERE title = 'Alpha topic problem'");
  for (const regId of ['TMB001', 'TMB002']) {
    const id = await userId(regId);
    await db.query("INSERT INTO coding_assignments (problem_id, user_id, via, due_on) VALUES (?, ?, 'chosen', '2020-01-01') ON DUPLICATE KEY UPDATE due_on = '2020-01-01'", [problem.id, id]);
    await db.query("INSERT INTO coding_solves (problem_id, user_id, status, sent_at, late) VALUES (?, ?, 'waiting', UTC_TIMESTAMP(), 1) ON DUPLICATE KEY UPDATE status = 'waiting', late = 1, sent_at = UTC_TIMESTAMP()", [problem.id, id]);
  }
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('tab', { name: 'Late work · 2' }).click();
  await page.getByRole('button', { name: 'Extend deadline for 0 ticked' }).waitFor();
  await page.getByRole('button', { name: 'Extend the deadline for Ranked TMB001, Alpha topic problem' }).click();
  await sheet(page).getByRole('button', { name: 'Extend', exact: true }).click();
  await sheet(page).getByText('Choose the new deadline').waitFor();
  await sheet(page).getByLabel('New deadline').fill('2099-02-03');
  await sheet(page).getByRole('button', { name: 'Extend', exact: true }).click();
  await page.getByRole('tab', { name: 'Late work · 1' }).waitFor();
  await page.getByLabel('Tick all 1').check();
  await overflow(page);
  await shot(page, 'late-extend');
  await page.getByRole('button', { name: 'Extend deadline for 1 ticked' }).click();
  await sheet(page).getByLabel('New deadline').fill('2099-02-04');
  await sheet(page).getByRole('button', { name: 'Extend', exact: true }).click();
  await page.getByText('No late work to approve.').waitFor();
  const [dates] = await db.query("SELECT DATE_FORMAT(a.due_on, '%Y-%m-%d') AS due, s.late FROM coding_assignments a JOIN coding_solves s USING (problem_id, user_id) WHERE a.problem_id = ? ORDER BY a.due_on", [problem.id]);
  assert.deepEqual(dates.map((row) => [row.due, row.late]), [['2099-02-03', 0], ['2099-02-04', 0]]);

  // Moving a problem: from the row's menu, and from its panel.
  await page.getByRole('tab', { name: 'Problems' }).click();
  const alpha = page.getByRole('button', { name: 'Alpha topic', exact: true });
  if (await alpha.getAttribute('aria-expanded') === 'false') await alpha.click();
  await page.getByRole('button', { name: 'More for Alpha topic problem' }).click();
  await page.getByRole('menuitem', { name: 'Move to topic' }).click();
  await sheet(page).getByLabel('Topic').selectOption({ label: 'Beta topic' });
  await sheet(page).getByRole('button', { name: 'Move', exact: true }).click();
  await sheet(page).waitFor({ state: 'detached' });
  await page.locator('.cd-topic', { has: page.getByRole('button', { name: 'Beta topic', exact: true }) }).getByRole('button', { name: 'Alpha topic problem', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Beta topic', exact: true }).getAttribute('aria-expanded'), 'true');
  await page.getByRole('button', { name: 'Alpha topic problem', exact: true }).click();
  await sheet(page).getByLabel('Topic').selectOption({ label: 'Alpha topic' });
  await until('the problem to move back', async () => (await db.query(
    "SELECT t.name FROM coding_problems p JOIN coding_topics t ON t.id = p.topic_id WHERE p.title = 'Alpha topic problem'",
  ))[0][0]?.name === 'Alpha topic');
  await sheet(page).getByRole('button', { name: 'Close' }).click();
  await overflow(page);
  await done(page);
});

await check('faculty search, group and step through screenshots beside the problem', async () => {
  // The two solves left waiting above get a picture each (a copy of one already stored, told apart by hash).
  const [[problem]] = await db.query("SELECT id FROM coding_problems WHERE title = 'Alpha topic problem'");
  const [[pic]] = await db.query('SELECT stored_name AS name, mime, bytes FROM coding_shots WHERE stored_name IS NOT NULL LIMIT 1');
  const [tmb1, tmb2] = [await userId('TMB001'), await userId('TMB002')];
  for (const [i, id] of [tmb1, tmb2].entries()) {
    await db.query('INSERT INTO coding_shots (problem_id, user_id, position, stored_name, mime, bytes, file_hash) VALUES (?, ?, 0, ?, ?, ?, ?)', [problem.id, id, pic.name, pic.mime, pic.bytes, String(i + 7).repeat(64)]);
  }
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('tab', { name: /^Results/ }).click();
  await page.getByLabel('Search').fill('tmb002');
  await until('one card', async () => (await page.locator('.cd-card').count()) === 1 && (await page.locator('.cd-card').innerText()).includes('TMB002'));
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Problem', exact: true }).click();
  const fold = page.getByRole('button', { name: 'Alpha topic problem', exact: true });
  if (await fold.getAttribute('aria-expanded') === 'false') await fold.click();
  const group = page.locator('.cd-topic', { has: fold });
  await group.getByText(/2 students/).waitFor();
  await overflow(page);
  await shot(page, 'review-groups');

  // Who has the problem, as a file.
  await group.getByRole('button', { name: 'Problem and who has not sent' }).click();
  await sheet(page).getByRole('button', { name: /^Not sent yet/ }).waitFor();
  const [file] = await Promise.all([page.waitForEvent('download'), sheet(page).getByRole('button', { name: 'Download all as CSV' }).click()]);
  assert.equal(file.suggestedFilename(), 'Alpha topic problem.csv');
  const csv = readFileSync(await file.path(), 'utf8');
  assert.ok(csv.includes('"TMB001"') && csv.includes('"Waiting"'), csv);
  await sheet(page).getByRole('button', { name: 'Close' }).click();

  // The viewer: the problem beside the picture, the next student, and keys.
  await group.getByRole('button', { name: 'Look at Ranked TMB001’s screenshots for Alpha topic problem' }).click();
  await sheet(page).locator('.cd-problem-text').getByText('Alpha topic problem').waitFor();
  await overflow(page);
  await shot(page, 'review-viewer');
  const forward = await sheet(page).getByRole('button', { name: 'Next student' }).isEnabled();
  await page.keyboard.press(forward ? 'ArrowRight' : 'ArrowLeft');
  await sheet(page).getByRole('heading', { name: /Ranked TMB002/ }).waitFor();
  await page.keyboard.press('b');
  await sheet(page).getByRole('button', { name: 'The code is cut off' }).click();
  assert.equal(await sheet(page).getByLabel('What is wrong').inputValue(), 'The code is cut off');
  await sheet(page).getByRole('button', { name: 'Send back', exact: true }).click();
  await sheet(page).getByRole('heading', { name: /·/ }).waitFor(); // back in the viewer, on the next one
  await sheet(page).getByRole('button', { name: 'Close' }).click();

  // The rest of the group's page at once.
  page.once('dialog', (dialog) => dialog.accept());
  await group.getByRole('button', { name: /^Confirm these/ }).click();
  await until('both decided', async () => {
    const [rows] = await db.query('SELECT user_id AS id, status, reason FROM coding_solves WHERE problem_id = ? AND user_id IN (?, ?) ORDER BY user_id', [problem.id, tmb1, tmb2]);
    return JSON.stringify(rows.map((r) => [r.status, r.reason])) === JSON.stringify(tmb1 < tmb2 ? [['solved', null], ['rejected', 'The code is cut off']] : [['rejected', 'The code is cut off'], ['solved', null]]);
  });
  await done(page);
});

await check('faculty: teams, a student profile with XP by hand, test cases, and the auto-check on pasted code', async () => {
  await db.query("INSERT INTO settings (name, value) VALUES ('custom_xp', 'true') ON DUPLICATE KEY UPDATE value = 'true'");
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/leaderboard`);
  await page.getByRole('tab', { name: 'Teams' }).click();
  await page.locator('.rw-team').first().waitFor();
  await overflow(page);
  await shot(page, 'leaderboard-teams');
  await page.getByRole('tab', { name: 'Students' }).click();
  const first = page.locator('.rw-open').first();
  await first.waitFor();
  // A tap anywhere on the row opens the profile.
  await first.locator('small').click();
  await sheet(page).getByText('problems solved', { exact: true }).waitFor();
  await sheet(page).locator('.rw-heat').waitFor();
  await overflow(page);
  await shot(page, 'student-profile');
  await sheet(page).getByLabel('XP', { exact: true }).fill('5');
  await sheet(page).getByLabel('Reason').fill('Helped in the lab');
  await sheet(page).getByRole('button', { name: 'Give', exact: true }).click();
  await sheet(page).getByText('Helped in the lab').waitFor();
  assert.equal((await db.query("SELECT xp FROM xp_grants WHERE reason = 'Helped in the lab'"))[0][0].xp, 5);
  await sheet(page).getByRole('button', { name: 'Close' }).click();

  // A problem with a test case.
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('button', { name: 'Add problem' }).first().click();
  await sheet(page).getByRole('tab', { name: 'Write my own' }).click();
  await sheet(page).getByLabel('Title', { exact: true }).fill('Double it');
  await sheet(page).getByLabel('Problem', { exact: true }).fill('Read a number and print twice it.');
  await sheet(page).getByRole('button', { name: 'Add a test case' }).click();
  await sheet(page).getByLabel('Input 1').fill('21');
  await sheet(page).getByLabel('Output 1').fill('42');
  await sheet(page).getByLabel('Example').check();
  await overflow(page);
  await sheet(page).getByRole('button', { name: 'Add to my list' }).click();
  await sheet(page).waitFor({ state: 'detached' });
  const [[problem]] = await db.query("SELECT id, tests FROM coding_problems WHERE title = 'Double it'");
  assert.deepEqual(typeof problem.tests === 'string' ? JSON.parse(problem.tests) : problem.tests, [{ input: '21', output: '42', example: true }]);
  await db.query("INSERT INTO coding_assignments (problem_id, user_id, via) VALUES (?, ?, 'chosen')", [problem.id, await userId('22CS091')]);

  // The student types in the editor (pasting is refused), tries the example here, and submits: judged at once.
  const student = await asStudent('22CS091', 375);
  await student.goto(`${origin}/student/coding`);
  const solve = student.getByRole('button', { name: 'Solve Double it' });
  for (const fold of await student.locator('.cd-fold').all()) {
    if (await solve.count()) break;
    if (await fold.getAttribute('aria-expanded') === 'false') await fold.click();
  }
  await solve.click();
  // A phone opens on the Problem tab; its button moves to the code.
  await sheet(student).getByRole('tab', { name: 'Problem' }).waitFor();
  await sheet(student).getByRole('button', { name: 'Start coding' }).click();
  const editor = sheet(student).getByRole('textbox', { name: 'Your code (Python)' });
  await editor.click();
  await student.keyboard.insertText('print("a whole answer from somewhere else, all at once")');
  await sheet(student).getByText('Paste is turned off here. Type your code.').waitFor();
  assert.equal((await editor.innerText()).trim(), '', 'nothing was let in');
  await student.keyboard.type('print("Mohan Member")\nn = int(input())\ntwice = n + n\nassert twice == n * 2\nprint(twice)');
  await sheet(student).getByRole('button', { name: 'Run examples' }).click();
  await sheet(student).getByText('Examples: 1 of 1 right').waitFor({ timeout: 90_000 });
  assert.equal(await sheet(student).locator('input[type=file]').count(), 0, 'no screenshots for code');
  await sheet(student).getByRole('button', { name: 'Submit' }).click();
  await sheet(student).locator('.cd-verdict.accepted').getByText('+15 XP').waitFor({ timeout: 60_000 });
  await overflow(student);
  await shot(student, 'send-code');
  const [[solve1]] = await db.query('SELECT status, check_result AS result, tries, pastes FROM coding_solves WHERE problem_id = ?', [problem.id]);
  assert.deepEqual([solve1.status, solve1.result, solve1.tries, solve1.pastes], ['solved', 'pass', 1, 1]);

  // Nothing waits for faculty: the result is there to read.
  await page.goto(`${origin}/faculty/coding`);
  await page.getByRole('tab', { name: /^Results/ }).click();
  await page.getByRole('button', { name: /^Confirmed/ }).click();
  await page.getByLabel('Search').fill('Double it');
  const card = page.locator('.cd-card', { hasText: 'Double it' });
  await card.getByText('Auto-check: 1 of 1 tests passed').waitFor();
  await card.getByText('Tried to paste 1×').waitFor();
  await card.getByText('See the code and tests').click();
  await card.locator('.cd-code-view').getByText('print(twice)', { exact: false }).waitFor();
  await overflow(page);
  await shot(page, 'review-autocheck');
  await page.getByText('More filters').click();
  await page.getByLabel('Copy check').selectOption('own');
  await card.waitFor();
  await page.getByLabel('Copy check').selectOption('same');
  await card.waitFor({ state: 'detached' });
  await done(student);
  await done(page);
  await db.query('DELETE FROM coding_problems WHERE id = ?', [problem.id]);
  await db.query("UPDATE settings SET value = 'false' WHERE name = 'custom_xp'");
});

await check('labs: a timed lab, uploads and extra work, the live board, both review views, more time and the report', async () => {
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/labs`);
  await page.getByRole('button', { name: 'New lab' }).click();
  await sheet(page).getByLabel('Title').fill('Lab check · Loops');
  await sheet(page).getByLabel('Year').selectOption({ label: 'Year 2' });
  await sheet(page).getByLabel('Problem 1', { exact: true }).fill('Sum of digits');
  await sheet(page).getByRole('button', { name: 'Add a problem' }).click();
  await sheet(page).getByLabel('Problem 2', { exact: true }).fill('Reverse a number');
  await overflow(page);
  await shot(page, 'lab-new');
  await sheet(page).getByRole('button', { name: 'Save lab' }).click();
  await page.waitForURL(/\/faculty\/labs\/\d+$/);
  const labId = Number(page.url().split('/').at(-1));
  await page.getByText('Opens', { exact: false }).first().waitFor();
  // It opens a little later; for the check it is opened now.
  await db.query('UPDATE labs SET opens_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [labId]);

  const student = await asStudent('22CS091', 375);
  await student.getByText('Lab check · Loops is open').waitFor();
  await student.getByRole('link', { name: /Lab check · Loops is open/ }).click();
  await student.getByRole('button', { name: 'Lab check · Loops' }).click();
  await student.getByRole('timer').waitFor();
  await student.getByRole('button', { name: 'Upload screenshots: Sum of digits' }).click();
  await sheet(student).locator('input[type=file]').setInputFiles(small);
  await sheet(student).locator('.cd-thumbs li').waitFor();
  await sheet(student).getByRole('button', { name: 'Send' }).click();
  await sheet(student).waitFor({ state: 'detached' });
  await student.getByText('Sent', { exact: true }).waitFor();
  await student.getByRole('tab', { name: /Extra/ }).click();
  await student.getByRole('button', { name: 'Add extra work' }).click();
  await sheet(student).locator('input[type=file]').setInputFiles(small);
  await sheet(student).getByLabel('What is it?').fill('Also with a while loop');
  await sheet(student).getByRole('button', { name: 'Send' }).click();
  await sheet(student).waitFor({ state: 'detached' });
  await student.getByText('Also with a while loop', { exact: false }).waitFor();
  await overflow(student);
  await shot(student, 'lab-student');

  // The projector board: problems sent, never marks.
  const board = await asFaculty(1280);
  await board.goto(`${origin}/faculty/labs/${labId}/board`);
  const first = board.locator('.lb-card.p1');
  await first.locator('> b').getByText('Mohan Member', { exact: true }).waitFor();
  await first.locator('.lb-sent').getByText('1 of 2 sent').waitFor();
  await board.getByText('Mohan Member sent problem 1').waitFor();
  // His details on hover: each problem, and the badge for sending first.
  await first.hover();
  const tip = first.getByRole('tooltip');
  await tip.getByText('Working on P2').waitFor({ state: 'visible' });
  assert.match(await tip.innerText(), /22CS091[\s\S]*P1[\s\S]*P2[\s\S]*First to send/);
  await board.getByRole('button', { name: 'Show full live board' }).click();
  await board.getByRole('dialog', { name: 'Full live board' }).getByText('22CS091').waitFor();
  await board.getByRole('button', { name: 'Close' }).click();
  await board.getByRole('dialog', { name: 'Full live board' }).waitFor({ state: 'detached' });
  await overflow(board);
  await shot(board, 'lab-board');

  await page.reload();
  await page.getByRole('button', { name: /^To check 1/ }).click();
  await overflow(page);
  await shot(page, 'lab-status');
  await page.locator('.lb-table').getByRole('button', { name: 'Mohan Member' }).click();
  // Student desk: that student, one screen.
  await page.waitForURL(/\/faculty\/labs\?review=\d+&student=\d+$/);
  assert.equal(await page.getByLabel('View').inputValue(), 'desk');
  const sum = page.getByRole('region', { name: 'Sum of digits' });
  await page.getByRole('img', { name: 'Mohan Member, Sum of digits, screenshot 1' }).waitFor();
  await page.getByLabel('Other marks for Mohan Member, Sum of digits').fill('8');
  await page.getByLabel('Other marks for Mohan Member, Sum of digits').press('Enter');
  await sum.getByText('8 / 10').waitFor();
  await page.getByLabel('Extra marks for Mohan Member, extra work 1').fill('4');
  await page.getByLabel('Extra marks for Mohan Member, extra work 1').press('Enter');
  await page.getByText('8 / 20 + 4 extra').waitFor();
  await overflow(page);
  await shot(page, 'lab-desk-phone');
  // Problem wall, from the same list of views, and the choice is remembered.
  await page.getByLabel('View').selectOption({ label: 'Problem wall' });
  const card = page.getByRole('article', { name: 'Mohan Member, Sum of digits' });
  await card.getByRole('button', { name: 'Give 10 for Mohan Member, Sum of digits' }).click();
  await card.getByText('10 / 10').waitFor();
  await card.getByRole('button', { name: 'Give 5 for Mohan Member, Sum of digits' }).click();
  await card.getByText('5 / 10').waitFor();
  await page.getByRole('button', { name: /^Extra/ }).click();
  await page.getByRole('article', { name: 'Mohan Member, extra work' }).getByText('4', { exact: true }).waitFor();
  await overflow(page);
  await shot(page, 'lab-wall-phone');
  await page.reload();
  assert.equal(await page.getByLabel('View').inputValue(), 'wall');

  // On a laptop.
  await board.goto(`${origin}/faculty/labs?review=${labId}`);
  await board.getByLabel('Show').selectOption('all');
  await board.getByRole('img', { name: /^Mohan Member, Sum of digits/ }).waitFor();
  await overflow(board);
  await shot(board, 'lab-desk');
  await board.getByLabel('View').selectOption({ label: 'Problem wall' });
  await board.getByRole('article', { name: 'Mohan Member, Sum of digits' }).waitFor();
  await overflow(board);
  await shot(board, 'lab-wall');
  await board.goto(`${origin}/faculty/labs/${labId}/board`);

  // The student sees that it was looked at, and no score anywhere.
  await student.reload();
  await student.getByRole('button', { name: 'Lab check · Loops' }).waitFor();
  assert.doesNotMatch(await student.locator('main').innerText(), /\d+ \/ \d+|marks/i);
  await student.getByRole('button', { name: 'Lab check · Loops' }).click();
  await student.getByText('Checked', { exact: true }).waitFor();
  assert.doesNotMatch(await student.locator('main').innerText(), /\d+ \/ \d+|marks/i);
  await shot(student, 'lab-student-checked');

  // The board still counts problems, not marks.
  await board.reload();
  await board.locator('.lb-card.p1 .lb-sent').getByText('1 of 2 sent').waitFor();
  assert.equal(await board.getByText('5 / 10').count(), 0);

  await page.goto(`${origin}/faculty/labs/${labId}`);
  await page.getByRole('button', { name: 'More time' }).click();
  await sheet(page).getByRole('button', { name: 'Give more time' }).click();
  await page.getByText('The lab has more time').waitFor();
  const [[{ closes }]] = await db.query('SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), closes_at) AS closes FROM labs WHERE id = ?', [labId]);
  assert.ok(closes > 60, `closes in ${closes} minutes`);

  await page.goto(`${origin}/faculty/labs`);
  await page.getByRole('tab', { name: /^Review/ }).click();
  await page.getByText('Nothing is waiting for marks here.', { exact: false }).waitFor();
  await page.getByRole('tab', { name: 'Labs' }).click();
  await page.getByRole('button', { name: 'Lab report' }).click();
  await sheet(page).getByLabel('Year').selectOption({ label: 'Year 2' });
  const [download] = await Promise.all([page.waitForEvent('download'), sheet(page).getByRole('button', { name: 'Download' }).click()]);
  assert.match(download.suggestedFilename(), /^Labs till now · Year 2\.xlsx$/);
  await done(student);
  await done(board);
  await done(page);
  await db.query('DELETE FROM labs WHERE id = ?', [labId]);
});

// Last, as it replaces everything and signs everyone out.
await check('faculty download a backup, lose data, and get all of it back from the file', async () => {
  const counts = async () => {
    const out = {};
    for (const table of ['users', 'teams', 'tests', 'questions', 'test_attempts', 'coding_problems', 'coding_solves', 'coding_shots', 'user_xp', 'team_tasks']) {
      out[table] = Number((await db.query(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n);
    }
    return out;
  };
  const page = await asFaculty(375);
  await page.goto(`${origin}/faculty/more`);
  await page.getByRole('link', { name: 'Backup' }).click();
  await page.getByRole('heading', { name: 'Download everything' }).waitFor();
  await overflow(page);
  await shot(page, 'backup-download');
  const before = await counts();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download backup' }).click()]);
  assert.match(download.suggestedFilename(), /^quiz-backup-[\d-]+\.zip$/);
  const file = join(fileDir, '..', `e2e-${Date.now()}.zip`);
  await download.saveAs(file);

  // The server loses a screenshot, as after an update with no disk: the page says so and puts it back.
  const [[shotRow]] = await db.query('SELECT stored_name AS name FROM coding_shots WHERE stored_name IS NOT NULL ORDER BY id DESC LIMIT 1');
  const lost = join(fileDir, 'coding', shotRow.name);
  const original = readFileSync(lost);
  rmSync(lost);
  await page.reload();
  await page.getByText(/missing on the server, so a download made now will not have/).waitFor();
  await overflow(page);
  await shot(page, 'backup-missing');
  await page.getByRole('tab', { name: 'Upload' }).click();
  await overflow(page);
  await shot(page, 'backup-modes');
  await page.locator('#backup-file').setInputFiles(file);
  const put = page.getByRole('button', { name: 'Put back 1 file' });
  await put.waitFor();
  await overflow(page);
  await shot(page, 'backup-putback');
  await put.click();
  await page.getByRole('heading', { name: '1 file put back' }).waitFor();
  await page.getByText('No file is missing now.', { exact: false }).waitFor();
  assert.deepEqual(readFileSync(lost), original);
  assert.deepEqual(await counts(), before);
  await page.getByRole('button', { name: 'Choose another file' }).click();

  await db.query('DELETE FROM teams');
  await db.query('DELETE FROM tests');
  await db.query('DELETE FROM coding_problems');

  await page.getByRole('radio', { name: /Restore everything/ }).check();
  await page.locator('#backup-file').setInputFiles({ name: 'notes.zip', mimeType: 'application/zip', buffer: Buffer.from('not a backup') });
  await page.getByText(/This is not a usable backup/).waitFor();
  await page.locator('#backup-file').setInputFiles(file);
  await page.getByText('every part checked and complete').waitFor();
  await overflow(page);
  await shot(page, 'backup-check');
  const go = page.getByRole('button', { name: 'Save a copy, then restore' });
  assert.equal(await go.isDisabled(), true);
  await page.getByLabel('Type RESTORE to continue').fill('restore');
  const [copy] = await Promise.all([page.waitForEvent('download'), go.click()]);
  assert.match(copy.suggestedFilename(), /^quiz-backup-before-restore-[\d-]+\.zip$/);
  await page.getByRole('heading', { name: 'Restored', exact: true }).waitFor();
  assert.equal(await page.locator('.bk-table td.no').count(), 0);
  await overflow(page);
  await shot(page, 'backup-done');
  await page.setViewportSize({ width: 320, height: 700 });
  await overflow(page);
  assert.deepEqual(await counts(), before);
  rmSync(file, { force: true });
  await page.getByRole('button', { name: 'Sign in again' }).click();
  await page.waitForURL('**/sign-in');
  await page.fill('#regId', 'EMP104');
  await page.fill('#password', 'River7stone');
  await page.click('button[type=submit]');
  await page.waitForURL(/\/faculty$/);
  await done(page);
});

await browser.close();
server.close();
await db.end();
const failed = results.filter((line) => line.startsWith('FAIL')).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
