import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJuwanheziRows } from '../src/lib/discovery.js';

const sample = `
<div class="list-home">
  <div class="py-2 row border-bottom">
    <label for="staticEmail" class="col-sm-2 col-form-label">软件小哥 &amp; 朋友</label>
    <div class="col-sm-10">
      <div class="input-group input-group-sm">
        <input type="text" class="form-control" value="http://47.96.82.41:5188/svip/svip.json">
        <span class="input-group-text btn btn-primary" data-clipboard-action="copy">复制</span>
        <a class="btn btn-purple" href="javascript:;"
           data-name="软件小哥" data-status="0" data-speed="69" data-time="2026-12-03 04:30"></a>
      </div>
    </div>
  </div>
  <div class="py-2 row border-bottom">
    <label class="col-sm-2 col-form-label">失效源</label>
    <div class="col-sm-10"><div class="input-group input-group-sm">
      <input type="text" class="form-control" value="not-a-url">
      <a data-name="失效源" data-status="1" data-speed="9999" data-time="2026-12-03 04:30"></a>
    </div></div>
  </div>
</div>`;

test('parses juwanhezi rows and ignores invalid urls', () => {
  const rows = parseJuwanheziRows(sample);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    name: '软件小哥 & 朋友',
    url: 'http://47.96.82.41:5188/svip/svip.json',
    status: '0',
    speed: 69,
    time: '2026-12-03 04:30',
  });
});

test('returns an empty list for unrelated html', () => {
  assert.deepEqual(parseJuwanheziRows('<html><body>nothing</body></html>'), []);
});
