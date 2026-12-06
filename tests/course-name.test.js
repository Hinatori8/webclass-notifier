import test from 'node:test';
import assert from 'node:assert/strict';
import { splitCourseName } from '../course-name.js';

test('course names: subject and trailing details', () => {
  assert.deepEqual(splitCourseName('サンプル演習(木4、山田、2026年度後期後半)_sbb000001'), { title: 'サンプル演習', suffix: '(木4、山田、2026年度後期後半)_sbb000001' });
  assert.deepEqual(splitCourseName('代数学(3)(金5、山田、2026年度後期)_sbz000002'), { title: '代数学(3)', suffix: '(金5、山田、2026年度後期)_sbz000002' }, 'subject parentheses stay');
  assert.deepEqual(splitCourseName('Listening(1b)(月3、山田、2026年度後期後半)_sbb000003').title, 'Listening(1b)');
  assert.deepEqual(splitCourseName('グループ演習-山田クラス、2026後期後半'), { title: 'グループ演習-山田クラス、2026後期後半', suffix: '' });
  assert.deepEqual(splitCourseName('教務課 手続き用'), { title: '教務課 手続き用', suffix: '' });
  assert.deepEqual(splitCourseName(''), { title: '', suffix: '' });
});
