import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dueDay, readProblemFile } from '../src/pages/people/sheetFile.js';

test('a due day is read from an Excel date or day first, and anything else is left for the server', () => {
  for (const [given, day] of [['47822', '2030-12-05'], ['47822.5', '2030-12-05'], ['5/12/2030', '2030-12-05'], ['05-12-2030', '2030-12-05'], ['05.12.2030', '2030-12-05'], ['2030-12-05', '2030-12-05'], ['next week', 'next week'], ['', '']]) {
    assert.equal(dueDay(given), day, given);
  }
});

test('a problem file keeps its Tests column, line breaks and leading spaces, and works without one', async () => {
  const XLSX = await import('xlsx');
  const file = (grid) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(grid), 'Problems');
    return new File([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })], 'problems.xlsx');
  };
  const tests = 'Input:\n3\nOutput:\n  *\n ***\n*****';
  const [row] = await readProblemFile(file([['Link', 'Title', 'Description', 'Hidden test cases'], ['', 'Pyramid', 'Print a pyramid.', tests]]));
  assert.deepEqual([row.row, row.title, row.tests], [2, 'Pyramid', tests]);
  const [plain] = await readProblemFile(file([['Link', 'Title', 'Description'], ['', 'Even or odd', 'Print Even or Odd.']]));
  assert.equal(plain.tests, '');
});
