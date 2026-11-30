import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const doc = readFileSync(
  new URL('../../docs/BANGUMI_TOOL_ACCEPTANCE_TASKS.md', import.meta.url),
  'utf8',
);
const heading = '## 历史版本的真实 QQ/TIM 逐工具证据';
const start = doc.indexOf(heading);
const end = doc.indexOf('\n## ', start + heading.length);
const history = doc.slice(start, end);
const rows = Array.from(
  history.matchAll(
    /^\| ([^|]+) \| `(bangumi\.\w+)` \| ([^|]+) \| `(docs\/live-probes\/[\w-]+\.json)` \|$/gmu,
  ),
  ([, profile, tool, output, path]) => ({ profile, tool, output, path }),
);

const imageOutputs = new Map([
  ['astrbot_presentation', '文字及 AstrBot 生成的图片'],
  ['bangumi_artifact', '文字及 Bangumi 渲染图片'],
]);

test('historical QQ/TIM appendix attributes each row to the matching tool and output receipt', () => {
  assert.ok(start >= 0 && end > start);
  const uniqueTools = new Set(rows.map(({ tool }) => tool));
  const uniqueReceipts = new Set(rows.map(({ path }) => path));
  assert.equal(rows.length, 36);
  assert.equal(uniqueTools.size, 35);
  assert.equal(uniqueReceipts.size, rows.length);
  assert.ok(
    history.includes(`已核验 ${uniqueTools.size} 个不同工具、${uniqueReceipts.size} 份回执。`),
  );

  for (const { profile, tool, output, path } of rows) {
    const receipt = JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'));
    assert.equal(receipt.tool, tool, path);
    if (profile === 'public-render/m1') {
      assert.equal(receipt.profile, 'public-render');
      const image = receipt.timClient.displayedImage;
      const origin = receipt.timClient.imageOrigin;
      assert.equal(output, image ? imageOutputs.get(origin) : '文字', path);
    } else {
      assert.equal(profile, 'native TIM 2026-11-05');
      assert.equal(receipt.schemaVersion, 2);
      assert.equal(output, '文字及打开的 Bangumi 渲染图片');
    }
  }
});

test('the two observed calendar replies are historical while current client status remains distinct', () => {
  const calendar = rows.filter(({ tool }) => tool === 'bangumi.render_calendar');
  assert.deepEqual(calendar.map(({ profile }) => profile).sort(), [
    'native TIM 2026-11-05',
    'public-render/m1',
  ]);
  const currentCalendar = doc
    .slice(0, start)
    .split('\n')
    .find((line) => line.startsWith('| `bangumi.render_calendar` |'));
  assert.ok(currentCalendar);
  for (const { path } of calendar) {
    assert.ok(!currentCalendar.includes(path), path);
  }
  assert.match(history, /当前紧凑版日历的客户端验收仍待完成/u);
});

test('current matrix and reference checker require reviewed client receipt provenance', () => {
  const cwd = new URL('../../', import.meta.url);
  execFileSync(
    'python3',
    [
      'scripts/test_acceptance_evidence.py',
      'PerToolClientEvidenceTests.test_current_gates_require_registered_receipt_provenance',
      'AcceptanceTableSourceReferenceTests.test_current_reference_gate_requires_registered_receipt_provenance',
    ],
    { cwd, stdio: 'pipe', timeout: 20_000 },
  );
  execFileSync(
    'python3',
    [
      'scripts/test_native_tim_calendar_evidence.py',
      'NativeTimCalendarEvidenceTests.test_current_reference_checker_accepts_only_the_sealed_tool_and_path',
    ],
    { cwd, stdio: 'pipe', timeout: 20_000 },
  );
});
