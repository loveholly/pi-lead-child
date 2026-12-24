// Real Pi CLI and write tool, isolated home, local streaming model fixture.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';

const base = mkdtempSync(join(tmpdir(), 'plc-pi-'));
const agent = join(base, 'agent'), cwd = join(base, 'repo');
const ticket = join(base, 'ticket.json'), checkpoint = join(base, 'checkpoint.txt');
const calls = [];
let sequence;
const server = createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions' || calls.length >= (sequence?.length ?? 2)) return res.writeHead(400).end();
  let raw = '';
  for await (const chunk of req) raw += chunk;
  calls.push(JSON.parse(raw));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
    id: 'chatcmpl-' + calls.length, object: 'chat.completion.chunk', created: 1, model: 'test',
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n');
  send({ role: 'assistant' });
  if (sequence) {
    const turn = sequence[calls.length - 1];
    if (turn.name) {
      send({ tool_calls: [{ index: 0, type: 'function', id: 'step_' + calls.length, function: {
        name: turn.name, arguments: JSON.stringify(turn.args),
      } }] });
      send({}, 'tool_calls');
    } else {
      send({ content: JSON.stringify(turn) });
      send({}, 'stop');
    }
  } else if (calls.length === 1) {
    send({ tool_calls: [{ index: 0, type: 'function', id: 'call_1', function: {
      name: 'write', arguments: JSON.stringify({ path: 'example.txt', content: 'new work' }),
    } }] });
    send({}, 'tool_calls');
  } else {
    send({ content: 'Review example.txt' });
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});
try {
  mkdirSync(agent);
  mkdirSync(cwd);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', api: 'openai-completions',
    apiKey: 'test-only', models: [{ id: 'test', name: 'Test' }],
  } } }));
  writeFileSync(ticket, JSON.stringify({ title: 'Example', brief: 'Write the file' }));
  writeFileSync(checkpoint, 'already done: preparation');
  const run = (...args) => promisify(execFile)(process.execPath, args, {
    cwd, env: { HOME: base, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PLC_CHECKPOINT: checkpoint,
      PLC_TICKET_FILE: ticket, PI_SKIP_VERSION_CHECK: '1', PI_OFFLINE: '1' }, timeout: 35000,
  });
  await run(resolve('deploy/linux/pi-segment.mjs'), 'fixture/test');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].messages.filter(m => m.role === 'user').length, 1);
  assert.match(JSON.stringify(calls[0].messages), /already done: preparation/);
  assert.ok(!calls[0].tools.some(tool => tool.function.name === 'bash'));
  assert.equal(readFileSync(join(cwd, 'example.txt'), 'utf8'), 'new work');
  assert.match(readFileSync(join(base, 'checkpoint.next.txt'), 'utf8'), /Review example.txt/);
  assert.equal(readFileSync(checkpoint, 'utf8'), 'already done: preparation');
  console.log('Pi CLI, isolated checkpoint and write tool passed');
  calls.length = 0;
  const config = join(base, 'worker.json');
  const pi = { model: 'fixture/test', files: ['example.txt'], verify: [process.execPath, '-e',
    "if(require('node:fs').readFileSync('example.txt','utf8')!=='next work')process.exit(1)"] };
  writeFileSync(config, JSON.stringify({ pi }));
  writeFileSync(ticket, JSON.stringify({ id: 5, title: 'Example', brief: 'Continue' }));
  writeFileSync(checkpoint, JSON.stringify({ item: 5, run: 7, previousSummary: 'Preserve work' }));
  const path = 'example.txt';
  sequence = [
    { name: 'read_file', args: { path: '../ticket.json' } },
    { name: 'read_file', args: { path } },
    { name: 'replace_text', args: { path, before: 'new', after: 'next' } },
    { status: 'done', summary: 'Updated the verb' },
  ];
  const worker = resolve('deploy/linux/pi-agent.mjs');
  await run(worker, config);
  assert.equal(calls.length, 4);
  assert.match(JSON.stringify(calls[1].messages.at(-1)), /outside configured scope/);
  assert.match(JSON.stringify(calls[0].messages), /Preserve work/);
  assert.deepEqual(calls[0].tools.map(t => t.function.name).sort(), ['read_file', 'replace_text']);
  const report = () => JSON.parse(readFileSync(join(base, 'checkpoint.next.txt'), 'utf8'));
  assert.equal(report().verification, 'passed');
  assert.equal(report().turns, 4);
  assert.deepEqual(report().files, [path]);
  calls.length = 0;
  sequence = [sequence[1], sequence[3]];
  pi.verify = [process.execPath, '-e', 'process.exit(1)'];
  writeFileSync(config, JSON.stringify({ pi }));
  await assert.rejects(run(worker, config));
  assert.equal(report().verification, 'failed');
  calls.length = 0;
  pi.maxTurns = 1;
  writeFileSync(config, JSON.stringify({ pi }));
  await assert.rejects(run(worker, config));
  assert.equal(calls.length, 1);
  console.log('Pi Agent, scope, checkpoint, verification and failure handling passed');
} finally {
  server.close();
  rmSync(base, { recursive: true, force: true });
}
