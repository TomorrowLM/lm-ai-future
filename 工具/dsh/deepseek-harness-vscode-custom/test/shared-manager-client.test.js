'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const vscodeStub = {
  workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }), workspaceFolders: [] },
  env: {},
  window: {},
  commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { parse: (value) => ({ toString: () => value }) }
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.call(this, request, parent, isMain);
};

const { isSameDshUrl, isSharedDshAuthUrl } = require(path.join(__dirname, '..', 'extension.js')).__internals;
Module._load = originalLoad;

const token = 'A'.repeat(43);
assert.equal(isSharedDshAuthUrl(`http://127.0.0.1:3080/?token=${token}`), true);
assert.equal(isSharedDshAuthUrl(`http://localhost:3080/?token=${token}`), true);
assert.equal(isSharedDshAuthUrl(`http://127.0.0.1:3081/?token=${token}`), false);
assert.equal(isSharedDshAuthUrl(`http://example.com:3080/?token=${token}`), false);
assert.equal(isSharedDshAuthUrl(`http://127.0.0.1:3080/?token=${token}&token=${token}`), false);
assert.equal(isSameDshUrl('http://127.0.0.1:3080/'), true);
assert.equal(isSameDshUrl('https://127.0.0.1:3080/'), false);
console.log('VS Code shared-manager URL checks passed');
