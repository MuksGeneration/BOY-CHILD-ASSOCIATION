import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mockStore } from '../lib/firebase/mockStore';
import { queryClient, clearAppQueryCache } from '../lib/queryClient';

const readRepoFile = (relPath: string) => readFileSync(resolve(process.cwd(), relPath), 'utf8');

describe('Production Security Hardening & Safeguarding Invariants', () => {
  it('verifies Cloud Functions enforce merged custom claims, suspension token revocation, hashed guardian codes, and consent cascade', () => {
    const fnSource = readRepoFile('functions/src/index.ts');

    // 1. Custom claim merging helper prevents overwriting existing claims
    expect(fnSource).toContain('async function updateUserCustomClaims');
    expect(fnSource).toContain('const merged = { ...(existing.customClaims || {}), ...patch }');
    expect(fnSource).not.toMatch(/adminAuth\.setCustomUserClaims\([^,]+,\s*\{/);

    // 2. Suspension revokes refresh tokens and cascades across profiles, cards, circles, and enrolments
    expect(fnSource).toContain('revokeRefreshTokens(targetUid)');
    expect(fnSource).toContain("batch.update(docSnap.ref, { status: 'suspended'");
    expect(fnSource).toContain("batch.update(docSnap.ref, { status: 'paused'");

    // 3. Guardian link verification hashes codes in guardianLinkSecrets and NEVER leaks verificationCode back to caller
    expect(fnSource).toContain('guardianLinkSecrets');
    expect(fnSource).toContain('timingSafeEqual');
    expect(fnSource).toContain("verificationCode: 'DISPATCHED_TO_CHILD'");
    expect(fnSource).toContain('return { linkId, boyId: boyDoc.uid, status: \'pending_verification\', codeDispatched: true }');
    expect(fnSource).not.toContain('return { linkId, status: \'pending_verification\', verificationCode }');

    // 4. Consent withdrawal cascades to pause minor enrolments, circle memberships, and memberProfiles
    expect(fnSource).toContain('withdrawGuardianConsent');
    expect(fnSource).toContain('guardianConsentVerified: false');

    // 5. Mentor circle authorization includes coMentorIds
    expect(fnSource).toContain('assertMentorOfCircle');
    expect(fnSource).toContain('Array.isArray(c.coMentorIds) && c.coMentorIds.includes(uid)');

    // 6. Anonymous concern reports never log reporterName into auditLogs and rate-limit per caller
    expect(fnSource).toContain("performedBy: d.isAnonymous ? 'Anonymous Reporter' : 'Authenticated Reporter'");
    expect(fnSource).toContain("getCallerRateKey(request, 'concern')");

    // 7. Two distinct referee phone numbers enforced on mentor application
    expect(fnSource).toContain('normalizePhone(d.referee1Phone) === normalizePhone(d.referee2Phone)');

    // 8. Zoom errors sanitize upstream response bodies and webhook checks replay window
    expect(fnSource).not.toMatch(/throw new HttpsError\([^)]*errText/);
    expect(fnSource).not.toMatch(/throw new HttpsError\([^)]*errBody/);
    expect(fnSource).toContain('Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300');

    // 9. Assessment & certificate integrity checks
    expect(fnSource).toContain("assessment.courseId !== courseId || assessment.status !== 'published'");
    expect(fnSource).toContain('overrideIncomplete');
  });

  it('verifies firestore.rules enforces Eight Pillars protections and server-only secret/audit collections', () => {
    const rules = readRepoFile('firestore.rules');

    expect(rules).toContain('function isNotSuspended()');
    expect(rules).toContain('function isActiveAccount()');
    expect(rules).toContain('match /guardianLinkSecrets/{linkId}');
    expect(rules).toMatch(/match \/guardianLinkSecrets\/\{linkId\}\s*\{\s*allow read, write: if false;/);
    expect(rules).toMatch(/match \/auditLogs\/\{logId\}[\s\S]*allow create, update, delete: if false;/);
    expect(rules).toContain('isLearningManager() || isCoursePublished(request.resource.data.courseId)');
    expect(rules).toContain('isMentorOfCircle(resource.data.circleId)');
    expect(rules).toContain('isVerifiedGuardianOf(');
  });

  it('verifies storage.rules binds cross-service lookups to the named Firestore database and tightens image/LMS controls', () => {
    const storageRules = readRepoFile('storage.rules');
    const namedDb = 'ai-studio-boychildassociat-e2cf5f8e-ec8b-4c04-89e0-7eec41b5c3d0';

    expect(storageRules).toContain(`/databases/${namedDb}/documents/`);
    expect(storageRules).toContain('function isNotSuspended()');
    expect(storageRules).toContain('function isEnrolledLearner(courseId)');
    expect(storageRules).toContain('function isCourseInstructor(courseId)');
    expect(storageRules).toContain('request.resource.size <= 5 * 1024 * 1024');
    expect(storageRules).not.toContain('image/gif');
    expect(storageRules).not.toMatch(/match \/lms\/courses\/\{courseId\}\/modules\/\{moduleId\}\/\{fileName\}\s*\{\s*allow read: if isSignedIn\(\);/);
  });

  it('verifies firebase.json, vite.config.ts PWA NetworkOnly rules, and per-circle equality queries', () => {
    const firebaseJson = JSON.parse(readRepoFile('firebase.json'));
    expect(firebaseJson.firestore.database).toBe('ai-studio-boychildassociat-e2cf5f8e-ec8b-4c04-89e0-7eec41b5c3d0');
    expect(firebaseJson.firestore.rules).toBe('firestore.rules');
    expect(firebaseJson.storage.rules).toBe('storage.rules');

    const viteConfig = readRepoFile('vite.config.ts');
    expect(viteConfig).toContain("handler: 'NetworkOnly'");
    expect(viteConfig).toContain('googleapis');

    const firebaseTs = readRepoFile('src/lib/firebase/firebase.ts');
    expect(firebaseTs).not.toContain("where('circleId', 'in', normalized)");
    expect(firebaseTs).not.toContain("where('leadMentorId', '==', uid)");
  });

  it('cascades guardian consent withdrawal and purges sensitive state cleanly on logout', () => {
    const snapshotUsers = { ...mockStore.users };
    const snapshotEnrollments = [...mockStore.courseEnrollments];
    const snapshotMemberships = [...mockStore.circleMemberships];
    const snapshotCases = [...mockStore.safeguardingCases];
    const snapshotReports = [...mockStore.concernReports];
    const snapshotBoysStatus = mockStore.users.usr_boy_active.status;

    try {
      // Seed an active enrolment and circle membership for usr_boy_active
      mockStore.courseEnrollments.push({
        id: 'test_crs_usr_boy_active',
        courseId: 'crs_1',
        courseTitle: 'Test Course',
        userId: 'usr_boy_active',
        learnerName: 'Samuel Okello',
        learnerDistrict: 'Kampala',
        ageCategory: 'child_5_17',
        isMinor: true,
        guardianConsentVerified: true,
        status: 'enrolled',
        progressPercent: 10,
        completedLessonsCount: 1,
        totalLessonsCount: 5,
        learningMinutes: 15,
        enrolledAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      mockStore.withdrawGuardianConsent('usr_boy_active', 'usr_guardian_grace', 'Test consent revocation');
      expect(mockStore.users.usr_boy_active.status).toBe('pending_guardian_consent');
      const updatedEnrollment = mockStore.courseEnrollments.find((e) => e.id === 'test_crs_usr_boy_active');
      expect(updatedEnrollment?.guardianConsentVerified).toBe(false);
      expect(updatedEnrollment?.status).toBe('pending');

      // Test query cache + sensitive session cleanup
      queryClient.setQueryData(['sensitive-test'], { secret: 'pii' });
      expect(queryClient.getQueryData(['sensitive-test'])).toBeTruthy();

      mockStore.resetSensitiveSessionData();
      clearAppQueryCache();

      expect(queryClient.getQueryData(['sensitive-test'])).toBeUndefined();
      expect(Object.keys(mockStore.users)).toHaveLength(0);
      expect(mockStore.concernReports).toHaveLength(0);
      expect(mockStore.safeguardingCases).toHaveLength(0);
    } finally {
      mockStore.users = snapshotUsers;
      mockStore.users.usr_boy_active.status = snapshotBoysStatus;
      mockStore.courseEnrollments = snapshotEnrollments;
      mockStore.circleMemberships = snapshotMemberships;
      mockStore.safeguardingCases = snapshotCases;
      mockStore.concernReports = snapshotReports;
    }
  });
});
