import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { test } from 'node:test';

const runFile = promisify(execFile);
const root = process.cwd();
const python = process.env.AKTOOLS_TEST_PYTHON ?? join(root, '.scratch', 'aktools-venv', 'bin', 'python');

let available = true;
try { await access(python); } catch { available = false; }

test('AKTools bootstrap adds a browser user agent to AKShare requests', { skip: !available }, async () => {
  const result = await runFile(python, ['-c', "from akshare.utils import http; defaults = http._apply_defaults({}); import requests; print(defaults['headers']['User-Agent']); print(defaults['proxies']); print(requests.Session().trust_env)"], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: join(root, 'scripts', 'aktools') },
  });
  assert.match(result.stdout, /Mozilla\/5\.0/);
  assert.match(result.stdout, /\{\}/);
  assert.match(result.stdout, /False/);
});

test('AKTools normalizes only confirmed zero-hit individual notices, preserving malformed data and HTTP failures', { skip: !available }, async () => {
  const result = await runFile(python, ['-B', '-c', `
import json
from unittest.mock import patch
from requests import Response
from aktools.core.fetch import _call_akshare, InterfaceError
from aktools.core.formats import to_records

def query(data, status=200):
    response = Response()
    response.status_code = status
    response._content = json.dumps({"data": data}).encode()
    with patch("akshare.utils.http.get", return_value=response) as get:
        try:
            frame = _call_akshare("stock_individual_notice_report", {"symbol": "002277"})
            return [to_records(frame), get.call_count]
        except InterfaceError as error:
            return error.status_code

empty = {"total_hits": 0, "list": []}
row = {"art_code": "AN123", "title": "公告", "notice_date": "2026-12-23",
       "codes": [{"stock_code": "002277", "short_name": "友阿股份", "ann_type": "A"}],
       "columns": [{"column_name": "其他"}]}
print(json.dumps([query(empty), query({"total_hits": 1, "list": [dict(row, codes=[])]}),
                  query(empty, 502), query(empty, 429), query({"total_hits": 0, "list": [row]}),
                  query({"total_hits": 1, "list": [row]})]))
`], { cwd: root, env: { ...process.env, PYTHONPATH: join(root, 'scripts', 'aktools') } });
  const [empty, broken, outage, limited, inconsistent, valid] = JSON.parse(result.stdout);
  assert.deepEqual(empty, [[], 1]);
  assert.equal(broken, 404);
  assert.equal(outage, 502);
  assert.equal(limited, 429);
  assert.equal(inconsistent, 404);
  assert.equal(valid[0][0].代码, '002277');
  assert.equal(valid[1], 2);
});
