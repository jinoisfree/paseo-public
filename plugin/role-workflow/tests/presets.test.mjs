import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { settingsSchema } from '../shared/contracts.ts';
import { recommendedSchema, recommendedSettings } from '../shared/recommended.ts';
import { executorDefaults } from '../shared/assignment.ts';

const json = async name => JSON.parse(await readFile(new URL(`../shared/presets/${name}`, import.meta.url), 'utf8'));

test('AT-RG-06: the airport assigns the run guard to generated facilities', async () => {
  const ownership = await json('ownership.json');
  assert.equal(ownership.locations['$PASEO_HOME/role-workflow/run-guard/'], 'facility-generated');
  const architecture = await readFile(new URL('../../../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
  assert.match(architecture, /^7\..*에이전트 셸의 운영 사본 로컬 ref 변경 거부/m);
  assert.match(architecture, /^11\..*공식 자동 업데이트와 사장만.*개발 원본.*푸시.*공식 자동 업데이트.*대시보드에 경고/m);
});

test('U2 public recommendations supply missing settings and null assignment from one validated source', () => {
  const settings = settingsSchema.parse({});
  assert.equal(settings.archiveAfterDays, 2);
  assert.equal(settings.threshold, 0.7);
  assert.deepEqual(settings.claudeCompression, { threshold: 0.55, oneMillionTokenLimit: 500000 });
  assert.equal(settings.codexCompression, 'native');
  assert.equal(settings.maxCycles, 20);
  assert.equal(settings.maxTurns, 50);
  assert.equal(settings.executorMode, 'full-access');
  assert.equal(settings.claudeExecutorMode, 'bypassPermissions');
  assert.deepEqual(settings, recommendedSettings);
  for (const provider of ['claude', 'codex']) {
    assert.deepEqual(executorDefaults(null, provider), executorDefaults(settings, provider));
  }
  assert.deepEqual(executorDefaults(null, 'claude'), {model:'claude', thinking:'medium', mode:'bypassPermissions'});
  assert.deepEqual(executorDefaults(null, 'codex'), {model:'codex', thinking:'medium', mode:'full-access'});
});

test('explicit saved settings survive the recommendation change', () => {
  const settings = settingsSchema.parse({archiveAfterDays:3, threshold:0.8, claudeCompression:null,
    codexCompression:'threshold', maxCycles:5, maxTurns:30, executorMode:'auto', claudeExecutorMode:'acceptEdits'});
  assert.equal(settings.archiveAfterDays,3);assert.equal(settings.threshold,0.8);
  assert.equal(settings.claudeCompression,null);assert.equal(settings.codexCompression,'threshold');
  assert.equal(settings.maxCycles,5);assert.equal(settings.maxTurns,30);
  assert.equal(settings.executorMode,'auto');assert.equal(settings.claudeExecutorMode,'acceptEdits');
  // A saved empty thinking keeps meaning 'model default' after the medium recommendation.
  const kept = settingsSchema.parse({executorThinking:'', claudeExecutorThinking:''});
  assert.equal(kept.executorThinking,'');assert.equal(kept.claudeExecutorThinking,'');
});

test('invalid recommended JSON fails schema validation and operating profiles preserve owner choices', async () => {
  const raw = await json('recommended.json');
  assert.equal(recommendedSchema.safeParse(raw).success,true);
  const missingRoots=structuredClone(raw);delete missingRoots.roleWorkflow.folderRoots;
  assert.equal(recommendedSchema.safeParse(missingRoots).success,false);
  for(const key of ['archiveAfterDays','threshold','maxCycles','executorMode']) {
    const bad=structuredClone(raw);bad.roleWorkflow[key]=null;
    assert.equal(recommendedSchema.safeParse(bad).success,false);
  }
  assert.equal(raw.profiles.server.desktopSettings.daemon.manageBuiltInDaemon,false);
  assert.equal(raw.profiles.desktop.desktopSettings.daemon.manageBuiltInDaemon,true);
  assert.equal('keepRunningAfterQuit' in raw.profiles.desktop.desktopSettings.daemon,false);
  assert.equal('listen' in (raw.core.daemon ?? {}),false);
  assert.equal(raw.core.daemon.browserTools.enabled,true);
  assert.deepEqual(raw.core.agents.skills.selection,{mode:'all'});
  assert.equal(raw.core.features.webUi.enabled,false);
  assert.deepEqual(raw.core.log.file.rotate,{maxSize:'10m',maxFiles:3});
});

test('U10 one shared recommended profile list keeps both products and explicit model selection', async () => {
  const template=await json('profiles.json');
  assert.equal(template.version,1);assert.equal(template.autoSelect,false);
  assert.equal('role' in template,false);
  assert.deepEqual(template.profiles.map(p=>p.provider),['claude','codex']);
  assert.equal(template.profiles.find(p=>p.provider==='codex').model,'gpt-6.2-sol');
});

test('T06-1 the follow-up scope auto-approval is recommended off and a missing key reads as off', async () => {
  const raw = await json('recommended.json');
  assert.equal(raw.roleWorkflow.autoApproveFollowUpScope, false);
  assert.equal(recommendedSettings.autoApproveFollowUpScope, false);
  assert.equal(settingsSchema.parse({}).autoApproveFollowUpScope, false);
  assert.equal(settingsSchema.parse({ autoApproveFollowUpScope: true }).autoApproveFollowUpScope, true);
  assert.equal(settingsSchema.safeParse({ autoApproveFollowUpScope: 'yes' }).success, false);
});
