import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parallelBrowser } from '../../../e2e/parallel-browser.mjs';
import { publicPush } from './public-push-fixture.mjs';
import path from 'node:path';

/**
 * T5 / AT7-07 (unit level): the real React cards, at both widths, show what the server judged: the two sides of the result,
 * the exact public target on the confirmation, and for a refusal the reason and the way out without any approval button.
 */
const pluginDir = path.resolve(import.meta.dirname, '..');
async function open(t, p) {
  const rpc = async (method, input) => {
    if (method === 'workflow.status') return { ...(await p.f.engine.list()), error: null, devices: 0 };
    if (method === 'workflow.push-prepare') return p.f.engine.prepareManagedPush(input.id);
    if (method === 'workflow.push-execute') return p.f.engine.executeManagedPush(input.id, input.requestId, input.approved);
    if (method === 'workflow.push-recheck') return p.f.engine.recheckManagedPush(input.id, input.requestId);
    throw new Error('unexpected ' + method);
  };
  const browser = await parallelBrowser(pluginDir, rpc);
  t.after(() => browser.close());
  return browser;
}
const text = page => page.evaluate(() => document.body.innerText);

test('AT7-07 the result card, the confirmation and a refusal are shown at both widths from the server record', { timeout: 180000 }, async t => {
  const p = await publicPush(t);
  const browser = await open(t, p);
  const done = await p.complete();
  const view = await p.view();
  const agent = p.parent.plan.id;
  for (const width of [390, 1280]) {
    const page = await browser.page(agent, width);
    await page.getByTestId('parallel-result').waitFor();
    const shown = await text(page);
    const r = view.outcome.result;
    for (const want of [`개발 쪽 최종 커밋 ${r.commit}`, `개발 쪽 결과물 위치 ${r.worktree}`, `공개 쪽 후보 커밋 ${r.public.commit}`, `공개 기준 커밋 ${r.public.publicBase}`, `공개 쪽 원격 ${r.public.remote}/${r.public.branch}`, `공개 쪽 저장소 ${r.public.repository}`,
      `개발 쪽 검사 ${r.checks[0].id} · ${r.checks[0].command} · 종료 ${r.checks[0].exitCode} · 통과`, `공개 쪽 검사 ${r.public.checks[0].id} · ${r.public.checks[0].command} · 종료 ${r.public.checks[0].exitCode} · 통과`, '완료: 필수 검사를 모두 통과했습니다.'])
      assert.ok(shown.includes(want), `${width}px: the result card lacks "${want}"`);
    // The same screen offers the confirmation (a refusal notice is not there).
    await page.getByRole('button', { name: '푸시 대상 확인', exact: true }).waitFor();
    assert.equal(await page.getByTestId(`push-block-${p.parent.id}`).count(), 0);
    await page.close();
  }
  // Confirming through the screen's own RPC shows the exact target: repository, remote and the pinned address, branch, full sha, both bases.
  const page = await browser.page(agent, 390);
  await page.getByRole('button', { name: '푸시 대상 확인', exact: true }).click();
  await page.getByRole('button', { name: '이 대상으로 푸시 승인·실행', exact: true }).waitFor();
  const prepared = (await p.live()).managedPush.targets[0];
  await page.close();
  for (const width of [390, 1280]) {
    const wide = await browser.page(agent, width);
    await wide.getByRole('button', { name: '이 대상으로 푸시 승인·실행', exact: true }).waitFor();
    const shown = await text(wide);
    for (const want of [`저장소: ${prepared.repository}`, `원격: ${prepared.remote} · ${prepared.remoteUrl}`, `브랜치: ${prepared.branch}`, `공개 커밋: ${prepared.commit}`,
      `대응 개발 커밋: ${prepared.publicIntegration.developmentCommit}`, `공개 기준 커밋: ${prepared.publicIntegration.publicBase}`, '공개 대상 푸시 뒤 개발 worktree는 보존됩니다', '종료 코드·로그는 계획 담당이 보고한 값입니다'])
      assert.ok(shown.includes(want), `${width}px: the confirmation lacks "${want}"`);
    await wide.close();
  }
  assert.ok(done.commit);

  // A refusal: the HEJO #110 shape (another repository as a plain target).
  const q = await publicPush(t);
  const browserQ = await open(t, q);
  const dev = q.mergeAll(), pub = await q.candidate();
  await q.complete({ developmentCommit: dev, commit: pub, target: { repository: q.publicRepository, remote: 'public', branch: 'main', commit: pub } });
  const block = (await q.view()).parallel.execution.pushBlock;
  for (const width of [390, 1280]) {
    const screen = await browserQ.page(q.parent.plan.id, width);
    await screen.getByTestId(`push-block-${q.parent.id}`).waitFor();
    const shown = await text(screen);
    assert.ok(shown.includes(`사유: ${block.reason}`), `${width}px: the reason is not shown`);
    assert.ok(shown.includes(`해결 방법: ${block.fix}`), `${width}px: the way out is not shown`);
    assert.ok(shown.includes('publicIntegration'), `${width}px: the HEJO #110 way out is missing`);
    assert.equal(await screen.getByRole('button', { name: '푸시 대상 확인', exact: true }).count(), 0, `${width}px: an approval button is shown`);
    assert.equal(await screen.getByRole('button', { name: '이 대상으로 푸시 승인·실행', exact: true }).count(), 0);
    await screen.close();
  }
});
