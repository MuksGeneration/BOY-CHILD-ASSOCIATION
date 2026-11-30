import { describe, it, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { ref, uploadBytes, getBytes } from 'firebase/storage';
import { doc, setDoc } from 'firebase/firestore';

const HAS_STORAGE_EMULATOR = Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST);
const PROJECT_ID = 'boy-child-association-9a36f';

describe.skipIf(!HAS_STORAGE_EMULATOR)('Cloud Storage Security Rules', () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const [host, portStr] = (process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199').split(':');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      storage: {
        rules: readFileSync(resolve(process.cwd(), 'storage.rules'), 'utf8'),
        host,
        port: Number(portStr || 9199),
      },
    });
  });

  afterAll(async () => {
    await testEnv?.cleanup();
  });

  it('rejects GIF or missing uploaderUid metadata on avatars while allowing valid 5MB JPEG owner uploads', async () => {
    const boyStorage = testEnv.authenticatedContext('boy_1', { role: 'boy' }).storage();
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

    await assertFails(
      uploadBytes(ref(boyStorage, 'avatars/boy_1/photo.gif'), bytes, {
        contentType: 'image/gif',
        customMetadata: { uploaderUid: 'boy_1' },
      })
    );

    await assertFails(
      uploadBytes(ref(boyStorage, 'avatars/boy_1/photo.jpg'), bytes, {
        contentType: 'image/jpeg',
      })
    );

    await assertSucceeds(
      uploadBytes(ref(boyStorage, 'avatars/boy_1/photo.jpg'), bytes, {
        contentType: 'image/jpeg',
        customMetadata: { uploaderUid: 'boy_1' },
      })
    );
  });

  it('blocks cross-user avatar reads and suspended account uploads', async () => {
    const boy1Storage = testEnv.authenticatedContext('boy_1', { role: 'boy' }).storage();
    const boy2Storage = testEnv.authenticatedContext('boy_2', { role: 'boy' }).storage();
    const suspendedStorage = testEnv.authenticatedContext('boy_sus', { suspended: true }).storage();

    await assertSucceeds(
      uploadBytes(ref(boy1Storage, 'avatars/boy_1/selfie.png'), new Uint8Array([1, 2, 3]), {
        contentType: 'image/png',
        customMetadata: { uploaderUid: 'boy_1' },
      })
    );

    await assertFails(getBytes(ref(boy2Storage, 'avatars/boy_1/selfie.png')));
    await assertFails(
      uploadBytes(ref(suspendedStorage, 'avatars/boy_sus/selfie.png'), new Uint8Array([1, 2, 3]), {
        contentType: 'image/png',
        customMetadata: { uploaderUid: 'boy_sus' },
      })
    );
  });

  it('blocks non-enrolled signed-in users from reading private LMS module media', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'courses', 'c_1'), { title: 'Course', status: 'published' });
    });

    const randomSignedInStorage = testEnv.authenticatedContext('outsider_1', { role: 'boy' }).storage();
    await assertFails(getBytes(ref(randomSignedInStorage, 'lms/courses/c_1/modules/m_1/lesson.mp4')));
  });
});
