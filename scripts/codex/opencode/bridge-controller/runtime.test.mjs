import assert from 'node:assert/strict';
import { mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMediaAccess } from './runtime.mjs';

test('probes source duration for review edits while retaining streams without duration', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llplayer-review-media-')));
  const file = join(root, 'input.mp4');
  await writeFile(file, 'test media bytes');
  t.after(async () => { await unlink(file); await rmdir(root); });
  let duration = '23.035';
  const media = createMediaAccess({ roots: [root], ffprobe: 'ffprobe', defaultSourceLanguage: 'en',
    async runProbe(_, arguments_) {
      assert.match(arguments_[arguments_.indexOf('-show_entries') + 1], /format=duration/);
      return { stdout: JSON.stringify({ streams: [{index:1}], format: {duration} }) };
    },
  });
  const known = await media.inspectMedia(file, {}, 'final');
  assert.equal(known.durationMs, 23035);
  assert.equal(known.streamIndex, 1);
  duration = 'N/A';
  assert.deepEqual(await media.inspectMedia(file, {}, 'final'),
    {mediaPath: known.mediaPath, sourceRevision: known.sourceRevision, streamIndex: 1, sourceLanguage: 'en'});
});
