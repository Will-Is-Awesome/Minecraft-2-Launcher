'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPaths } = require('../src/core/paths');
const { Profiles } = require('../src/core/profiles');

test('an installation kept for a server is hidden from the list but still there', () => {
  const profiles = new Profiles(createPaths(fs.mkdtempSync(path.join(os.tmpdir(), 'bh-prof-'))));
  const fp = 'bh-' + 'a'.repeat(26);
  const own = profiles.create({ name: 'Mine' });
  const hidden = profiles.create({ name: 'Server: Saturday Crew', version: '2.6.0', hidden: true, server: fp });
  assert.deepStrictEqual([hidden.hidden, hidden.server], [true, fp]);
  assert.ok(!profiles.list().some((p) => p.id === hidden.id));
  assert.ok(profiles.list({ hidden: true }).some((p) => p.id === hidden.id));
  assert.strictEqual(profiles.get(hidden.id).name, 'Server: Saturday Crew');
  assert.strictEqual(profiles.forServer(fp).id, hidden.id);
  assert.strictEqual(profiles.forServer('bh-' + 'b'.repeat(26)), null);
  // Changing or selecting other installations does not lose it, and it is never the selected one.
  profiles.update(own.id, { name: 'Mine 2' });
  profiles.select(own.id);
  profiles.touch(hidden.id);
  assert.strictEqual(profiles.selectedId(), own.id);
  profiles.update(hidden.id, { version: '2.6.1', hidden: false, server: 'x' });
  assert.deepStrictEqual([profiles.get(hidden.id).version, profiles.get(hidden.id).hidden, profiles.get(hidden.id).server], ['2.6.1', true, fp], 'only making it sets what it is for');
  assert.ok(!('hidden' in profiles.create({ name: 'Plain', hidden: 'yes' })) || profiles.list().at(-1).hidden !== true);
  assert.ok(!('hidden' in profiles.duplicate(own.id)));
  profiles.remove(own.id);
  assert.ok(profiles.list().every((p) => !p.hidden));
  assert.notStrictEqual(profiles.selectedId(), hidden.id);
  profiles.remove(hidden.id);
  assert.strictEqual(profiles.forServer(fp), null);
});
