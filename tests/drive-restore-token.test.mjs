/**
 * "استعادة من Google Drive" sends the Google key it was given.
 * Settings calls fetchPreparedBackup({ accessToken }); the Drive client reads
 * `token`. This pins the mapping between the two.
 * Run: node tests/drive-restore-token.test.mjs
 */
const { fetchPreparedBackup } = await import(new URL('../js/backup-scheduler.js', import.meta.url).href);

let failed = 0;
const seen = [];
const fetchImpl = async (url, init = {}) => {
  seen.push(init.headers?.authorization || init.headers?.Authorization || '');
  const u = String(url);
  const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
  if (u.includes('/files?q=') && u.includes(encodeURIComponent('application/vnd.google-apps.folder'))) return json({ files: [{ id: 'fld1', name: 'Store Hub Backups' }] });
  if (u.includes('/files?q=')) return json({ files: [] });
  return json({ id: 'fld1', name: 'Store Hub Backups' });
};

const res = await fetchPreparedBackup({ accessToken: 'key-123', fetchImpl });
const check = (label, cond) => { if (!cond) { failed++; console.log(`  FAIL  ${label}`); } };
check('every Drive call carried the key', seen.length > 0 && seen.every((h) => h === 'Bearer key-123'));
check('an empty folder reads as "no backup"', res && res.ok === false && res.code === 'NO_BACKUP');
console.log(failed ? `${failed} failed` : `${2 - failed} passed, 0 failed`);
process.exit(failed ? 1 : 0);
