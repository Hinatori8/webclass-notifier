// Split a WebClass course name into the subject and its trailing details.
// "演習A(木4、山田、2026年度後期後半)_sbb000001" -> { title: '演習A', suffix: '(木4、山田、2026年度後期後半)_sbb000001' }
// Parentheses that belong to the subject itself, such as "代数学(3)", are kept.
export function splitCourseName(name) {
  const full = String(name ?? '').trim();
  let rest = full.replace(/\s*_[A-Za-z0-9]*\d[A-Za-z0-9]*$/, ''); // trailing course code
  const details = rest.match(/^(.*?)\s*([(（][^()（）]*[)）])$/);
  if (details && /年度|、|[月火水木金土日]\d/.test(details[2]) && details[1].trim()) rest = details[1];
  rest = rest.trim();
  if (!rest || rest === full) return { title: full, suffix: '' };
  return { title: rest, suffix: full.slice(full.indexOf(rest) + rest.length).trim() };
}
