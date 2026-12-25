'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const host = require('../lib/host');
const { WORK, tmpHome, dirs, trust, fakeExec, hostDeps } = require('./helpers');

function setup(t, config = { accounts: [WORK] }) {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work', 'code/webapp*', 'code/toolbox*', 'client/portal*', 'side/library*', 'flat*', 'plain']);
  return { home, h: host.context(hostDeps(home, { exec: fakeExec({ home }).exec, config })) };
}

test('a project name: a checkout below the projects root, or one folder further down', (t) => {
  const { home, h } = setup(t);
  assert.strictEqual(host.resolveProject(h, 'webapp'), path.join(home, 'code/webapp'));
  assert.strictEqual(host.resolveProject(h, 'code/webapp'), path.join(home, 'code/webapp'));
  assert.strictEqual(host.resolveProject(h, 'flat'), path.join(home, 'flat'));
  assert.throws(() => host.resolveProject(h, 'plain'), (e) => e.code === 'not-found', 'a folder that is not a checkout');
  assert.throws(() => host.resolveProject(h, 'nothing-here'), (e) => e.code === 'not-found' && /"projectsRoot"/.test(e.message));
  for (const bad of ['/abs', '~/x', './x', 'a/../b', '']) assert.throws(() => host.resolveProject(h, bad), (e) => e.code === 'usage', bad);
});

test('projectsRoot moves where names are looked up', (t) => {
  const { home, h } = setup(t, { projectsRoot: '~/code' });
  assert.strictEqual(host.resolveProject(h, 'webapp'), path.join(home, 'code/webapp'));
  assert.throws(() => host.resolveProject(h, 'library'), (e) => e.code === 'not-found');
});

test('a name found in two folders is refused with both', (t) => {
  const { home, h } = setup(t);
  dirs(home, ['side/webapp*']);
  assert.throws(() => host.resolveProject(h, 'webapp'), (e) => e.code === 'ambiguous' && e.message.includes(path.join(home, 'code/webapp')) && e.message.includes(path.join(home, 'side/webapp')));
});

test('paths: absolute, ~ and relative to the caller', (t) => {
  const { home, h } = setup(t);
  assert.strictEqual(host.resolvePath(h, '~/code/webapp'), path.join(home, 'code/webapp'));
  assert.strictEqual(host.resolvePath(h, path.join(home, 'side/library')), path.join(home, 'side/library'));
  assert.strictEqual(host.resolvePath(h, '../webapp', path.join(home, 'code/toolbox')), path.join(home, 'code/webapp'));
  assert.throws(() => host.resolvePath(h, '/no/such/folder'), (e) => e.code === 'not-found');
});

test('an account\'s folders run on it, the deepest rule wins, and the rest run on the default account', (t) => {
  const { home, h } = setup(t, { accounts: [WORK, { name: 'second', configDir: '~/.claude-second', folders: ['~/client/portal'] }] });
  assert.strictEqual(host.rootFor(h, path.join(home, 'client')).account, 'work');
  assert.strictEqual(host.rootFor(h, path.join(home, 'client/other/deep')).account, 'work');
  assert.strictEqual(host.rootFor(h, path.join(home, 'client-two')).account, 'default');
  assert.strictEqual(host.rootFor(h, path.join(home, 'code/webapp')).account, 'default');
  assert.strictEqual(host.rootFor(h, path.join(home, 'client'), 'default').account, 'default');
  // work that belongs to an account never lands on another one because its folder is missing
  dirs(home, ['client/portal']);
  assert.throws(() => host.rootFor(h, path.join(home, 'client/portal')), (e) => e.code === 'claude-login' && /second account has no config folder yet/.test(e.message));
  assert.throws(() => host.rootFor(h, home, 'nope'), (e) => e.code === 'refused' && /accounts: default, work/.test(e.message));
});

test('the default account: ~/.claude, or the CLAUDE_CONFIG_DIR of a caller who moved it', (t) => {
  const { home } = setup(t);
  dirs(home, ['elsewhere']);
  const roots = (env, config = { accounts: [WORK] }) => host.roots(host.context(hostDeps(home, { env, config }))).map((r) => [r.account, r.dir, r.configFile, r.plain]);
  const usual = ['default', path.join(home, '.claude'), path.join(home, '.claude.json'), true];
  const work = ['work', path.join(home, '.claude-work'), path.join(home, '.claude-work/.claude.json'), false];
  assert.deepStrictEqual(roots({}), [usual, work]);
  assert.deepStrictEqual(roots({ CLAUDE_CONFIG_DIR: path.join(home, 'elsewhere') }), [['default', path.join(home, 'elsewhere'), path.join(home, 'elsewhere/.claude.json'), false], work]);
  // inside a session of a configured account the default one is still the usual folder
  assert.deepStrictEqual(roots({ CLAUDE_CONFIG_DIR: path.join(home, '.claude-work') }), [usual, work]);
  assert.deepStrictEqual(roots({ CLAUDE_CONFIG_DIR: path.join(home, '.claude') }), [usual, work]);
});

test('trust is read per account and covers the folders below a trusted one', (t) => {
  const { home, h } = setup(t);
  trust(path.join(home, '.claude.json'), [path.join(home, 'code')]);
  const [usual, work] = host.roots(h);
  assert.strictEqual(host.trusted(usual, path.join(home, 'code/webapp')), true);
  assert.strictEqual(host.trusted(usual, path.join(home, 'side/library')), false);
  assert.strictEqual(host.trusted(work, path.join(home, 'code/webapp')), null);
});

test('trust of a linked folder is found under its real path', (t) => {
  const { home, h } = setup(t);
  require('node:fs').symlinkSync(path.join(home, 'code/webapp'), path.join(home, 'link'));
  trust(path.join(home, '.claude.json'), [path.join(home, 'code/webapp')]);
  assert.strictEqual(host.trusted(host.roots(h)[0], path.join(home, 'link')), true);
});
