// Loads src/worker.js (and the files it imports) as ES modules from a temp folder, for the tests.
const fs = require('fs'), path = require('path'), os = require('os');
module.exports = async function loadWorker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w-'));
  for (const f of ['worker', 'headless', 'app.gen']) fs.writeFileSync(path.join(dir, f + '.mjs'), fs.readFileSync(path.join(__dirname, '..', 'src', f + '.js'), 'utf8').replace(/from '\.\/(headless|app\.gen)\.js'/g, "from './$1.mjs'"));
  return (await import(path.join(dir, 'worker.mjs'))).default;
};
