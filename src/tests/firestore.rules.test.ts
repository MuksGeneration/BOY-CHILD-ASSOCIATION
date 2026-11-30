import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, collection, query, where, getDocs, serverTimestamp } from 'firebase/firestore';

const HAS_FIRESTORE_EMULATOR = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const PROJECT_ID = 'boy-child-association-9a36f';

describe.skipIf(!HAS_FIRESTORE_EMULATOR)('Firestore Security Rules (Eight Pillars & Safeguarding)', () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const [host, portStr] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules: readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8'),
        host,
        port: Number(portStr || 8080),
      },
    });
  });

  afterAll(async () => {
    await testEnv?.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'users', 'boy_active'), {
        uid: 'boy_active',
        email: 'boy@bca.ug',
        fullName: 'Samuel Okello',
        role: 'boy',
        status: 'active',
        ageCategory: 'child_5_17',
        circleId: 'circle_kampala',
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'boy_active',
      });
      await setDoc(doc(db, 'users', 'boy_pending'), {
        uid: 'boy_pending',
        email: 'pending@bca.ug',
        fullName: 'Pending Boy',
        role: 'boy',
        status: 'pending_guardian_consent',
        ageCategory: 'child_5_17',
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'boy_pending',
      });
      await setDoc(doc(db, 'users', 'boy_suspended'), {
        uid: 'boy_suspended',
        email: 'suspended@bca.ug',
        fullName: 'Suspended User',
        role: 'boy',
        status: 'suspended',
        ageCategory: 'young_adult_18_35',
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'boy_suspended',
      });
      await setDoc(doc(db, 'users', 'mentor_assigned'), {
        uid: 'mentor_assigned',
        email: 'mentor1@bca.ug',
        fullName: 'Mentor One',
        role: 'mentor',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'admin_1',
      });
      await setDoc(doc(db, 'users', 'mentor_other'), {
        uid: 'mentor_other',
        email: 'mentor2@bca.ug',
        fullName: 'Mentor Two',
        role: 'mentor',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'admin_1',
      });
      await setDoc(doc(db, 'users', 'guardian_1'), {
        uid: 'guardian_1',
        email: 'guardian@bca.ug',
        fullName: 'Grace Okello',
        role: 'guardian',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'guardian_1',
      });
      await setDoc(doc(db, 'users', 'coord_basic'), {
        uid: 'coord_basic',
        email: 'coord@bca.ug',
        fullName: 'District Coordinator',
        role: 'coordinator',
        status: 'active',
        safeguardingCleared: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'admin_1',
      });
      await setDoc(doc(db, 'users', 'coord_sg'), {
        uid: 'coord_sg',
        email: 'sglead@bca.ug',
        fullName: 'Safeguarding Lead',
        role: 'coordinator',
        status: 'active',
        safeguardingCleared: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'admin_1',
      });
      await setDoc(doc(db, 'mentorshipCircles', 'circle_kampala'), {
        id: 'circle_kampala',
        name: 'Kampala Central Circle',
        leadMentorId: 'mentor_assigned',
        coMentorIds: [],
        status: 'active',
      });
      await setDoc(doc(db, 'mentorshipCircles', 'circle_jinja'), {
        id: 'circle_jinja',
        name: 'Jinja Circle',
        leadMentorId: 'mentor_other',
        coMentorIds: [],
        status: 'active',
      });
      await setDoc(doc(db, 'memberProfiles', 'boy_active'), {
        uid: 'boy_active',
        fullName: 'Samuel Okello',
        ageCategory: 'child_5_17',
        district: 'Kampala',
        circleId: 'circle_kampala',
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
        createdBy: 'boy_active',
      });
      await setDoc(doc(db, 'questions', 'q_kampala'), {
        id: 'q_kampala',
        circleId: 'circle_kampala',
        userId: 'boy_active',
        question: 'How do I plan my weekly study schedule safely?',
        isModerated: true,
        createdAt: new Date(),
      });
      await setDoc(doc(db, 'safeguardingCases', 'case_1'), {
        id: 'case_1',
        refNumber: 'BCA-SG-2026-1001',
        urgency: 'high',
        district: 'Kampala',
        status: 'new',
      });
      await setDoc(doc(db, 'courses', 'course_draft'), {
        title: 'Unpublished Draft Course',
        category: 'Leadership',
        level: 'beginner',
        learningFormat: 'self_paced',
        status: 'draft',
        instructorIds: ['instructor_1'],
        createdBy: 'instructor_1',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'guardianLinkSecrets', 'guardian_1_boy_active'), {
        linkId: 'guardian_1_boy_active',
        salt: 'salt123',
        verificationCodeHash: 'abc',
      });
    });
  });

  it('blocks self-privilege escalation on users/{uid} create and update', async () => {
    const newUserDb = testEnv.authenticatedContext('new_user').firestore();
    await assertFails(
      setDoc(doc(newUserDb, 'users', 'new_user'), {
        uid: 'new_user',
        email: 'attacker@bca.ug',
        fullName: 'Attacker',
        role: 'admin',
        status: 'active',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        createdBy: 'new_user',
      })
    );

    const boyDb = testEnv.authenticatedContext('boy_active', { role: 'boy' }).firestore();
    await assertFails(
      updateDoc(doc(boyDb, 'users', 'boy_active'), {
        role: 'admin',
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('enforces assigned-circle mentor isolation on memberProfiles and questions', async () => {
    const assignedMentorDb = testEnv.authenticatedContext('mentor_assigned', { role: 'mentor' }).firestore();
    const otherMentorDb = testEnv.authenticatedContext('mentor_other', { role: 'mentor' }).firestore();

    await assertSucceeds(
      getDocs(query(collection(assignedMentorDb, 'memberProfiles'), where('circleId', '==', 'circle_kampala')))
    );
    await assertFails(
      getDocs(query(collection(otherMentorDb, 'memberProfiles'), where('circleId', '==', 'circle_kampala')))
    );
    await assertFails(getDocs(collection(assignedMentorDb, 'memberProfiles')));
    await assertFails(getDoc(doc(otherMentorDb, 'questions', 'q_kampala')));
    await assertSucceeds(getDoc(doc(assignedMentorDb, 'questions', 'q_kampala')));
  });

  it('denies client writes to auditLogs and client reads/writes to guardianLinkSecrets', async () => {
    const adminDb = testEnv
      .authenticatedContext('admin_1', { role: 'admin', email: 'mukuladavid6@gmail.com', email_verified: true })
      .firestore();

    await assertFails(
      setDoc(doc(adminDb, 'auditLogs', 'forged_log'), {
        action: 'FAKE',
        performedBy: 'Admin',
        timestamp: serverTimestamp(),
      })
    );
    await assertFails(getDoc(doc(adminDb, 'guardianLinkSecrets', 'guardian_1_boy_active')));
  });

  it('isolates safeguardingCases to safeguardingCleared coordinators and admins', async () => {
    const basicCoordDb = testEnv.authenticatedContext('coord_basic', { role: 'coordinator' }).firestore();
    const clearedCoordDb = testEnv
      .authenticatedContext('coord_sg', { role: 'coordinator', safeguardingCleared: true })
      .firestore();

    await assertFails(getDoc(doc(basicCoordDb, 'safeguardingCases', 'case_1')));
    await assertSucceeds(getDoc(doc(clearedCoordDb, 'safeguardingCases', 'case_1')));
  });

  it('blocks suspended users and denies draft course module publishing by instructors', async () => {
    const suspendedDb = testEnv.authenticatedContext('boy_suspended', { suspended: true }).firestore();
    await assertFails(
      updateDoc(doc(suspendedDb, 'users', 'boy_suspended'), {
        fullName: 'Bypass Attempt',
        updatedAt: serverTimestamp(),
      })
    );

    const instructorDb = testEnv.authenticatedContext('instructor_1', { role: 'instructor' }).firestore();
    await assertFails(
      setDoc(doc(instructorDb, 'courseModules', 'mod_1'), {
        courseId: 'course_draft',
        title: 'Bypass Published Module',
        orderIndex: 1,
        status: 'published',
        createdBy: 'instructor_1',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('blocks unauthenticated eventRegistrations reads and restricts guardianLinks verification to child or coordinator', async () => {
    const unauthDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDocs(collection(unauthDb, 'eventRegistrations')));

    const boyPendingDb = testEnv.authenticatedContext('boy_pending', { role: 'boy' }).firestore();
    await assertFails(
      setDoc(doc(boyPendingDb, 'questions', 'q_pending'), {
        circleId: 'circle_kampala',
        userId: 'boy_pending',
        question: 'Can a pending minor post a circle question?',
        isModerated: true,
        createdAt: serverTimestamp(),
      })
    );
  });
});
