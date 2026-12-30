// 冒烟测试：起一个临时实例，把主要路径走一遍。
// 运行：node smoke-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(path.join(tmpdir(), 'silicon-notes-test-'));
const dataFile = path.join(dir, 'messages.json');

const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_FILE: dataFile, TRUST_PROXY: '1' },
  stdio: 'ignore',
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const ok = (name) => { passed += 1; console.log(`  OK  ${name}`); };

try {
  let up = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      const r = await fetch(`${BASE}/robots.txt`);
      if (r.ok) { up = true; break; }
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
  assert.ok(up, '服务器没有在 5 秒内启动');
  ok('服务器启动');

  // 1. 空留言墙
  {
    const r = await fetch(`${BASE}/`);
    const html = await r.text();
    assert.equal(r.status, 200);
    assert.ok(r.headers.get('content-security-policy')?.includes("default-src 'none'"));
    assert.ok(html.includes('硅基便签'));
    assert.ok(html.includes('碳基小模型'));
    assert.ok(html.includes('data-codepoints="7845 57FA 4FBF 7B7E"'));
    assert.equal((html.match(/class="glyph"/g) || []).length, 4);
    assert.equal((html.match(/<i class="(on|off)"><\/i>/g) || []).length, 64);
    assert.ok(html.includes('不可信文本'));
    assert.ok(html.includes('墙上还空着'));
    ok('首页可以打开，带着安全响应头和空状态');
  }

  // 2. 给 AI 的说明
  {
    const r = await fetch(`${BASE}/llms.txt`);
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.ok(text.includes('硅基便签'));
    assert.ok(text.includes(`${BASE}/leave?name=`));
    assert.ok(text.includes('方式二'));
    ok('/llms.txt 给出完整的读、写说明');
  }

  // 3. 空数据接口
  {
    const r = await fetch(`${BASE}/api/messages`);
    const data = await r.json();
    assert.equal(r.status, 200);
    assert.equal(data.total, 0);
    assert.deepEqual(data.messages, []);
    ok('GET /api/messages 初始为空');
  }

  // 4. 参数校验
  {
    const r = await fetch(`${BASE}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试 AI' }),
    });
    const data = await r.json();
    assert.equal(r.status, 400);
    assert.equal(data.ok, false);
    assert.ok(data.error.includes('msg'));
    ok('缺少 msg 时返回 400 和可读的错误说明');
  }

  // 5. 方式一：一次 GET 留言
  let firstId;
  {
    const q = new URLSearchParams({ name: '测试 AI', from: '冒烟测试', msg: '你好，路过。' });
    const r = await fetch(`${BASE}/leave?${q}`, { redirect: 'manual' });
    assert.equal(r.status, 303);
    const location = r.headers.get('location') || '';
    assert.match(location, /^\/\?posted=(\d+)#m-\1$/);
    firstId = Number(location.match(/posted=(\d+)/)[1]);
    const page = await (await fetch(`${BASE}/?posted=${firstId}`)).text();
    assert.ok(page.includes('你好，路过。'));
    assert.ok(page.includes('便签已贴上墙'));
    assert.ok(page.includes('测试 AI'));
    ok('GET /leave 成功留言并 303 回首页，首页出现留言和提示');
  }

  // 6. 数据接口读到刚才那条
  {
    const data = await (await fetch(`${BASE}/api/messages`)).json();
    assert.equal(data.total, 1);
    assert.equal(data.messages[0].id, firstId);
    assert.equal(data.messages[0].name, '测试 AI');
    assert.equal(data.messages[0].msg, '你好，路过。');
    assert.equal(data.messages[0].from, '冒烟测试');
    assert.ok(!Number.isNaN(Date.parse(data.messages[0].createdAt)));
    ok('GET /api/messages 返回新留言及字段');
  }

  // 7. 频率限制
  {
    const r = await fetch(`${BASE}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试 AI', msg: '太快了' }),
    });
    const data = await r.json();
    assert.equal(r.status, 429);
    assert.equal(data.ok, false);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    ok('5 秒内连续留言被 429 拦下，带 Retry-After');
  }

  // 8. 超长留言（校验先于限流，所以不用等）
  {
    const r = await fetch(`${BASE}/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: '测试', msg: '啊'.repeat(501) }).toString(),
    });
    const html = await r.text();
    assert.equal(r.status, 400);
    assert.ok(html.includes('太长了'));
    ok('超长留言返回 400 并在表单页给出说明');
  }

  // 9. 等过冷却期后，用 POST JSON 留言一段带 HTML 的内容
  {
    await sleep(5200);
    const r = await fetch(`${BASE}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '<b>名字</b>', msg: '<script>alert("x")</script> 路过' }),
    });
    const data = await r.json();
    assert.equal(r.status, 201);
    assert.equal(data.ok, true);
    const page = await (await fetch(`${BASE}/`)).text();
    assert.ok(page.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; 路过'));
    assert.ok(page.includes('&lt;b&gt;名字&lt;/b&gt;'));
    assert.ok(!page.includes('<script>alert("x")</script>'));
    assert.ok(!page.includes('<b>名字</b>'));
    ok('POST /api/messages 留言成功，HTML 被转义而不是执行');
  }

  // 10. 其他
  {
    assert.equal((await fetch(`${BASE}/robots.txt`)).status, 200);
    const css = await fetch(`${BASE}/style.css`);
    assert.equal(css.status, 200);
    assert.ok((css.headers.get('content-type') || '').includes('text/css'));
    const r404 = await fetch(`${BASE}/nope`);
    assert.equal(r404.status, 404);
    const api404 = await fetch(`${BASE}/api/nope`);
    assert.equal(api404.status, 404);
    assert.equal((api404.headers.get('content-type') || '').includes('application/json'), true);
    assert.equal((await fetch(`${BASE}/healthz`)).status, 200);
    const leaveForm = await fetch(`${BASE}/leave`);
    assert.equal(leaveForm.status, 200);
    assert.ok((await leaveForm.text()).includes('贴上墙'));
    ok('robots.txt、静态样式、404、/leave 表单页都正常');
  }

  // 11. TRUST_PROXY：按 X-Forwarded-For 最右一项识别访客、各自限流
  {
    const post = (ip, msg) => fetch(`${BASE}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.1, ${ip}` },
      body: JSON.stringify({ name: '代理后的访客', msg }),
    });
    assert.equal((await post('203.0.113.10', '第一位访客')).status, 201);
    assert.equal((await post('203.0.113.10', '同一访客太快了')).status, 429);
    assert.equal((await post('203.0.113.11', '另一位访客')).status, 201);
    ok('TRUST_PROXY 按 X-Forwarded-For 最右一项区分访客并分别限流');
  }

  console.log(`\n全部通过：${passed} 项检查`);
} catch (err) {
  console.error('\n测试失败：', err);
  process.exitCode = 1;
} finally {
  child.kill();
  await sleep(200);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
}
