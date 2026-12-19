const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Only the DOM operations used by destination cards; Chrome storage stays in memory.
class Element {
  constructor() {
    this.children = [];
    this.value = '';
    this.events = {};
    this.classes = new Set();
    this.classList = {
      toggle: (name, hidden) => hidden ? this.classes.add(name) : this.classes.delete(name),
      add: name => this.classes.add(name),
      remove: name => this.classes.delete(name)
    };
  }
  appendChild(child) { this.children.push(child); }
  set innerHTML(value) { this.children = []; }
  addEventListener(name, callback) { this.events[name] = callback; }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(selector === `#${child.id}` || (
        selector.startsWith('.') && String(child.className || '').split(/\s+/).includes(selector.slice(1))
      ) ? [child] : []),
      ...child.querySelectorAll(selector)
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function optionsPage(initial) {
  const stored = structuredClone(initial);
  const elements = new Map();
  const context = vm.createContext({
    console: { log() {}, error() {} }, setTimeout() {}, confirm: () => true,
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
      createElement: () => new Element(), addEventListener() {}
    },
    chrome: { storage: {
      sync: {
        get: async defaults => defaults === null ? structuredClone(stored)
          : Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, stored[key] ?? value])),
        set: async value => Object.assign(stored, JSON.parse(JSON.stringify(value))),
        remove: async keys => keys.forEach(key => delete stored[key])
      },
      onChanged: { addListener() {} }
    } }
  });
  for (const file of ['../utils/cronSchedule.js', '../utils/configGenerator.js', '../utils/settingsValidation.js', 'options.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), context);
  }
  return { context, elements, stored };
}

test('legacy S3 is displayed without rewriting saved destinations and must be explicitly converted', async () => {
  const initial = { storageBackend: 's3', s3SecretAccessKey: 'old-secret', server: { port: '9000' } };
  const page = optionsPage(initial);
  await page.context.loadSettings();
  assert.deepEqual(page.stored, initial, 'opening options must not migrate or delete saved data');
  const container = page.elements.get('storage-destinations');
  const type = container.querySelector('#dest-type-0');
  assert.equal(type.value, 's3');
  assert(type.children.find(option => option.value === 's3').disabled);
  assert.equal(page.elements.get('server-dbpath').value, '/app/data/gitrieve.db');
  await page.context.saveSettings();
  assert.deepEqual(page.stored, initial, 'saving unsupported storage must be blocked');

  type.value = 'file';
  type.events.change();
  const pathInput = container.querySelector('#dest-path-0');
  assert.equal(pathInput.value, '', 'conversion requires the user to supply a destination path');
  await page.context.saveSettings();
  assert.deepEqual(page.stored, initial, 'empty converted path must be blocked');
  pathInput.value = '/converted';
  await page.context.saveSettings();
  assert.deepEqual(page.stored.storageDestinations, [{ name: 's3', type: 'file', path: '/converted' }]);
  assert.equal(page.stored.storageBackend, undefined);
  assert.equal(page.stored.s3SecretAccessKey, undefined);
});

test('mixed old destinations remain visible and local paths survive loading and conversion', async () => {
  const page = optionsPage({ storageDestinations: [
    { name: 'local', type: 'file', path: '/original' },
    { name: 'remote', type: 's3', bucket: 'old' }
  ] });
  await page.context.loadSettings();
  const container = page.elements.get('storage-destinations');
  assert.equal(container.querySelectorAll('.dest-card').length, 2);
  assert.equal(container.querySelector('#dest-path-0').value, '/original');
  const type = container.querySelector('#dest-type-1');
  type.value = 'file';
  type.events.change();
  assert.equal(container.querySelector('#dest-path-0').value, '/original');
  container.querySelector('#dest-path-1').value = '/second';
  await page.context.saveSettings();
  assert.deepEqual(page.stored.storageDestinations, [
    { name: 'local', type: 'file', path: '/original' },
    { name: 'remote', type: 'file', path: '/second' }
  ]);
});

test('server log retention defaults old settings, saves valid values and blocks invalid values', async () => {
  const page = optionsPage({ server: { port: '9001' } });
  await page.context.loadSettings();

  const retention = page.elements.get('server-log-retention-months');
  assert.equal(retention.value, 2, 'old partial server settings receive the upstream default');

  retention.value = '6';
  await page.context.saveSettings();
  assert.equal(page.stored.server.logRetentionMonths, 6);

  retention.value = '0';
  await page.context.saveSettings();
  assert.equal(page.stored.server.logRetentionMonths, 6, 'invalid values must not reach storage');

  page.context.resetSettings();
  assert.equal(retention.value, 2, 'reset restores the upstream default');
});

test('initial clone batch size defaults to off, persists valid integers, and can be reset', async () => {
  const initial = { downloadWiki: false };
  const page = optionsPage(initial);
  await page.context.loadSettings();
  const input = page.elements.get('clone-batch-size');
  assert.equal(input?.value, 0);
  assert.deepEqual(page.stored, initial, 'loading old settings must not rewrite them');

  input.value = '50';
  await page.context.saveSettings();
  assert.equal(page.stored.cloneBatchSize, 50);
  await page.context.loadSettings();
  assert.equal(input.value, 50);

  for (const invalid of ['', '-1', '1.5', '9007199254740992']) {
    input.value = invalid;
    await page.context.saveSettings();
    assert.equal(page.stored.cloneBatchSize, 50, `must not save ${JSON.stringify(invalid)}`);
    assert.match(page.elements.get('status-message').textContent, /cloneBatchSize/);
  }

  page.context.resetSettings();
  assert.equal(input.value, 0);
  await page.context.saveSettings();
  assert.equal(page.stored.cloneBatchSize, 0);
});

test('GitHub account pool loads, saves, validates and resets without breaking legacy settings', async () => {
  const page = optionsPage({
    githubToken: 'legacy-secret',
    githubAccounts: [
      { name: 'alice', token: 'alice-secret' },
      { name: 'bob', token: 'bob-secret' }
    ],
    githubAccountConcurrency: 3
  });
  await page.context.loadSettings();

  const container = page.elements.get('github-accounts');
  assert.equal(container.querySelectorAll('.account-card').length, 2);
  assert.equal(container.querySelector('#account-name-0').value, 'alice');
  assert.equal(container.querySelector('#account-token-1').value, 'bob-secret');
  assert.equal(page.elements.get('github-account-concurrency').value, 3);

  container.querySelector('#account-token-1').value = 'bob-replacement';
  await page.context.saveSettings();
  assert.deepEqual(page.stored.githubAccounts, [
    { name: 'alice', token: 'alice-secret' },
    { name: 'bob', token: 'bob-replacement' }
  ]);
  assert.equal(page.stored.githubAccountConcurrency, 3);
  assert.equal(page.stored.githubToken, 'legacy-secret');

  container.querySelector('#account-name-1').value = 'alice';
  await page.context.saveSettings();
  assert.equal(page.stored.githubAccounts[1].name, 'bob', 'duplicate names must not reach storage');

  page.context.resetSettings();
  assert.equal(container.querySelectorAll('.account-card').length, 0);
  assert.equal(page.elements.get('github-account-concurrency').value, 2);
});

test('malformed saved GitHub account pools are preserved and block saving', async () => {
  for (const githubAccounts of [
    { name: 'not-a-list' },
    [{ name: 'alice', token: 'alice-secret' }, 'invalid-entry']
  ]) {
    const initial = { githubAccounts };
    const page = optionsPage(initial);
    await page.context.loadSettings();
    await page.context.saveSettings();
    assert.deepEqual(page.stored, initial);
  }
});

test('GitHub account controls add password inputs, preserve rows and remove with reindexing', async () => {
  const page = optionsPage({});
  await page.context.loadSettings();
  page.context.bindEvents();

  const container = page.elements.get('github-accounts');
  page.elements.get('add-github-account-btn').events.click();
  assert.equal(container.querySelectorAll('.account-card').length, 1);
  assert.equal(container.querySelector('#account-token-0').type, 'password');
  container.querySelector('#account-name-0').value = 'alice';
  container.querySelector('#account-token-0').value = 'alice-secret';

  page.elements.get('add-github-account-btn').events.click();
  assert.equal(container.querySelectorAll('.account-card').length, 2);
  assert.equal(container.querySelector('#account-name-0').value, 'alice');
  container.querySelector('#account-name-1').value = 'bob';
  container.querySelector('#account-token-1').value = 'bob-secret';

  container.querySelectorAll('.account-card')[0].querySelector('.dest-remove-btn').events.click();
  assert.equal(container.querySelectorAll('.account-card').length, 1);
  assert.equal(container.querySelector('#account-name-0').value, 'bob');
  assert.equal(container.querySelector('#account-token-0').type, 'password');

  await page.context.saveSettings();
  assert.deepEqual(page.stored.githubAccounts, [{ name: 'bob', token: 'bob-secret' }]);
});
