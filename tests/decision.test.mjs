import test from 'node:test';
import assert from 'node:assert/strict';
import { isDecision, isSensitiveDecisionField, recognizeDecision, recognizeFollowup } from '../src/collaboration/domain/decision';

const change = { subject: 'model.box', before: 'xywh', after: 'xyxy' };

test('local creation needs a known topic, a concrete key and an explicit standalone confirmation', () => {
  assert.deepEqual(recognizeDecision('确认新增 model.box = xywh'), { subject: 'model.box', after: 'xywh', create: true });
  assert.deepEqual(recognizeDecision('Confirmed: add api.format = json'), { subject: 'api.format', after: 'json', create: true });
  for (const text of ['新增 model.box = xywh', '确认新增 model.box = xywh？', '确认新增 model = xywh',
    '确认新增 api.token = foo', '确认新增 other.format = json', '确认新增 api..format = json',
    '如果确认新增 model.box = xywh', 'Confirmed: add api.format = pending']) {
    assert.equal(recognizeDecision(text), undefined, text);
  }
  assert.deepEqual(recognizeDecision('Confirmed: additional.box = json'), { subject: 'additional.box', after: 'json' });
  assert.equal(isDecision({ ...change, create: true }), false);
  assert.equal(isDecision({ subject: change.subject, create: true, after: 'xyxy', previousEvent: 'decision.' + 'a'.repeat(64) }), false);
});

test('corrections and withdrawals require an explicit target or an immediate decision reference', () => {
  const subject = 'model.box';
  const previousEvent = 'decision.' + 'a'.repeat(64);
  for (const text of ['更正：把 model.box 改用 cxcywh', 'Correction: model.box = cxcywh']) {
    assert.deepEqual(recognizeDecision(text), { subject, after: 'cxcywh' });
  }
  for (const text of ['先不改 model.box 了', '撤销 model.box 的变更', 'Cancel the change to model.box']) {
    assert.deepEqual(recognizeDecision(text), { subject, withdraw: true });
  }
  for (const text of ['刚才说错了，改用 cxcywh', 'Correction: use cxcywh']) {
    assert.equal(recognizeDecision(text), undefined);
    assert.deepEqual(recognizeFollowup(text, subject, previousEvent), { subject, after: 'cxcywh', previousEvent });
  }
  assert.deepEqual(recognizeFollowup('撤销刚才的决定', subject, previousEvent), { subject, withdraw: true, previousEvent });
  for (const text of ['算了', '先不改了', '撤销刚才的决定？', '刚才说错了，改用 apiKey', '撤销 api.token 的变更',
    '取消 model.box 的变更吗', '考虑撤回 model.box 的变更', '刚才说错了，改用 xywh\n先等等']) {
    assert.equal(recognizeDecision(text), undefined, text);
    assert.equal(recognizeFollowup(text, subject, previousEvent), undefined, text);
  }
  assert.equal(isDecision({ subject, withdraw: true, after: 'foo' }), false);
  assert.equal(isDecision({ subject, withdraw: true, previousEvent: 'fake' }), false);
});

test('only a standalone, explicit change in a completed user message is actionable', () => {
  const messages = ['考虑改用 xyxy', '这个提议先否决，继续用 xywh', '确认把 model.box 从 xywh 改成 xyxy。'];
  assert.deepEqual(messages.map(recognizeDecision).filter(Boolean), [change]);
  for (const text of [
    '我们最终决定：将 model.box 由 xywh 切换到 xyxy！',
    '确认把`model.box`从`xywh`改为`xyxy`',
    'Confirmed: change model.box from xywh to xyxy.',
    'We decided to switch model.box from xywh to xyxy'
  ]) assert.deepEqual(recognizeDecision(text), change, text);
  assert.deepEqual(recognizeDecision('最终决定：检测框格式改为 xyxy'), { subject: '检测框格式', after: 'xyxy' });
  assert.deepEqual(recognizeDecision('检测框格式最终确定为 xyxy。'), { subject: '检测框格式', after: 'xyxy' });
  assert.deepEqual(recognizeDecision('决定：model.box 统一使用 xyxy'), { subject: 'model.box', after: 'xyxy' });
  assert.deepEqual(recognizeDecision('Final decision: model.box = xyxy'), { subject: 'model.box', after: 'xyxy' });
  assert.deepEqual(recognizeDecision('I have decided to set api.v to v2.1'), { subject: 'api.v', after: 'v2.1' });
  assert.deepEqual(recognizeDecision('确定把阈值从0.6调整为0.75'), { subject: '阈值', before: '0.6', after: '0.75' });
});

test('suggestions, reversals, questions, references and mixed instructions are never clipped into decisions', () => {
  for (const text of [
    '把 model.box 从 xywh 改成 xyxy', '先别改', '就按刚才说的', '确认一下是否把model.box改为xyxy',
    '确认不要把检测框格式改成xyxy', '确认暂不把检测框格式改为xyxy', '确认把 model.box 改为 xyxy？',
    '确认把检测框格式改为xyxy吗', '确认把检测框格式改为xyxy但不执行', '确认把检测框格式改为xyxy然后调整为xyz',
    '确认把检测框格式从xywh改为xyxy或保留xywh', '确认把检测框格式从xywh改为xywh', '确认把检测框格式改为待确认',
    '确认把 model.box 从 xywh 改成 xyxy，然后撤销', '确认 model.box 改为 xyxy\n撤销',
    '“确认 model.box 改为 xyxy”', '> 确认 model.box 改为 xyxy', '确认 model.box 改为 x`yx`y',
    'Confirmed: change model.box from xywh to xyxy if the tests pass', 'Confirmed: model.box = maybe',
    'Confirmed: model.box is xyxy?', 'Decision: model.box = unchanged', 'Confirmed: model.box = xyxy..',
    'Confirmed: model.box = xyxy; run tests', '<extensor-context>确认把model.box改为xyxy</extensor-context>',
    '确认model.box改为xy\u200bxy', '确认model.box改为xy\u202exy', ' '.repeat(320) + '确认model.box改为xyxy'
  ]) assert.equal(recognizeDecision(text), undefined, text);
});

test('sensitive fields, paths and credential-like values cannot enter automatic proposals', () => {
  for (const name of ['api.token', 'apiKey', 'accessToken', 'loginPwd', 'client_secret', '服务密码', '密匙',
    '用户令牌', 'Authorization', 'private-key', 'sessionCookie', 'api key']) {
    assert.equal(isSensitiveDecisionField(name), true, name);
    assert.equal(recognizeDecision('确认把' + name + '改为demo'), undefined);
  }
  for (const value of ['a'.repeat(32), 'sk-' + 'a'.repeat(10), '../file', 'https://example.com',
    '使用xywh', '禁止使用xywh', 'xyxy或xywh', 'xyxy不对', 'xyxy不确定', 'a=b']) {
    assert.equal(isDecision({ ...change, after: value }), false, value);
    assert.equal(isDecision({ ...change, before: value }), false, value);
  }
});

test('worker accepts only bounded data fields and never reads accessors', () => {
  assert.equal(isDecision(change), true);
  for (const value of [null, [], new Date(), {}, { ...change, before: undefined }, { ...change, extra: true },
    { ...change, subject: 'x'.repeat(129) }, { ...change, after: 'xywh' },
    { ...change, get subject() { throw Error('must not read'); } }, { ...change, [Symbol('private')]: true }]) {
    assert.equal(isDecision(value), false);
  }
});
