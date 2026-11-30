import {
  isFirebaseConfigured,
  auth,
  db,
  functions,
  firebaseConfig,
  googleProvider,
  testFirestoreConnection,
  ensureFirestoreNetworkEnabled,
} from './config';
import {
  classifyFirestoreError,
  runFirestoreConnectivityDiagnostic,
  withFirestoreRetry,
} from './diagnostics';
import { handleFirestoreError, OperationType } from './errors';
import { mockStore } from './mockStore';
import {
  AppUser,
  MemberProfile,
  MemberDirectoryEntry,
  AttachmentMeta,
  ConcernReport,
  SafeguardingCase,
  Goal,
  Question,
  Circle,
  CircleMembership,
  Programme,
  CircleSession,
  AttendanceRecord,
  MentorApplication,
  MentorReferee,
  PartnerApplication,
  PartnerOrganisation,
  BcaEvent,
  EventRegistration,
  MembershipVerificationRecord,
  GuardianVerificationMethod,
  LearningResource,
  AnnouncementItem,
  AppNotification,
  GuardianLink,
  ConsentRecord,
  MembershipApplication,
  DppaRequest,
  AuditLogEntry,
  CmsSettingsBundle,
  CmsStatus,
  ContactMessage,
  MentorProgressReport,
  UserRole,
  Course,
  CourseModule,
  CourseLesson,
  CourseAsset,
  InstructorAssignment,
  CourseEnrollment,
  LessonProgress,
  Assessment,
  AssessmentQuestion,
  AssessmentAnswerKey,
  AssessmentAttempt,
  AssignmentSubmission,
  CourseSession,
  ZoomMeetingRecord,
  AuthorizedMeetingAccess,
  SessionAttendance,
  CourseAnnouncement,
  CourseCertificate,
  CertificateVerificationRecord,
  LearningNotification,
  ZoomConfigStatus,
} from '../../types';
import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signOut as fbSignOut,
  sendPasswordResetEmail,
  sendEmailVerification,
  signInWithPhoneNumber,
  RecaptchaVerifier,
  ConfirmationResult,
  User as FirebaseUser,
} from 'firebase/auth';
import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Unsubscribe,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';

export const isDemoModeEnabled =
  import.meta.env.MODE === 'test' ||
  (!import.meta.env.PROD && (!isFirebaseConfigured || import.meta.env.VITE_USE_DEMO_STORE === 'true'));

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

function normalizeValue(val: unknown): unknown {
  if (val && typeof val === 'object') {
    const maybeTs = val as { toDate?: () => Date; seconds?: number };
    if (typeof maybeTs.toDate === 'function') {
      return maybeTs.toDate().toISOString();
    }
    if (Array.isArray(val)) {
      return val.map(normalizeValue);
    }
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      obj[k] = normalizeValue(v);
    }
    return obj;
  }
  return val;
}

export function normalizeDoc<T>(id: string, data: Record<string, unknown>): T {
  const normalized = normalizeValue(data) as Record<string, unknown>;
  return { ...normalized, id: (normalized.id as string) || id } as T;
}

const FALLBACK_CALLABLE_CODES = new Set([
  'functions/not-found',
  'functions/unimplemented',
  'functions/unavailable',
  'functions/deadline-exceeded',
  'functions/internal',
  'not-found',
  'unimplemented',
  'unavailable',
  'deadline-exceeded',
]);

type FirestoreRestValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { nullValue: null }
  | { timestampValue: string }
  | { arrayValue: { values?: FirestoreRestValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreRestValue> } };

function decodeFirestoreRestValue(val: FirestoreRestValue | undefined): unknown {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return val.doubleValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map((v) => decodeFirestoreRestValue(v));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      out[k] = decodeFirestoreRestValue(v);
    }
    return out;
  }
  return undefined;
}

function toFirestoreRestValue(val: unknown): FirestoreRestValue | undefined {
  if (val === undefined) return undefined;
  if (val === null) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map((item) => toFirestoreRestValue(item)).filter((v): v is FirestoreRestValue => Boolean(v)),
      },
    };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreRestValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const converted = toFirestoreRestValue(v);
      if (converted) fields[k] = converted;
    }
    return { mapValue: { fields } };
  }
  return undefined;
}

async function fetchUserDocViaRest(
  fbUser: FirebaseUser
): Promise<{ exists: boolean; data: Record<string, unknown> | null }> {
  if (typeof fetch !== 'function') {
    throw Object.assign(new Error('Network fetch API unavailable.'), { code: 'unavailable' });
  }
  const idToken = await fbUser.getIdToken();
  const dbId = encodeURIComponent(firebaseConfig.firestoreDatabaseId || '(default)');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    firebaseConfig.projectId
  )}/databases/${dbId}/documents/users/${encodeURIComponent(fbUser.uid)}?key=${encodeURIComponent(
    firebaseConfig.apiKey
  )}`;

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 8000) : undefined;
  try {
    const res = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (res.status === 404) {
      return { exists: false, data: null };
    }
    if (res.status === 403) {
      throw Object.assign(new Error('Permission denied reading user profile.'), { code: 'permission-denied' });
    }
    if (res.status === 401) {
      throw Object.assign(new Error('Unauthenticated profile request.'), { code: 'unauthenticated' });
    }
    if (!res.ok) {
      throw Object.assign(new Error(`Firestore REST error (${res.status}).`), { code: 'unavailable' });
    }
    const json = (await res.json()) as { fields?: Record<string, FirestoreRestValue> };
    const decoded: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(json.fields || {})) {
      decoded[k] = decodeFirestoreRestValue(v);
    }
    return { exists: true, data: decoded };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function createUserDocViaRest(
  fbUser: FirebaseUser,
  staticFields: Record<string, unknown>
): Promise<void> {
  if (typeof fetch !== 'function') {
    throw Object.assign(new Error('Network fetch API unavailable.'), { code: 'unavailable' });
  }
  const idToken = await fbUser.getIdToken();
  const dbName = `projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId || '(default)'}`;
  const docName = `${dbName}/documents/users/${fbUser.uid}`;
  const url = `https://firestore.googleapis.com/v1/${dbName}/documents:commit?key=${encodeURIComponent(
    firebaseConfig.apiKey
  )}`;

  const fields: Record<string, FirestoreRestValue> = {};
  for (const [k, v] of Object.entries(staticFields)) {
    if (k === 'createdAt' || k === 'updatedAt') continue;
    const converted = toFirestoreRestValue(v);
    if (converted) fields[k] = converted;
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 8000) : undefined;
  try {
    const res = await fetch(url, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            currentDocument: { exists: false },
            update: { name: docName, fields },
          },
          {
            transform: {
              document: docName,
              fieldTransforms: [
                { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
                { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
              ],
            },
          },
        ],
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (res.status === 403) {
      throw Object.assign(new Error('Permission denied creating user profile.'), { code: 'permission-denied' });
    }
    if (res.status === 401) {
      throw Object.assign(new Error('Unauthenticated profile creation request.'), { code: 'unauthenticated' });
    }
    if (!res.ok) {
      throw Object.assign(new Error(`Firestore REST commit error (${res.status}).`), { code: 'unavailable' });
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function tryCallable<TReq, TRes>(name: string, payload: TReq): Promise<TRes | null> {
  if (!functions || !auth?.currentUser) return null;
  try {
    const fn = httpsCallable<TReq, TRes>(functions, name);
    const res = await fn(payload);
    return res.data;
  } catch (err: unknown) {
    const code = String((err as { code?: unknown })?.code || '').toLowerCase();
    const msg = String((err as { message?: unknown })?.message || '').toLowerCase();
    const isUnavailable =
      FALLBACK_CALLABLE_CODES.has(code) ||
      msg.includes('cors') ||
      msg.includes('failed to fetch') ||
      msg.includes('network');
    if (isUnavailable) {
      console.warn(`Cloud Function ${name} unavailable in client preview, falling back to Firestore SDK:`, err);
      return null;
    }
    throw err;
  }
}

const inFlightProfileLoads = new Map<string, Promise<AppUser>>();

export const firebaseService = {
  testConnection: testFirestoreConnection,
  diagnoseConnectivity: runFirestoreConnectivityDiagnostic,

  // ------------------------------------------------------------------
  // Authentication & Verification
  // ------------------------------------------------------------------
  async loadOrEnsureUserProfile(fbUser: FirebaseUser): Promise<AppUser> {
    const existingPromise = inFlightProfileLoads.get(fbUser.uid);
    if (existingPromise) {
      return existingPromise;
    }

    const loadPromise = this._executeLoadOrEnsureUserProfile(fbUser).finally(() => {
      inFlightProfileLoads.delete(fbUser.uid);
    });
    inFlightProfileLoads.set(fbUser.uid, loadPromise);
    return loadPromise;
  },

  async _executeLoadOrEnsureUserProfile(fbUser: FirebaseUser): Promise<AppUser> {
    if (!isFirebaseConfigured || !db || !auth) {
      throw Object.assign(new Error('Firebase is not properly configured for this environment.'), {
        code: 'invalid-argument',
      });
    }

    const tokenResult = await fbUser.getIdTokenResult().catch(() => null);
    if (tokenResult?.claims?.suspended === true) {
      await fbSignOut(auth).catch(() => undefined);
      throw new Error('This account has been suspended by an administrator.');
    }

    const claimRole = tokenResult?.claims?.role as UserRole | undefined;
    const claimCleared = Boolean(tokenResult?.claims?.safeguardingCleared);
    const claimInstructorAuthorized = Boolean(tokenResult?.claims?.instructorAuthorized);
    const isBootstrapAdmin =
      (fbUser.email || '').toLowerCase() === 'mukuladavid6@gmail.com' && fbUser.emailVerified;

    const userDocRef = doc(db, 'users', fbUser.uid);
    let existingUserData: Record<string, unknown> | null = null;
    try {
      const userDoc = await withFirestoreRetry(
        async () => {
          await ensureFirestoreNetworkEnabled(1500);
          return getDoc(userDocRef);
        },
        { maxAttempts: 2, baseDelayMs: 250 }
      );
      if (userDoc.exists()) {
        existingUserData = userDoc.data();
      }
    } catch (sdkErr) {
      if (classifyFirestoreError(sdkErr).category !== 'unavailable') {
        throw sdkErr;
      }
      const restDoc = await fetchUserDocViaRest(fbUser);
      if (restDoc.exists && restDoc.data) {
        existingUserData = restDoc.data;
      }
    }

    if (existingUserData) {
      const data = normalizeDoc<AppUser>(fbUser.uid, existingUserData);
      if (data.status === 'suspended') {
        await fbSignOut(auth).catch(() => undefined);
        throw new Error('This account has been suspended by an administrator.');
      }
      const resolvedRole: UserRole = isBootstrapAdmin ? 'admin' : claimRole || data.role || 'boy';
      return {
        ...data,
        uid: fbUser.uid,
        role: resolvedRole,
        safeguardingCleared: resolvedRole === 'admin' || claimCleared || Boolean(data.safeguardingCleared),
        instructorAuthorized:
          resolvedRole === 'admin' ||
          resolvedRole === 'instructor' ||
          resolvedRole === 'learning_manager' ||
          claimInstructorAuthorized ||
          Boolean(data.instructorAuthorized),
        emailVerified: fbUser.emailVerified,
      };
    }

    // Profile missing in Firestore: invoke secure backend ensureUserProfile function first
    const cloudProfileRes = await tryCallable<Record<string, never>, { created: boolean; profile: AppUser }>(
      'ensureUserProfile',
      {}
    );
    if (cloudProfileRes?.profile) {
      const normalized = normalizeValue(cloudProfileRes.profile) as AppUser;
      if (normalized.status === 'suspended') {
        await fbSignOut(auth).catch(() => undefined);
        throw new Error('This account has been suspended by an administrator.');
      }
      return {
        ...normalized,
        uid: fbUser.uid,
        emailVerified: fbUser.emailVerified,
      };
    }

    // Fallback when Cloud Functions aren't deployed in preview:
    // Strictly least-privileged initialization matching firestore.rules allow create.
    // Never elevate privileges from client input.
    const email = (fbUser.email || '').trim();
    if (!isBootstrapAdmin && email.length < 3) {
      throw Object.assign(
        new Error('Profile initialization for phone-only accounts requires backend Cloud Functions.'),
        { code: 'failed-precondition' }
      );
    }

    const validClaimRoles: UserRole[] = [
      'boy',
      'guardian',
      'mentor',
      'partner',
      'coordinator',
      'instructor',
      'learning_manager',
      'admin',
    ];
    const resolvedInitialRole: UserRole = isBootstrapAdmin
      ? 'admin'
      : claimRole && validClaimRoles.includes(claimRole)
      ? claimRole
      : 'boy';

    const initialStatus: AppUser['status'] =
      resolvedInitialRole === 'admin' ? 'active' : 'pending_guardian_consent';

    const safeName = (fbUser.displayName || email.split('@')[0] || 'BCA Member').trim().slice(0, 80);
    const initializedProfile: AppUser = {
      uid: fbUser.uid,
      email,
      fullName: safeName.length >= 2 ? safeName : 'BCA Member',
      role: resolvedInitialRole,
      status: initialStatus,
      ageCategory: resolvedInitialRole === 'boy' ? 'child_5_17' : 'adult',
      safeguardingCleared: resolvedInitialRole === 'admin' || claimCleared,
      instructorAuthorized:
        resolvedInitialRole === 'admin' ||
        resolvedInitialRole === 'instructor' ||
        resolvedInitialRole === 'learning_manager' ||
        claimInstructorAuthorized,
      emailVerified: fbUser.emailVerified,
      district: 'Kampala',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: fbUser.uid,
    };

    const payload: Record<string, unknown> = {
      uid: initializedProfile.uid,
      email: initializedProfile.email,
      fullName: initializedProfile.fullName,
      role: initializedProfile.role,
      status: initializedProfile.status,
      ageCategory: initializedProfile.ageCategory,
      emailVerified: initializedProfile.emailVerified,
      district: initializedProfile.district,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: fbUser.uid,
    };
    if (isBootstrapAdmin) {
      payload.safeguardingCleared = true;
      payload.instructorAuthorized = true;
    }

    try {
      await withFirestoreRetry(() => setDoc(userDocRef, payload), { maxAttempts: 2, baseDelayMs: 250 });
    } catch (sdkErr) {
      if (classifyFirestoreError(sdkErr).category !== 'unavailable') {
        throw sdkErr;
      }
      await createUserDocViaRest(fbUser, payload);
    }
    return initializedProfile;
  },

  async signIn(email: string, password: string): Promise<AppUser> {
    if (!isDemoModeEnabled) {
      if (!isFirebaseConfigured || !auth || !db) {
        throw Object.assign(new Error('Firebase configuration is incomplete.'), { code: 'invalid-argument' });
      }
      const cred = await signInWithEmailAndPassword(auth, email, password);
      return this.loadOrEnsureUserProfile(cred.user);
    }

    const found = Object.values(mockStore.users).find((u) => u.email.toLowerCase() === email.toLowerCase());
    if (found) {
      if (found.status === 'suspended') {
        throw new Error('This account has been suspended.');
      }
      mockStore.switchUser(found.uid);
      return found;
    }
    throw new Error('Demo account not found matching that email address.');
  },

  async signInWithGoogle(): Promise<AppUser> {
    if (!isDemoModeEnabled) {
      if (!isFirebaseConfigured || !auth || !db) {
        throw Object.assign(new Error('Firebase configuration is incomplete.'), { code: 'invalid-argument' });
      }
      const cred = await signInWithPopup(auth, googleProvider);
      return this.loadOrEnsureUserProfile(cred.user);
    }
    return mockStore.getCurrentUser();
  },

  async signUp(email: string, password: string, userData: Partial<AppUser>): Promise<AppUser> {
    if (!isDemoModeEnabled) {
      if (!isFirebaseConfigured || !auth || !db) {
        throw Object.assign(new Error('Firebase configuration is incomplete.'), { code: 'invalid-argument' });
      }
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      sendEmailVerification(cred.user).catch(() => undefined);

      // Strictly least-privileged self-registration roles only
      const safeRole: AppUser['role'] = userData.role === 'guardian' ? 'guardian' : 'boy';
      const isMinor = (userData.calculatedAge ?? 18) < 18;
      const safeStatus: AppUser['status'] =
        safeRole === 'boy' && isMinor ? 'pending_guardian_consent' : 'active';

      const newUser: AppUser = {
        uid: cred.user.uid,
        email: cred.user.email || email,
        fullName: userData.fullName || 'New Member',
        phone: userData.phone,
        role: safeRole,
        status: safeStatus,
        ageCategory: isMinor ? 'child_5_17' : safeRole === 'boy' ? 'young_adult_18_35' : 'adult',
        emailVerified: cred.user.emailVerified,
        district: userData.district || 'Kampala',
        town: userData.town,
        calculatedAge: userData.calculatedAge,
        guardianName: userData.guardianName,
        guardianPhone: userData.guardianPhone,
        schoolOrOccupation: userData.schoolOrOccupation,
        interests: userData.interests,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        createdBy: cred.user.uid,
      };

      await withFirestoreRetry(async () => {
        await ensureFirestoreNetworkEnabled();
        await setDoc(doc(db!, 'users', cred.user.uid), {
          ...stripUndefined(newUser as unknown as Record<string, unknown>),
          safeguardingCleared: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        if (safeRole === 'boy') {
          await setDoc(doc(db!, 'memberProfiles', cred.user.uid), {
            uid: cred.user.uid,
            fullName: newUser.fullName,
            ageCategory: isMinor ? 'child_5_17' : 'young_adult_18_35',
            calculatedAge: newUser.calculatedAge || 18,
            status: safeStatus,
            district: newUser.district || 'Kampala',
            town: newUser.town || 'Kampala',
            interests: newUser.interests || ['Brothers in Purpose Mentorship'],
            attendanceCount: 0,
            achievements: [],
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            createdBy: cred.user.uid,
          });
        }
      });

      return newUser;
    }

    const uid = `usr_${Date.now()}`;
    const isMinor = (userData.calculatedAge ?? 18) < 18;
    const newUser: AppUser = {
      uid,
      email,
      fullName: userData.fullName || 'New Member',
      phone: userData.phone,
      role: userData.role || 'boy',
      status: userData.status || (userData.role === 'boy' && isMinor ? 'pending_guardian_consent' : 'active'),
      ageCategory: isMinor ? 'child_5_17' : userData.role === 'boy' ? 'young_adult_18_35' : 'adult',
      emailVerified: false,
      district: userData.district || 'Kampala',
      town: userData.town,
      calculatedAge: userData.calculatedAge,
      guardianName: userData.guardianName,
      guardianPhone: userData.guardianPhone,
      schoolOrOccupation: userData.schoolOrOccupation,
      interests: userData.interests,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: uid,
    };
    mockStore.addUser(newUser);
    return newUser;
  },

  async startPhoneSignIn(phoneE164: string, containerId: string): Promise<ConfirmationResult | null> {
    if (!isFirebaseConfigured || !auth || typeof window === 'undefined') return null;
    const verifier = new RecaptchaVerifier(auth, containerId, { size: 'invisible' });
    return signInWithPhoneNumber(auth, phoneE164, verifier);
  },

  async resendVerificationEmail(): Promise<void> {
    if (isFirebaseConfigured && auth?.currentUser) {
      await sendEmailVerification(auth.currentUser);
    }
  },

  async signOut(): Promise<void> {
    if (isFirebaseConfigured && auth) {
      await fbSignOut(auth);
    }
    mockStore.resetSensitiveSessionData(isDemoModeEnabled);
  },

  async resetPassword(email: string): Promise<void> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) {
      throw Object.assign(new Error('Please enter your email address first.'), {
        code: 'auth/missing-email',
      });
    }
    if (isDemoModeEnabled) {
      return;
    }
    if (!isFirebaseConfigured || !auth) {
      throw Object.assign(new Error('Firebase Authentication is not configured for this environment.'), {
        code: 'invalid-argument',
      });
    }
    try {
      const actionCodeSettings =
        typeof window !== 'undefined' && window.location?.origin
          ? {
              url: `${window.location.origin}/auth`,
              handleCodeInApp: false,
            }
          : undefined;
      if (actionCodeSettings) {
        await sendPasswordResetEmail(auth, cleanEmail, actionCodeSettings);
      } else {
        await sendPasswordResetEmail(auth, cleanEmail);
      }
    } catch (err: unknown) {
      const code = String((err as { code?: unknown })?.code || '').toLowerCase();
      if (code === 'auth/unauthorized-continue-uri' || code === 'auth/invalid-continue-uri') {
        try {
          await sendPasswordResetEmail(auth, cleanEmail);
          return;
        } catch (retryErr: unknown) {
          const retryCode = String((retryErr as { code?: unknown })?.code || '').toLowerCase();
          if (retryCode === 'auth/user-not-found') return;
          throw retryErr;
        }
      }
      if (code === 'auth/user-not-found') {
        return;
      }
      throw err;
    }
  },

  async updateProfile(
    uid: string,
    patch: Partial<Pick<AppUser, 'fullName' | 'district' | 'town' | 'schoolOrOccupation' | 'interests' | 'avatarUrl'>>
  ) {
    mockStore.updateUserProfile(uid, patch);
    if (isFirebaseConfigured && db && auth?.currentUser?.uid === uid) {
      try {
        await updateDoc(doc(db, 'users', uid), {
          ...stripUndefined(patch as Record<string, unknown>),
          updatedAt: serverTimestamp(),
        });
        const profRef = doc(db, 'memberProfiles', uid);
        const profSnap = await getDoc(profRef).catch(() => null);
        if (profSnap?.exists()) {
          await updateDoc(profRef, {
            ...stripUndefined(patch as Record<string, unknown>),
            updatedAt: serverTimestamp(),
          }).catch(() => undefined);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
      }
    }
  },

  async updateUserAvatar(uid: string, avatarUrl: string) {
    mockStore.updateUserAvatar(uid, avatarUrl);
    if (isFirebaseConfigured && db && auth?.currentUser?.uid === uid) {
      try {
        await updateDoc(doc(db, 'users', uid), {
          avatarUrl,
          updatedAt: serverTimestamp(),
        });
        const profSnap = await getDoc(doc(db, 'memberProfiles', uid)).catch(() => null);
        if (profSnap?.exists()) {
          await updateDoc(doc(db, 'memberProfiles', uid), {
            avatarUrl,
            updatedAt: serverTimestamp(),
          }).catch(() => undefined);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
      }
    }
  },

  // ------------------------------------------------------------------
  // Live Firestore Subscriptions (with safe public/role query scoping)
  // ------------------------------------------------------------------
  subscribePublicCatalog(role?: UserRole): Unsubscribe {
    if (!isFirebaseConfigured || !db) return () => undefined;

    const unsubs: Unsubscribe[] = [];
    const canViewAllCms = role === 'admin';
    const canViewCoordinatorProgrammes = role === 'admin' || role === 'coordinator';
    const canViewPartnerEvents = role === 'admin' || role === 'coordinator' || role === 'partner';
    const canViewMentorResources = role === 'admin' || role === 'coordinator' || role === 'mentor';

    // 1. systemSettings/cms
    unsubs.push(
      onSnapshot(
        doc(db, 'systemSettings', 'cms'),
        (snap) => {
          if (snap.exists()) {
            const raw = snap.data() as Record<string, unknown>;
            const payload = (raw.payload || raw) as Record<string, unknown>;
            const normalized = normalizeDoc<CmsSettingsBundle>(snap.id, {
              ...mockStore.cmsSettings,
              ...payload,
              status: (raw.status as CmsStatus) || (payload.status as CmsStatus) || 'published',
              updatedAt: raw.updatedAt || payload.updatedAt || mockStore.cmsSettings.updatedAt,
            });
            mockStore.cmsSettings = normalized;
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('CMS settings listener skipped:', err.message)
      )
    );

    // 2. programmes
    const progQuery = canViewCoordinatorProgrammes
      ? collection(db, 'programmes')
      : query(collection(db, 'programmes'), where('status', '==', 'published'));
    unsubs.push(
      onSnapshot(
        progQuery,
        (snap) => {
          if (!isDemoModeEnabled || !snap.empty) {
            mockStore.programmes = snap.docs.map((d) => normalizeDoc<Programme>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Programmes listener skipped:', err.message)
      )
    );

    // 3. events
    const evtQuery = canViewPartnerEvents
      ? collection(db, 'events')
      : query(collection(db, 'events'), where('status', '==', 'published'));
    unsubs.push(
      onSnapshot(
        evtQuery,
        (snap) => {
          if (!isDemoModeEnabled || !snap.empty) {
            mockStore.events = snap.docs.map((d) => normalizeDoc<BcaEvent>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Events listener skipped:', err.message)
      )
    );

    // 4. announcements
    const annQuery = canViewAllCms
      ? collection(db, 'announcements')
      : query(collection(db, 'announcements'), where('status', '==', 'published'));
    unsubs.push(
      onSnapshot(
        annQuery,
        (snap) => {
          if (!isDemoModeEnabled || !snap.empty) {
            mockStore.announcements = snap.docs.map((d) => normalizeDoc<AnnouncementItem>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Announcements listener skipped:', err.message)
      )
    );

    // 5. learningResources
    const resQuery = canViewMentorResources
      ? collection(db, 'learningResources')
      : query(collection(db, 'learningResources'), where('status', '==', 'published'));
    unsubs.push(
      onSnapshot(
        resQuery,
        (snap) => {
          if (!isDemoModeEnabled || !snap.empty) {
            mockStore.learningResources = snap.docs.map((d) => normalizeDoc<LearningResource>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Learning resources listener skipped:', err.message)
      )
    );

    // 6. mentorshipCircles (public read allowed for active/forming/full)
    unsubs.push(
      onSnapshot(
        query(collection(db, 'mentorshipCircles'), where('status', 'in', ['active', 'forming', 'full'])),
        (snap) => {
          if (!isDemoModeEnabled || !snap.empty) {
            mockStore.circles = snap.docs.map((d) => normalizeDoc<Circle>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Circles listener skipped:', err.message)
      )
    );

    // 7. verified partners
    const partnerQuery = canViewCoordinatorProgrammes
      ? collection(db, 'partners')
      : query(collection(db, 'partners'), where('status', '==', 'verified'));
    unsubs.push(
      onSnapshot(
        partnerQuery,
        (snap) => {
          if (!isDemoModeEnabled || !snap.empty) {
            mockStore.partners = snap.docs.map((d) => normalizeDoc<PartnerOrganisation>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Partners listener skipped:', err.message)
      )
    );

    return () => {
      unsubs.forEach((u) => u());
    };
  },

  subscribeMemberData(uid: string, role: UserRole): Unsubscribe {
    if (!isFirebaseConfigured || !db || !auth?.currentUser) return () => undefined;
    const unsubs: Unsubscribe[] = [];

    if (role === 'boy') {
      unsubs.push(
        onSnapshot(
          query(collection(db, 'goals'), where('userId', '==', uid)),
          (snap) => {
            mockStore.goals = snap.docs.map((d) => normalizeDoc<Goal>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Goals listener error:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'attendance'), where('memberId', '==', uid)),
          (snap) => {
            mockStore.attendance = snap.docs.map((d) => normalizeDoc<AttendanceRecord>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Attendance listener error:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'questions'), where('userId', '==', uid)),
          (snap) => {
            mockStore.questions = snap.docs.map((d) => normalizeDoc<Question>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Questions listener error:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'guardianLinks'), where('boyId', '==', uid)),
          (snap) => {
            mockStore.guardianLinks = snap.docs.map((d) => normalizeDoc<GuardianLink>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Boy guardianLinks listener error:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'consentRecords'), where('boyId', '==', uid)),
          (snap) => {
            mockStore.consentRecords = snap.docs.map((d) => normalizeDoc<ConsentRecord>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Boy consentRecords listener error:', err.message)
        )
      );
    }

    if (role === 'guardian') {
      unsubs.push(
        onSnapshot(
          query(collection(db, 'guardianLinks'), where('guardianId', '==', uid)),
          (snap) => {
            mockStore.guardianLinks = snap.docs.map((d) => normalizeDoc<GuardianLink>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Guardian links listener error:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'consentRecords'), where('guardianId', '==', uid)),
          (snap) => {
            mockStore.consentRecords = snap.docs.map((d) => normalizeDoc<ConsentRecord>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Guardian consent listener error:', err.message)
        )
      );
    }

    unsubs.push(
      onSnapshot(
        query(collection(db, 'notifications'), where('userId', '==', uid)),
        (snap) => {
          mockStore.notifications = snap.docs.map((d) => normalizeDoc<AppNotification>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Notifications listener error:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'dataProtectionRequests'), where('userId', '==', uid)),
        (snap) => {
          mockStore.dppaRequests = snap.docs.map((d) => normalizeDoc<DppaRequest>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('DPPA requests listener error:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'eventRegistrations'), where('userId', '==', uid)),
        (snap) => {
          mockStore.eventRegistrations = snap.docs.map((d) => normalizeDoc<EventRegistration>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Event registrations listener error:', err.message)
      )
    );

    if (role === 'admin' || role === 'coordinator') {
      unsubs.push(
        onSnapshot(
          collection(db, 'sessions'),
          (snap) => {
            if (!isDemoModeEnabled || !snap.empty) {
              mockStore.sessions = snap.docs.map((d) => normalizeDoc<CircleSession>(d.id, d.data()));
              mockStore.notifyExternalSubscribers();
            }
          },
          (err) => console.warn('Sessions listener error:', err.message)
        )
      );
    } else {
      let circleSessionsSub: Unsubscribe | null = null;
      let activeSessionCircleId = '';
      const syncCircleSessions = (circleId?: string) => {
        const clean = (circleId || '').trim();
        if (clean === activeSessionCircleId) return;
        activeSessionCircleId = clean;
        if (circleSessionsSub) {
          circleSessionsSub();
          circleSessionsSub = null;
        }
        if (!clean || !db) return;
        circleSessionsSub = onSnapshot(
          query(collection(db, 'sessions'), where('circleId', '==', clean)),
          (snap) => {
            if (!isDemoModeEnabled || !snap.empty) {
              mockStore.sessions = snap.docs.map((d) => normalizeDoc<CircleSession>(d.id, d.data()));
              mockStore.notifyExternalSubscribers();
            }
          },
          (err) => console.warn('Circle sessions listener error:', err.message)
        );
      };

      syncCircleSessions(mockStore.getLiveCurrentUser()?.circleId || mockStore.memberProfiles[uid]?.circleId);
      const unsubUserDoc = onSnapshot(
        doc(db, 'users', uid),
        (snap) => {
          if (snap.exists()) {
            const u = normalizeDoc<AppUser>(snap.id, snap.data());
            mockStore.setCurrentUserRecord({ ...u, uid: u.uid || snap.id });
            syncCircleSessions(u.circleId);
          }
        },
        (err) => console.warn('User circle sync listener skipped:', err.message)
      );
      unsubs.push(unsubUserDoc, () => {
        if (circleSessionsSub) circleSessionsSub();
      });
    }

    return () => unsubs.forEach((u) => u());
  },

  subscribeMentorData(uid: string): Unsubscribe {
    if (!isFirebaseConfigured || !db || !auth?.currentUser) return () => undefined;

    let circleRosterUnsubs: Unsubscribe[] = [];
    let circleQuestionUnsubs: Unsubscribe[] = [];
    let circleSessionUnsubs: Unsubscribe[] = [];
    let activeCircleKey = '';

    const clearCircleListeners = () => {
      circleRosterUnsubs.forEach((u) => u());
      circleRosterUnsubs = [];
      circleQuestionUnsubs.forEach((u) => u());
      circleQuestionUnsubs = [];
      circleSessionUnsubs.forEach((u) => u());
      circleSessionUnsubs = [];
    };

    const syncCircleScopedListeners = (circleIds: string[]) => {
      const normalized = Array.from(new Set(circleIds)).filter(Boolean).slice(0, 10);
      const nextKey = normalized.join(',');
      if (nextKey === activeCircleKey) return;
      activeCircleKey = nextKey;

      clearCircleListeners();
      if (normalized.length === 0 || !db) return;

      const rosterMap = new Map<string, CircleMembership>();
      const questionMap = new Map<string, Question>();
      const sessionMap = new Map<string, CircleSession>();

      normalized.forEach((cid) => {
        circleRosterUnsubs.push(
          onSnapshot(
            query(collection(db!, 'circleMemberships'), where('circleId', '==', cid)),
            (snap) => {
              for (const [id, item] of rosterMap.entries()) {
                if (item.circleId === cid) rosterMap.delete(id);
              }
              snap.docs.forEach((d) => {
                rosterMap.set(d.id, normalizeDoc<CircleMembership>(d.id, d.data()));
              });
              mockStore.circleMemberships = Array.from(rosterMap.values());
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Mentor circle memberships listener error:', err.message)
          )
        );

        circleQuestionUnsubs.push(
          onSnapshot(
            query(collection(db!, 'questions'), where('circleId', '==', cid)),
            (snap) => {
              for (const [id, item] of questionMap.entries()) {
                if (item.circleId === cid) questionMap.delete(id);
              }
              snap.docs.forEach((d) => {
                questionMap.set(d.id, normalizeDoc<Question>(d.id, d.data()));
              });
              mockStore.questions = Array.from(questionMap.values());
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Mentor questions listener error:', err.message)
          )
        );

        circleSessionUnsubs.push(
          onSnapshot(
            query(collection(db!, 'sessions'), where('circleId', '==', cid)),
            (snap) => {
              for (const [id, item] of sessionMap.entries()) {
                if (item.circleId === cid) sessionMap.delete(id);
              }
              snap.docs.forEach((d) => {
                sessionMap.set(d.id, normalizeDoc<CircleSession>(d.id, d.data()));
              });
              mockStore.sessions = Array.from(sessionMap.values());
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Mentor sessions listener error:', err.message)
          )
        );
      });
    };

    const initialAssigned = mockStore.circles
      .filter((c) => c.leadMentorId === uid || (c.coMentorIds && c.coMentorIds.includes(uid)))
      .map((c) => c.id);
    syncCircleScopedListeners(initialAssigned);

    const unsubs: Unsubscribe[] = [
      onSnapshot(
        collection(db, 'mentorshipCircles'),
        (snap) => {
          if (!snap.empty) {
            mockStore.circles = snap.docs.map((d) => normalizeDoc<Circle>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
            const assigned = mockStore.circles
              .filter((c) => c.leadMentorId === uid || (c.coMentorIds && c.coMentorIds.includes(uid)))
              .map((c) => c.id);
            syncCircleScopedListeners(assigned);
          }
        },
        (err) => console.warn('Mentor circles listener error:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'attendance'), where('mentorId', '==', uid)),
        (snap) => {
          mockStore.attendance = snap.docs.map((d) => normalizeDoc<AttendanceRecord>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Mentor attendance listener error:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'progressReports'), where('mentorId', '==', uid)),
        (snap) => {
          mockStore.progressReports = snap.docs.map((d) =>
            normalizeDoc<MentorProgressReport>(d.id, d.data())
          );
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Mentor progressReports listener error:', err.message)
      ),
      () => {
        clearCircleListeners();
      },
    ];
    return () => unsubs.forEach((u) => u());
  },

  subscribePartnerData(uid: string): Unsubscribe {
    if (!isFirebaseConfigured || !db || !auth?.currentUser) return () => undefined;
    const unsubs: Unsubscribe[] = [
      onSnapshot(
        query(collection(db, 'partners'), where('ownerUid', '==', uid)),
        (snap) => {
          const mine = snap.docs.map((d) => normalizeDoc<PartnerOrganisation>(d.id, d.data()));
          if (mine.length > 0) {
            const others = mockStore.partners.filter((p) => p.ownerUid !== uid);
            mockStore.partners = [...mine, ...others];
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Partner org listener error:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'partnerApplications'), where('applicantUid', '==', uid)),
        (snap) => {
          mockStore.partnerApplications = snap.docs.map((d) =>
            normalizeDoc<PartnerApplication>(d.id, d.data())
          );
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Partner apps listener error:', err.message)
      ),
    ];
    return () => unsubs.forEach((u) => u());
  },

  subscribeCoordinatorData(role: UserRole): Unsubscribe {
    if (!isFirebaseConfigured || !db || !auth?.currentUser) return () => undefined;
    if (role !== 'coordinator' && role !== 'admin') return () => undefined;
    const unsubs: Unsubscribe[] = [
      onSnapshot(
        collection(db, 'users'),
        (snap) => {
          const map: Record<string, AppUser> = {};
          snap.docs.forEach((d) => {
            const u = normalizeDoc<AppUser>(d.id, d.data());
            map[d.id] = { ...u, uid: u.uid || d.id };
          });
          const liveUser = mockStore.getLiveCurrentUser();
          if (auth?.currentUser?.uid && map[auth.currentUser.uid]) {
            mockStore.setCurrentUserRecord(map[auth.currentUser.uid]);
          } else if (liveUser && !map[liveUser.uid]) {
            map[liveUser.uid] = liveUser;
          }
          mockStore.users = map;
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Coordinator users listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'membershipApplications'),
        (snap) => {
          mockStore.membershipApplications = snap.docs.map((d) =>
            normalizeDoc<MembershipApplication>(d.id, d.data())
          );
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Membership apps listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'mentorApplications'),
        (snap) => {
          mockStore.mentorApplications = snap.docs.map((d) =>
            normalizeDoc<MentorApplication>(d.id, d.data())
          );
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Mentor apps listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'mentorReferees'),
        (snap) => {
          mockStore.mentorReferees = snap.docs.map((d) => normalizeDoc<MentorReferee>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Mentor referees listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'partnerApplications'),
        (snap) => {
          mockStore.partnerApplications = snap.docs.map((d) =>
            normalizeDoc<PartnerApplication>(d.id, d.data())
          );
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Partner apps listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'guardianLinks'),
        (snap) => {
          mockStore.guardianLinks = snap.docs.map((d) => normalizeDoc<GuardianLink>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Coordinator guardianLinks listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'consentRecords'),
        (snap) => {
          mockStore.consentRecords = snap.docs.map((d) => normalizeDoc<ConsentRecord>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Coordinator consentRecords listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'contactMessages'),
        (snap) => {
          mockStore.contactMessages = snap.docs.map((d) => normalizeDoc<ContactMessage>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Contact messages listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'progressReports'),
        (snap) => {
          mockStore.progressReports = snap.docs.map((d) =>
            normalizeDoc<MentorProgressReport>(d.id, d.data())
          );
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Progress reports listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'eventRegistrations'),
        (snap) => {
          mockStore.eventRegistrations = snap.docs.map((d) => normalizeDoc<EventRegistration>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Event registrations listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'memberProfiles'),
        (snap) => {
          snap.docs.forEach((d) => {
            const p = normalizeDoc<MemberProfile>(d.id, d.data());
            mockStore.memberProfiles[d.id] = { ...p, uid: p.uid || d.id };
          });
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Coordinator memberProfiles listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'circleMemberships'),
        (snap) => {
          mockStore.circleMemberships = snap.docs.map((d) =>
            normalizeDoc<CircleMembership>(d.id, d.data())
          );
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Coordinator circleMemberships listener error:', err.message)
      ),
    ];

    if (role === 'admin') {
      unsubs.push(
        onSnapshot(
          collection(db, 'auditLogs'),
          (snap) => {
            mockStore.auditLogs = snap.docs
              .map((d) => normalizeDoc<AuditLogEntry>(d.id, d.data()))
              .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Audit logs listener error:', err.message)
        ),
        onSnapshot(
          collection(db, 'dataProtectionRequests'),
          (snap) => {
            mockStore.dppaRequests = snap.docs.map((d) => normalizeDoc<DppaRequest>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Admin DPPA requests listener error:', err.message)
        )
      );
    }

    return () => unsubs.forEach((u) => u());
  },

  subscribeSafeguardingData(hasClearance: boolean): Unsubscribe {
    if (!isFirebaseConfigured || !db || !auth?.currentUser || !hasClearance) return () => undefined;
    const unsubs: Unsubscribe[] = [
      onSnapshot(
        collection(db, 'safeguardingCases'),
        (snap) => {
          mockStore.safeguardingCases = snap.docs.map((d) => normalizeDoc<SafeguardingCase>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Safeguarding cases listener error:', err.message)
      ),
      onSnapshot(
        collection(db, 'concernReports'),
        (snap) => {
          mockStore.concernReports = snap.docs.map((d) => normalizeDoc<ConcernReport>(d.id, d.data()));
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Concern reports listener error:', err.message)
      ),
    ];
    return () => unsubs.forEach((u) => u());
  },

  subscribeMemberDirectory(uid: string, role: UserRole): Unsubscribe {
    if (!isFirebaseConfigured || !db || !auth?.currentUser || !uid) return () => undefined;
    if (role !== 'mentor' && role !== 'coordinator' && role !== 'admin') return () => undefined;

    if (role === 'coordinator' || role === 'admin') {
      const unsubs: Unsubscribe[] = [
        onSnapshot(
          collection(db, 'mentorshipCircles'),
          (snap) => {
            if (!snap.empty) {
              mockStore.circles = snap.docs.map((d) => normalizeDoc<Circle>(d.id, d.data()));
              mockStore.notifyExternalSubscribers();
            }
          },
          (err) => console.warn('Directory circles listener error:', err.message)
        ),
        onSnapshot(
          collection(db, 'memberProfiles'),
          (snap) => {
            snap.docs.forEach((d) => {
              const p = normalizeDoc<MemberProfile>(d.id, d.data());
              mockStore.memberProfiles[d.id] = { ...p, uid: p.uid || d.id };
            });
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Directory memberProfiles listener error:', err.message)
        ),
        onSnapshot(
          collection(db, 'circleMemberships'),
          (snap) => {
            mockStore.circleMemberships = snap.docs.map((d) =>
              normalizeDoc<CircleMembership>(d.id, d.data())
            );
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Directory circleMemberships listener error:', err.message)
        ),
        onSnapshot(
          collection(db, 'users'),
          (snap) => {
            const map: Record<string, AppUser> = {};
            snap.docs.forEach((d) => {
              const u = normalizeDoc<AppUser>(d.id, d.data());
              map[d.id] = { ...u, uid: u.uid || d.id };
            });
            const liveUser = mockStore.getLiveCurrentUser();
            if (auth?.currentUser?.uid && map[auth.currentUser.uid]) {
              mockStore.setCurrentUserRecord(map[auth.currentUser.uid]);
            } else if (liveUser && !map[liveUser.uid]) {
              map[liveUser.uid] = liveUser;
            }
            mockStore.users = map;
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Directory users listener error:', err.message)
        ),
      ];
      return () => unsubs.forEach((u) => u());
    }

    // Mentor role: strictly scoped to assigned circles only; never queries `users` collection.
    let profileSubs: Unsubscribe[] = [];
    let membershipSubs: Unsubscribe[] = [];
    let activeCircleKey = '';

    const clearMentorDirSubs = () => {
      profileSubs.forEach((u) => u());
      profileSubs = [];
      membershipSubs.forEach((u) => u());
      membershipSubs = [];
    };

    const syncMentorCircleDirectory = (circleIds: string[]) => {
      const normalized = Array.from(new Set(circleIds)).filter(Boolean).slice(0, 10);
      const nextKey = normalized.join(',');
      if (nextKey === activeCircleKey) return;
      activeCircleKey = nextKey;
      clearMentorDirSubs();
      if (normalized.length === 0 || !db) return;

      const membershipMap = new Map<string, CircleMembership>();

      normalized.forEach((cid) => {
        profileSubs.push(
          onSnapshot(
            query(collection(db!, 'memberProfiles'), where('circleId', '==', cid)),
            (snap) => {
              snap.docs.forEach((d) => {
                const p = normalizeDoc<MemberProfile>(d.id, d.data());
                mockStore.memberProfiles[d.id] = { ...p, uid: p.uid || d.id };
              });
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Mentor directory memberProfiles listener error:', err.message)
          )
        );

        membershipSubs.push(
          onSnapshot(
            query(collection(db!, 'circleMemberships'), where('circleId', '==', cid)),
            (snap) => {
              for (const [id, item] of membershipMap.entries()) {
                if (item.circleId === cid) membershipMap.delete(id);
              }
              snap.docs.forEach((d) => {
                membershipMap.set(d.id, normalizeDoc<CircleMembership>(d.id, d.data()));
              });
              mockStore.circleMemberships = Array.from(membershipMap.values());
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Mentor directory memberships listener error:', err.message)
          )
        );
      });
    };

    const initialAssigned = mockStore.circles
      .filter((c) => c.leadMentorId === uid || (c.coMentorIds && c.coMentorIds.includes(uid)))
      .map((c) => c.id);
    syncMentorCircleDirectory(initialAssigned);

    const unsubCircles = onSnapshot(
      collection(db, 'mentorshipCircles'),
      (snap) => {
        if (!snap.empty) {
          mockStore.circles = snap.docs.map((d) => normalizeDoc<Circle>(d.id, d.data()));
          const assigned = mockStore.circles
            .filter((c) => c.leadMentorId === uid || (c.coMentorIds && c.coMentorIds.includes(uid)))
            .map((c) => c.id);
          syncMentorCircleDirectory(assigned);
          mockStore.notifyExternalSubscribers();
        }
      },
      (err) => console.warn('Mentor directory circles listener error:', err.message)
    );

    return () => {
      unsubCircles();
      clearMentorDirSubs();
    };
  },

  async getLinkedBoysForGuardianAsync(guardianUid: string): Promise<AppUser[]> {
    const links = mockStore.guardianLinks.filter((l) => l.guardianId === guardianUid);
    if (!isFirebaseConfigured || !db || !auth?.currentUser || isDemoModeEnabled) {
      return links.map((l) => mockStore.users[l.boyId]).filter(Boolean);
    }

    const uniqueBoyIds = Array.from(new Set(links.map((l) => l.boyId)));
    const results = await Promise.all(
      uniqueBoyIds.map(async (boyId) => {
        try {
          const snap = await getDoc(doc(db!, 'users', boyId));
          if (snap.exists()) {
            const u = normalizeDoc<AppUser>(snap.id, snap.data());
            mockStore.users[boyId] = { ...u, uid: boyId };
            return mockStore.users[boyId];
          }
        } catch {
          // Guardian only has users/{boyId} get permission once link is verified
        }
        const link = links.find((l) => l.boyId === boyId);
        return {
          uid: boyId,
          email: '',
          fullName: link?.boyName || 'Linked Child',
          role: 'boy',
          status: 'pending_guardian_consent',
          ageCategory: 'child_5_17',
          createdAt: link?.createdAt || new Date().toISOString(),
          updatedAt: link?.updatedAt || new Date().toISOString(),
          createdBy: boyId,
        } as AppUser;
      })
    );
    return results;
  },

  // ------------------------------------------------------------------
  // Safeguarding Concern Reports & Cases
  // ------------------------------------------------------------------
  async submitConcernReport(
    report: Omit<ConcernReport, 'id' | 'createdAt' | 'updatedAt' | 'status'>
  ): Promise<ConcernReport> {
    const cloudRes = await tryCallable<typeof report, { reportId: string; refNumber: string }>(
      'submitConcernReport',
      report
    );
    if (cloudRes) {
      return mockStore.addConcernReport({ ...report, refNumber: cloudRes.refNumber });
    }
    if (isFirebaseConfigured && db) {
      const refNumber = report.refNumber || `BCA-SG-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const newRef = doc(collection(db, 'concernReports'));
      try {
        await setDoc(newRef, {
          ...stripUndefined(report as Record<string, unknown>),
          id: newRef.id,
          refNumber,
          status: 'new',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        const created = mockStore.addConcernReport({ ...report, refNumber });
        return { ...created, id: newRef.id, refNumber };
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `concernReports/${newRef.id}`);
      }
    }
    return mockStore.addConcernReport(report);
  },

  getConcernReports(): ConcernReport[] {
    return mockStore.concernReports;
  },

  getSafeguardingCases(): SafeguardingCase[] {
    return mockStore.safeguardingCases;
  },

  async promoteConcernToCase(reportId: string): Promise<SafeguardingCase> {
    const promoted = mockStore.promoteConcernToCase(reportId);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        const batch = writeBatch(db);
        const caseRef = doc(db, 'safeguardingCases', promoted.id);
        batch.set(caseRef, {
          ...stripUndefined(promoted as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.update(doc(db, 'concernReports', reportId), {
          status: 'investigating',
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `safeguardingCases/${promoted.id}`);
      }
    }
    return promoted;
  },

  async triageSafeguardingCase(
    caseId: string,
    status: SafeguardingCase['status'],
    triageNotes: string,
    assignedLeadName?: string,
    escalationChannel?: SafeguardingCase['escalationChannel'],
    escalationRef?: string
  ) {
    mockStore.triageSafeguardingCase(caseId, status, triageNotes, assignedLeadName, escalationChannel, escalationRef);
    const cloudRes = await tryCallable('triageSafeguardingCase', {
      caseId,
      status,
      triageNotes,
      assignedLeadName,
      escalationChannel,
      escalationRef,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'safeguardingCases', caseId), {
          status,
          triageNotes,
          ...(assignedLeadName ? { assignedLeadName } : {}),
          ...(escalationChannel ? { escalationChannel } : {}),
          ...(escalationRef ? { escalationRef } : {}),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `safeguardingCases/${caseId}`);
      }
    }
  },

  async addSafeguardingFollowUp(
    caseId: string,
    payload: { actionTaken: string; outcome: string; nextReviewDate?: string }
  ) {
    const entry = mockStore.addSafeguardingFollowUp(caseId, payload);
    const cloudRes = await tryCallable('addSafeguardingFollowUp', { caseId, ...payload });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'safeguardingCases', caseId), {
          followUps: arrayUnion(stripUndefined(entry as unknown as Record<string, unknown>)),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `safeguardingCases/${caseId}`);
      }
    }
    return entry;
  },

  async attachSafeguardingEvidence(caseId: string, attachment: AttachmentMeta) {
    mockStore.attachSafeguardingEvidence(caseId, attachment);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'safeguardingCases', caseId), {
          attachments: arrayUnion(attachment),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `safeguardingCases/${caseId}`);
      }
    }
  },

  logSafeguardingAccess(caseId: string, action: 'viewed_case' | 'exported_case' | 'escalated_case' = 'viewed_case') {
    tryCallable('logSafeguardingAccess', { caseId, action });
    const u = mockStore.getCurrentUser();
    mockStore.addAuditLog({
      action: `SAFEGUARDING_CASE_${action.toUpperCase()}`,
      performedBy: u.fullName,
      performedByRole: u.role,
      targetEntity: 'safeguardingCases',
      targetId: caseId,
      details: `Accessed confidential safeguarding case (${action})`,
    });
  },

  async updateConcernStatus(reportId: string, status: ConcernReport['status'], notes?: string) {
    mockStore.updateConcernStatus(reportId, status, notes);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'concernReports', reportId), {
          status,
          ...(notes ? { triageNotes: notes } : {}),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `concernReports/${reportId}`);
      }
    }
  },

  // ------------------------------------------------------------------
  // Programmes, Events, Learning Resources & CMS Content
  // ------------------------------------------------------------------
  getProgrammes(includeUnpublished = false): Programme[] {
    return includeUnpublished ? mockStore.programmes : mockStore.programmes.filter((p) => p.status === 'published');
  },

  getEvents(includeUnpublished = false): BcaEvent[] {
    return includeUnpublished ? mockStore.events : mockStore.events.filter((e) => e.status === 'published');
  },

  getLearningResources(includeUnpublished = false): LearningResource[] {
    return includeUnpublished
      ? mockStore.learningResources
      : mockStore.learningResources.filter((r) => r.status === 'published');
  },

  getAnnouncements(includeUnpublished = false): AnnouncementItem[] {
    return includeUnpublished
      ? mockStore.announcements
      : mockStore.announcements.filter((a) => a.status === 'published');
  },

  getCmsSettings(): CmsSettingsBundle {
    return mockStore.cmsSettings;
  },

  async updateCmsStatus(type: 'programme' | 'event' | 'announcement' | 'resource', id: string, status: CmsStatus) {
    mockStore.updateCmsStatus(type, id, status);
    const colMap = {
      programme: 'programmes',
      event: 'events',
      announcement: 'announcements',
      resource: 'learningResources',
    } as const;
    const cloudRes = await tryCallable('publishCmsContent', {
      collectionName: colMap[type],
      docId: id,
      status,
      payload: {},
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(
          doc(db, colMap[type], id),
          { status, updatedAt: serverTimestamp(), updatedBy: auth.currentUser.uid },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `${colMap[type]}/${id}`);
      }
    }
  },

  async updateCmsHeroSettings(patch: Partial<CmsSettingsBundle>) {
    mockStore.updateCmsHeroSettings(patch);
    const merged = mockStore.cmsSettings;
    const cloudRes = await tryCallable('publishCmsContent', {
      collectionName: 'systemSettings',
      docId: 'cms',
      status: merged.status,
      payload: { key: 'cms', payload: merged },
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(
          doc(db, 'systemSettings', 'cms'),
          {
            key: 'cms',
            status: merged.status,
            payload: merged,
            updatedAt: serverTimestamp(),
            updatedBy: auth.currentUser.uid,
          },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, 'systemSettings/cms');
      }
    }
  },

  async createProgramme(item: Omit<Programme, 'id'>): Promise<Programme> {
    const created = mockStore.addProgramme(item);
    const cloudRes = await tryCallable('publishCmsContent', {
      collectionName: 'programmes',
      docId: created.id,
      status: created.status,
      payload: created,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'programmes', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `programmes/${created.id}`);
      }
    }
    return created;
  },

  async createAnnouncement(item: Omit<AnnouncementItem, 'id'>): Promise<AnnouncementItem> {
    const created = mockStore.addAnnouncement(item);
    const cloudRes = await tryCallable('publishCmsContent', {
      collectionName: 'announcements',
      docId: created.id,
      status: created.status,
      payload: created,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'announcements', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `announcements/${created.id}`);
      }
    }
    return created;
  },

  async seedDefaultFirestoreData(): Promise<{ count: number }> {
    if (!isFirebaseConfigured || !db || !auth?.currentUser) {
      throw new Error('Must be signed in as Administrator to publish starter data to Firestore.');
    }
    const batch = writeBatch(db);
    let count = 0;

    batch.set(
      doc(db, 'systemSettings', 'cms'),
      {
        key: 'cms',
        status: mockStore.cmsSettings.status,
        payload: mockStore.cmsSettings,
        updatedAt: serverTimestamp(),
        updatedBy: auth.currentUser.uid,
      },
      { merge: true }
    );
    count += 1;

    for (const p of mockStore.programmes) {
      batch.set(
        doc(db, 'programmes', p.id),
        { ...stripUndefined(p as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const e of mockStore.events) {
      batch.set(
        doc(db, 'events', e.id),
        { ...stripUndefined(e as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const a of mockStore.announcements) {
      batch.set(
        doc(db, 'announcements', a.id),
        { ...stripUndefined(a as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const r of mockStore.learningResources) {
      batch.set(
        doc(db, 'learningResources', r.id),
        { ...stripUndefined(r as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const c of mockStore.circles) {
      batch.set(
        doc(db, 'mentorshipCircles', c.id),
        { ...stripUndefined(c as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const course of mockStore.courses) {
      batch.set(
        doc(db, 'courses', course.id),
        { ...stripUndefined(course as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const mod of mockStore.courseModules) {
      batch.set(
        doc(db, 'courseModules', mod.id),
        { ...stripUndefined(mod as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const lesson of mockStore.courseLessons) {
      batch.set(
        doc(db, 'courseLessons', lesson.id),
        { ...stripUndefined(lesson as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const assm of mockStore.assessments) {
      batch.set(
        doc(db, 'assessments', assm.id),
        { ...stripUndefined(assm as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const qItem of mockStore.assessmentQuestions) {
      batch.set(
        doc(db, 'assessmentQuestions', qItem.id),
        { ...stripUndefined(qItem as unknown as Record<string, unknown>), updatedAt: serverTimestamp() },
        { merge: true }
      );
      count += 1;
    }
    for (const mp of Object.values(mockStore.memberProfiles)) {
      batch.set(
        doc(db, 'memberProfiles', mp.uid),
        {
          ...stripUndefined(mp as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      count += 1;
    }
    for (const cm of mockStore.circleMemberships) {
      batch.set(
        doc(db, 'circleMemberships', cm.id),
        {
          ...stripUndefined(cm as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      count += 1;
    }

    try {
      await batch.commit();
      return { count };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'batch_seed_public_catalog');
    }
  },

  // ------------------------------------------------------------------
  // Circles, Memberships, Sessions & Attendance
  // ------------------------------------------------------------------
  getCircles(): Circle[] {
    return mockStore.circles;
  },

  getCircleMemberships(circleId?: string) {
    if (circleId) return mockStore.circleMemberships.filter((m) => m.circleId === circleId);
    return mockStore.circleMemberships;
  },

  getMemberDirectoryEntries(viewerUid: string, viewerRole: UserRole): MemberDirectoryEntry[] {
    return mockStore.getMemberDirectoryEntries(viewerUid, viewerRole);
  },

  async assignMemberToCircle(userId: string, circleId: string) {
    mockStore.assignMemberToCircle(userId, circleId);
    const cloudRes = await tryCallable('assignMemberToCircle', { userId, circleId });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      const user = mockStore.users[userId];
      const circle = mockStore.circles.find((c) => c.id === circleId);
      if (!user || !circle) return;
      try {
        const batch = writeBatch(db);
        batch.set(doc(db, 'circleMemberships', `${circleId}_${userId}`), {
          id: `${circleId}_${userId}`,
          circleId,
          userId,
          memberName: user.fullName,
          ageCategory: (user.calculatedAge || 16) < 18 ? 'child_5_17' : 'young_adult_18_35',
          leadMentorId: circle.leadMentorId,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.update(doc(db, 'users', userId), { circleId, updatedAt: serverTimestamp() });
        batch.update(doc(db, 'mentorshipCircles', circleId), {
          activeMembersCount: increment(1),
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `circleMemberships/${circleId}_${userId}`);
      }
    }
  },

  getSessions(circleId?: string): CircleSession[] {
    if (circleId) return mockStore.sessions.filter((s) => s.circleId === circleId);
    return mockStore.sessions;
  },

  async addCircleSession(sess: Omit<CircleSession, 'id' | 'completed'>) {
    const newSess = mockStore.addCircleSession(sess);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'sessions', newSess.id), {
          ...stripUndefined(newSess as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `sessions/${newSess.id}`);
      }
    }
    return newSess;
  },

  getAttendance(filters?: { circleId?: string; memberId?: string }): AttendanceRecord[] {
    return mockStore.attendance.filter((a) => {
      if (filters?.circleId && a.circleId !== filters.circleId) return false;
      if (filters?.memberId && a.memberId !== filters.memberId) return false;
      return true;
    });
  },

  async recordAttendance(rec: Omit<AttendanceRecord, 'id' | 'createdAt'>) {
    const saved = mockStore.recordAttendance(rec);
    const cloudRes = await tryCallable('recordAttendance', rec);
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'attendance', saved.id), {
          ...stripUndefined(saved as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `attendance/${saved.id}`);
      }
    }
    return saved;
  },

  getProgressReports(circleId?: string): MentorProgressReport[] {
    if (circleId) return mockStore.progressReports.filter((r) => r.circleId === circleId);
    return mockStore.progressReports;
  },

  async submitProgressReport(
    report: Omit<MentorProgressReport, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<MentorProgressReport> {
    const saved = mockStore.addProgressReport(report);
    const cloudRes = await tryCallable('submitProgressReport', report);
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'progressReports', saved.id), {
          ...stripUndefined({
            id: saved.id,
            circleId: saved.circleId,
            circleName: saved.circleName,
            mentorId: saved.mentorId,
            mentorName: saved.mentorName,
            reportingPeriod: saved.reportingPeriod,
            attendanceSummary: saved.attendanceSummary,
            keyMilestones: saved.keyMilestones,
            safeguardingObservations: saved.safeguardingObservations,
            supportNeeded: saved.supportNeeded || undefined,
          }),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `progressReports/${saved.id}`);
      }
    }
    return saved;
  },

  // ------------------------------------------------------------------
  // Goals & Supervised Circle Q&A
  // ------------------------------------------------------------------
  getGoals(userId: string): Goal[] {
    return mockStore.goals.filter((g) => g.userId === userId);
  },

  async addGoal(goal: Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>): Promise<Goal> {
    const created = mockStore.addGoal(goal);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'goals', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `goals/${created.id}`);
      }
    }
    return created;
  },

  async updateGoalProgress(goalId: string, progress: number) {
    mockStore.updateGoalProgress(goalId, progress);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      const clamped = Math.min(100, Math.max(0, progress));
      try {
        await updateDoc(doc(db, 'goals', goalId), {
          progress: clamped,
          completed: clamped === 100,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `goals/${goalId}`);
      }
    }
  },

  getQuestions(circleId?: string): Question[] {
    if (circleId) return mockStore.questions.filter((q) => q.circleId === circleId);
    return mockStore.questions;
  },

  async addQuestion(q: Omit<Question, 'id' | 'createdAt' | 'isModerated'>): Promise<Question> {
    const created = mockStore.addQuestion(q);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'questions', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `questions/${created.id}`);
      }
    }
    return created;
  },

  async replyToQuestion(questionId: string, reply: string, mentorName: string) {
    mockStore.replyToQuestion(questionId, reply, mentorName);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'questions', questionId), {
          mentorReply: reply,
          repliedByMentorName: mentorName,
          repliedAt: new Date().toISOString(),
          isModerated: true,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `questions/${questionId}`);
      }
    }
  },

  // ------------------------------------------------------------------
  // Guardian Links & Versioned Consent
  // ------------------------------------------------------------------
  getGuardianLinks(guardianUid?: string): GuardianLink[] {
    if (guardianUid) return mockStore.guardianLinks.filter((l) => l.guardianId === guardianUid);
    return mockStore.guardianLinks;
  },

  getConsentRecords(boyUid?: string): ConsentRecord[] {
    if (boyUid) return mockStore.consentRecords.filter((c) => c.boyId === boyUid);
    return mockStore.consentRecords;
  },

  async requestGuardianLink(
    guardianUid: string,
    boyIdentifier: string,
    relationship: GuardianLink['relationship'],
    verificationMethod: GuardianVerificationMethod = 'child_code_confirmation',
    authorityEvidence = 'Child verification code challenge pending'
  ) {
    const cloudRes = await tryCallable<
      {
        boyEmailOrUid: string;
        relationship: GuardianLink['relationship'];
        verificationMethod: GuardianVerificationMethod;
        authorityEvidence: string;
      },
      { linkId: string; verificationCode?: string; codeDispatched?: boolean; boyId: string }
    >('requestGuardianLink', {
      boyEmailOrUid: boyIdentifier,
      relationship,
      verificationMethod,
      authorityEvidence,
    });

    if (cloudRes) {
      if (isDemoModeEnabled) {
        return mockStore.requestGuardianLink(guardianUid, boyIdentifier, relationship, verificationMethod, authorityEvidence);
      }
      const link: GuardianLink = {
        id: cloudRes.linkId,
        guardianId: guardianUid,
        guardianName: mockStore.users[guardianUid]?.fullName || 'Guardian',
        boyId: cloudRes.boyId,
        boyName: 'Pending Verification',
        relationship,
        verificationCode: cloudRes.verificationCode || 'DISPATCHED_TO_CHILD',
        verificationMethod,
        authorityEvidence,
        status: 'pending_verification',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        createdBy: guardianUid,
      };
      mockStore.guardianLinks.unshift(link);
      mockStore.notifyExternalSubscribers();
      return link;
    }

    if (isDemoModeEnabled) {
      return mockStore.requestGuardianLink(guardianUid, boyIdentifier, relationship, verificationMethod, authorityEvidence);
    }

    // Live Firestore fallback when caller knows the boy UID directly
    if (isFirebaseConfigured && db && auth?.currentUser) {
      const cleanId = boyIdentifier.trim();
      if (!/^[A-Za-z0-9_-]{4,128}$/.test(cleanId) || cleanId.includes('@')) {
        throw new Error(
          'In live mode without Cloud Functions, enter the child member UID directly (copied from the Member Hub) to initiate verification.'
        );
      }
      const code = `BCA-${Math.floor(100000 + Math.random() * 900000)}`;
      const linkId = `${guardianUid}_${cleanId}`;
      const link: GuardianLink = {
        id: linkId,
        guardianId: guardianUid,
        guardianName: auth.currentUser.displayName || 'Guardian',
        boyId: cleanId,
        boyName: 'Child Member (Pending Verification)',
        relationship,
        verificationCode: code,
        verificationMethod,
        authorityEvidence,
        status: 'pending_verification',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        createdBy: guardianUid,
      };
      try {
        await setDoc(doc(db, 'guardianLinks', linkId), {
          ...stripUndefined(link as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        mockStore.guardianLinks.unshift(link);
        mockStore.notifyExternalSubscribers();
        return link;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `guardianLinks/${linkId}`);
      }
    }
    throw new Error('Unable to request guardian link.');
  },

  async verifyGuardianLink(linkId: string, code: string) {
    if (isDemoModeEnabled) {
      mockStore.verifyGuardianLink(linkId, code);
      return;
    }
    const cloudRes = await tryCallable('verifyGuardianLink', { linkId, verificationCode: code });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'guardianLinks', linkId), {
          status: 'verified',
          verificationCode: code.trim(),
          verifiedBy: auth.currentUser.displayName || auth.currentUser.uid,
          verifiedAt: new Date().toISOString(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `guardianLinks/${linkId}`);
      }
    }
  },

  async approveGuardianConsent(
    boyUid: string,
    guardianUid: string,
    verificationMethod: GuardianVerificationMethod = 'child_code_confirmation',
    authorityEvidence = 'Verified Guardian Link & Safeguarding Attestation'
  ) {
    if (isDemoModeEnabled) {
      mockStore.approveGuardianConsent(boyUid, guardianUid, '2026.1', verificationMethod, authorityEvidence);
      return;
    }
    const cloudRes = await tryCallable('submitGuardianConsent', {
      boyId: boyUid,
      consentVersion: '2026.1',
      method:
        verificationMethod === 'guardian_sms_otp'
          ? 'sms_otp'
          : verificationMethod === 'coordinator_id_check'
          ? 'coordinator_verified'
          : 'guardian_portal',
      verificationMethod,
      authorityEvidence,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      const consentId = `consent_${Date.now()}`;
      try {
        await setDoc(doc(db, 'consentRecords', consentId), {
          id: consentId,
          boyId: boyUid,
          guardianId: guardianUid,
          guardianName: auth.currentUser.displayName || 'Guardian',
          action: 'granted',
          consentVersion: '2026.1',
          method:
            verificationMethod === 'guardian_sms_otp'
              ? 'sms_otp'
              : verificationMethod === 'coordinator_id_check'
              ? 'coordinator_verified'
              : 'guardian_portal',
          verificationMethod,
          authorityEvidence: authorityEvidence.trim(),
          createdAt: serverTimestamp(),
          createdBy: guardianUid,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `consentRecords/${consentId}`);
      }
    }
  },

  async withdrawGuardianConsent(boyUid: string, guardianUid: string, reason: string) {
    if (isDemoModeEnabled) {
      mockStore.withdrawGuardianConsent(boyUid, guardianUid, reason);
      return;
    }
    const cloudRes = await tryCallable('withdrawGuardianConsent', { boyId: boyUid, reason });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      const consentId = `consent_${Date.now()}`;
      try {
        await setDoc(doc(db, 'consentRecords', consentId), {
          id: consentId,
          boyId: boyUid,
          guardianId: guardianUid,
          guardianName: auth.currentUser.displayName || 'Guardian',
          action: 'withdrawn',
          consentVersion: '2026.1',
          method: 'guardian_portal',
          verificationMethod: 'guardian_sms_otp',
          authorityEvidence: 'Verified Guardian Portal Session',
          reason,
          createdAt: serverTimestamp(),
          createdBy: guardianUid,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `consentRecords/${consentId}`);
      }
    }
  },

  verifyMembershipCard(cardOrToken: string): MembershipVerificationRecord | null {
    return mockStore.verifyMembershipCard(cardOrToken);
  },

  async verifyMembershipCardAsync(cardOrToken: string): Promise<MembershipVerificationRecord | null> {
    const clean = cardOrToken.trim().toUpperCase();
    if (!clean) return null;
    if (isFirebaseConfigured && db) {
      try {
        const snap = await getDoc(doc(db, 'membershipVerifications', clean));
        if (snap.exists()) {
          const rec = normalizeDoc<MembershipVerificationRecord>(snap.id, snap.data());
          const currentLiveUid = auth?.currentUser?.uid;
          const liveRole = mockStore.getLiveCurrentUser()?.role;
          const isAuthorizedForMinorName =
            !rec.isMinor ||
            liveRole === 'admin' ||
            liveRole === 'coordinator' ||
            (currentLiveUid && currentLiveUid === rec.uid);
          return isAuthorizedForMinorName
            ? rec
            : { ...rec, fullNamePrivate: rec.fullNameMasked };
        }
      } catch (err) {
        console.warn('Firestore card lookup fallback:', err);
      }
    }
    return isDemoModeEnabled ? mockStore.verifyMembershipCard(clean) : null;
  },

  getEventRegistrations(eventId?: string): EventRegistration[] {
    if (eventId) return mockStore.eventRegistrations.filter((r) => r.eventId === eventId);
    return mockStore.eventRegistrations;
  },

  async registerForEvent(
    eventId: string,
    payload: { userId?: string; attendeeName: string; attendeeEmail?: string; attendeeRole?: UserRole | 'guest'; district: string }
  ): Promise<EventRegistration> {
    const reg = mockStore.registerForEvent(eventId, payload);
    const cloudRes = await tryCallable('registerForEvent', {
      eventId,
      attendeeName: payload.attendeeName,
      attendeeEmail: payload.attendeeEmail,
      district: payload.district,
    });
    if (!cloudRes && isFirebaseConfigured && db) {
      try {
        await setDoc(doc(db, 'eventRegistrations', reg.id), {
          ...stripUndefined({
            id: reg.id,
            eventId: reg.eventId,
            userId: reg.userId || auth?.currentUser?.uid || null,
            attendeeName: reg.attendeeName,
            attendeeEmail: reg.attendeeEmail || null,
            attendeeRole: reg.attendeeRole,
            district: reg.district,
            confirmationCode: reg.confirmationCode,
            attendanceStatus: 'registered',
            registeredAt: reg.registeredAt,
          }),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `eventRegistrations/${reg.id}`);
      }
    }
    return reg;
  },

  async recordEventAttendance(registrationId: string, attendanceStatus: EventRegistration['attendanceStatus']) {
    mockStore.recordEventAttendance(registrationId, attendanceStatus);
    const cloudRes = await tryCallable('recordEventAttendance', { registrationId, attendanceStatus });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'eventRegistrations', registrationId), {
          attendanceStatus,
          markedBy: auth.currentUser.displayName || auth.currentUser.uid,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `eventRegistrations/${registrationId}`);
      }
    }
  },

  // ------------------------------------------------------------------
  // Membership, Mentor & Partner Applications
  // ------------------------------------------------------------------
  getMembershipApplications(): MembershipApplication[] {
    return mockStore.membershipApplications;
  },

  async submitMembershipApplication(
    app: Omit<MembershipApplication, 'id' | 'status' | 'createdAt' | 'updatedAt' | 'createdBy'>
  ) {
    const created = mockStore.addMembershipApplication(app);
    const cloudRes = await tryCallable('submitMembershipApplication', app);
    if (!cloudRes && isFirebaseConfigured && db) {
      try {
        await setDoc(doc(db, 'membershipApplications', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `membershipApplications/${created.id}`);
      }
    }
    return created;
  },

  async reviewMembershipApplication(appId: string, decision: 'approved' | 'rejected') {
    const targetApp = mockStore.membershipApplications.find((a) => a.id === appId);
    mockStore.reviewMembershipApplication(appId, decision);
    const cloudRes = await tryCallable('approveMembershipApplication', { applicationId: appId, decision });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'membershipApplications', appId), {
          status: decision,
          reviewedBy: auth.currentUser.uid,
          updatedAt: serverTimestamp(),
        });
        if (decision === 'approved' && targetApp?.applicantUid) {
          const nextStatus = targetApp.ageCategory === 'child_5_17' ? 'pending_guardian_consent' : 'active';
          await updateDoc(doc(db, 'users', targetApp.applicantUid), {
            status: nextStatus,
            updatedAt: serverTimestamp(),
          }).catch(() => undefined);
          await updateDoc(doc(db, 'memberProfiles', targetApp.applicantUid), {
            status: nextStatus,
            updatedAt: serverTimestamp(),
          }).catch(() => undefined);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `membershipApplications/${appId}`);
      }
    }
  },

  getMentorApplications(): MentorApplication[] {
    return mockStore.mentorApplications;
  },

  getMentorReferees(appId?: string) {
    if (appId) return mockStore.mentorReferees.filter((r) => r.applicationId === appId);
    return mockStore.mentorReferees;
  },

  async submitMentorApplication(
    app: Omit<MentorApplication, 'id' | 'status' | 'dbsSafeguardingCheck' | 'createdAt' | 'referee1' | 'referee2'> & {
      referee1Name: string;
      referee1Phone: string;
      referee2Name: string;
      referee2Phone: string;
    }
  ): Promise<MentorApplication> {
    const created = mockStore.addMentorApplication(app);
    const cloudRes = await tryCallable('submitMentorApplication', {
      fullName: app.fullName,
      email: app.email,
      phone: app.phone,
      district: app.district,
      occupation: app.occupation,
      motivation: app.motivation,
      availability: app.availability,
      referee1Name: app.referee1Name,
      referee1Phone: app.referee1Phone,
      referee2Name: app.referee2Name,
      referee2Phone: app.referee2Phone,
    });
    if (!cloudRes && isFirebaseConfigured && db) {
      try {
        const batch = writeBatch(db);
        batch.set(doc(db, 'mentorApplications', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        const refs = mockStore.mentorReferees.filter((r) => r.applicationId === created.id);
        for (const r of refs) {
          batch.set(doc(db, 'mentorReferees', r.id), {
            ...stripUndefined(r as unknown as Record<string, unknown>),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `mentorApplications/${created.id}`);
      }
    }
    return created;
  },

  async verifyReferee(appId: string, refereeIndex: 1 | 2, status: 'verified' | 'flagged') {
    mockStore.verifyReferee(appId, refereeIndex, status);
    const cloudRes = await tryCallable('verifyMentorReferee', {
      refereeId: `${appId}_ref${refereeIndex}`,
      status,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'mentorReferees', `${appId}_ref${refereeIndex}`), {
          status,
          verifiedBy: auth.currentUser.displayName || auth.currentUser.uid,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `mentorReferees/${appId}_ref${refereeIndex}`);
      }
    }
  },

  async vetMentor(appId: string, approved: boolean) {
    mockStore.vetMentor(appId, approved);
    const cloudRes = await tryCallable('approveMentorApplication', {
      applicationId: appId,
      decision: approved ? 'approved' : 'declined',
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'mentorApplications', appId), {
          status: approved ? 'approved' : 'declined',
          dbsSafeguardingCheck: approved ? 'cleared' : 'flagged',
          vettedBy: auth.currentUser.uid,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `mentorApplications/${appId}`);
      }
    }
  },

  getPartners(): PartnerOrganisation[] {
    return mockStore.partners;
  },

  getPartnerApplications(): PartnerApplication[] {
    return mockStore.partnerApplications;
  },

  async submitPartnerApplication(app: Omit<PartnerApplication, 'id' | 'status' | 'createdAt' | 'updatedAt'>) {
    const created = mockStore.submitPartnerProposal(app);
    const cloudRes = await tryCallable('submitPartnerApplication', app);
    if (!cloudRes && isFirebaseConfigured && db) {
      try {
        await setDoc(doc(db, 'partnerApplications', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `partnerApplications/${created.id}`);
      }
    }
    return created;
  },

  async reviewPartnerApplication(appId: string, decision: 'approved' | 'declined') {
    mockStore.reviewPartnerApplication(appId, decision);
    const cloudRes = await tryCallable('approvePartnerApplication', { applicationId: appId, decision });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'partnerApplications', appId), {
          status: decision,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `partnerApplications/${appId}`);
      }
    }
  },

  // ------------------------------------------------------------------
  // Contact Messages
  // ------------------------------------------------------------------
  getContactMessages(): ContactMessage[] {
    return mockStore.contactMessages;
  },

  async submitContactMessage(
    msg: Omit<ContactMessage, 'id' | 'status' | 'createdAt' | 'updatedAt'>
  ): Promise<ContactMessage> {
    const created = mockStore.addContactMessage(msg);
    const cloudRes = await tryCallable('submitContactMessage', msg);
    if (!cloudRes && isFirebaseConfigured && db) {
      try {
        await setDoc(doc(db, 'contactMessages', created.id), {
          id: created.id,
          fullName: created.fullName,
          email: created.email,
          phone: created.phone,
          subject: created.subject,
          message: created.message,
          status: 'new',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `contactMessages/${created.id}`);
      }
    }
    return created;
  },

  async updateContactMessageStatus(msgId: string, status: ContactMessage['status'], handledBy?: string) {
    mockStore.updateContactMessageStatus(msgId, status, handledBy);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'contactMessages', msgId), {
          status,
          ...(handledBy ? { handledBy } : {}),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `contactMessages/${msgId}`);
      }
    }
  },

  // ------------------------------------------------------------------
  // Admin, DPPA Data Protection & Notifications
  // ------------------------------------------------------------------
  async assignUserRole(
    targetUid: string,
    newRole: UserRole,
    safeguardingCleared?: boolean,
    instructorAuthorized?: boolean
  ) {
    mockStore.assignUserRole(targetUid, newRole, safeguardingCleared, instructorAuthorized);
    const cloudRes = await tryCallable('assignUserRole', {
      targetUid,
      newRole,
      safeguardingCleared,
      instructorAuthorized,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      const cleared = newRole === 'admin' ? true : Boolean(safeguardingCleared);
      const canInstruct =
        newRole === 'instructor' || newRole === 'learning_manager' || newRole === 'admin'
          ? true
          : Boolean(instructorAuthorized);
      try {
        await updateDoc(doc(db, 'users', targetUid), {
          role: newRole,
          safeguardingCleared: cleared,
          instructorAuthorized: canInstruct,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${targetUid}`);
      }
    }
  },

  async suspendUser(targetUid: string, suspend: boolean, reason: string) {
    mockStore.suspendUser(targetUid, suspend, reason);
    const cloudRes = await tryCallable('suspendUserAccount', { targetUid, suspend, reason });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'users', targetUid), {
          status: suspend ? 'suspended' : 'active',
          suspensionReason: suspend ? reason : null,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${targetUid}`);
      }
    }
  },

  getDppaRequests(): DppaRequest[] {
    return mockStore.dppaRequests;
  },

  async reviewDppaRequest(requestId: string, status: DppaRequest['status'], resolutionNotes?: string) {
    mockStore.reviewDppaRequest(requestId, status, resolutionNotes);
    const cloudRes = await tryCallable('reviewDppaRequest', { requestId, status, resolutionNotes });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'dataProtectionRequests', requestId), {
          status,
          reviewedBy: auth.currentUser.displayName || auth.currentUser.uid,
          reviewedAt: new Date().toISOString(),
          ...(resolutionNotes ? { resolutionNotes } : {}),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `dataProtectionRequests/${requestId}`);
      }
    }
  },

  exportMyData(userId: string) {
    tryCallable('exportUserData', { targetUid: userId });
    mockStore.addDppaRequest(userId, 'export', 'User downloaded DPPA personal record archive.');
    return {
      exportedAt: new Date().toISOString(),
      user: mockStore.users[userId] || null,
      memberProfile: mockStore.memberProfiles[userId] || null,
      goals: mockStore.goals.filter((g) => g.userId === userId),
      attendance: mockStore.attendance.filter((a) => a.memberId === userId),
      consentRecords: mockStore.consentRecords.filter((c) => c.boyId === userId || c.guardianId === userId),
    };
  },

  async requestDppaAction(userId: string, type: DppaRequest['type'], reason: string) {
    const req = mockStore.addDppaRequest(userId, type, reason);
    const cloudRes =
      type === 'deletion'
        ? await tryCallable('requestAccountDeletion', { targetUid: userId, reason })
        : null;
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'dataProtectionRequests', req.id), {
          id: req.id,
          userId,
          userName: req.userName,
          type,
          reason,
          status: 'pending',
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `dataProtectionRequests/${req.id}`);
      }
    }
    return req;
  },

  async subscribeNewsletter(email: string, district = 'Kampala'): Promise<void> {
    await tryCallable('subscribeNewsletter', { email, consentGiven: true, district });
    if (isFirebaseConfigured && db) {
      const subId = `sub_${Date.now()}`;
      try {
        await setDoc(doc(db, 'newsletterSubscribers', subId), {
          email: email.toLowerCase(),
          district,
          consentGiven: true,
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `newsletterSubscribers/${subId}`);
      }
    }
  },

  getNotifications(userId: string): AppNotification[] {
    return mockStore.notifications.filter((n) => n.userId === userId);
  },

  async markNotificationRead(notifId: string) {
    mockStore.markNotificationRead(notifId);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'notifications', notifId), { read: true });
      } catch (err) {
        console.warn('Notification read sync skipped:', err);
      }
    }
  },

  getAuditLogs(): AuditLogEntry[] {
    return mockStore.auditLogs;
  },

  // ------------------------------------------------------------------
  // BCA ONLINE SKILLING & DIGITAL LMS SUBSCRIPTIONS AND MUTATIONS
  // ------------------------------------------------------------------
  subscribeLmsData(uid?: string, role?: UserRole, instructorAuthorized?: boolean): Unsubscribe {
    if (!isFirebaseConfigured || !db) return () => undefined;
    const unsubs: Unsubscribe[] = [];
    const isManager = role === 'learning_manager' || role === 'admin';
    const isInstructorRole =
      role === 'instructor' || (role === 'mentor' && instructorAuthorized === true);

    if (isManager) {
      unsubs.push(
        onSnapshot(
          collection(db, 'courses'),
          (snap) => {
            if (!isDemoModeEnabled || !snap.empty) {
              mockStore.courses = snap.docs.map((d) => normalizeDoc<Course>(d.id, d.data()));
              mockStore.notifyExternalSubscribers();
            }
          },
          (err) => console.warn('Courses listener skipped:', err.message)
        )
      );
    } else if (isInstructorRole && uid) {
      const courseMap = new Map<string, Course>();
      const syncCourseMap = () => {
        mockStore.courses = Array.from(courseMap.values());
        mockStore.notifyExternalSubscribers();
      };
      const addCourseSnapshot = (docs: Array<{ id: string; data: () => Record<string, unknown> }>) => {
        docs.forEach((d) => {
          const c = normalizeDoc<Course>(d.id, d.data());
          courseMap.set(c.id, c);
        });
        if (!isDemoModeEnabled || docs.length > 0) {
          syncCourseMap();
        }
      };
      unsubs.push(
        onSnapshot(
          query(collection(db, 'courses'), where('status', '==', 'published')),
          (snap) => addCourseSnapshot(snap.docs),
          (err) => console.warn('Published courses listener skipped:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'courses'), where('instructorIds', 'array-contains', uid)),
          (snap) => addCourseSnapshot(snap.docs),
          (err) => console.warn('Assigned courses listener skipped:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'courses'), where('createdBy', '==', uid)),
          (snap) => addCourseSnapshot(snap.docs),
          (err) => console.warn('Created courses listener skipped:', err.message)
        )
      );
    } else {
      unsubs.push(
        onSnapshot(
          query(collection(db, 'courses'), where('status', '==', 'published')),
          (snap) => {
            if (!isDemoModeEnabled || !snap.empty) {
              mockStore.courses = snap.docs.map((d) => normalizeDoc<Course>(d.id, d.data()));
              mockStore.notifyExternalSubscribers();
            }
          },
          (err) => console.warn('Published courses listener skipped:', err.message)
        )
      );
    }

    unsubs.push(
      onSnapshot(
        query(collection(db, 'courseModules'), where('status', '==', 'published')),
        (snap) => {
          if (!isDemoModeEnabled || !snap.empty) {
            mockStore.courseModules = snap.docs.map((d) => normalizeDoc<CourseModule>(d.id, d.data()));
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('CourseModules listener skipped:', err.message)
      ),
      onSnapshot(
        doc(db, 'systemSettings', 'zoomIntegration'),
        (snap) => {
          if (snap.exists()) {
            const raw = snap.data() as Record<string, unknown>;
            const payload = (raw.payload || raw) as Record<string, unknown>;
            mockStore.zoomConfig = normalizeDoc<ZoomConfigStatus>(snap.id, {
              ...mockStore.zoomConfig,
              ...payload,
            });
            mockStore.notifyExternalSubscribers();
          }
        },
        (err) => console.warn('Zoom integration listener skipped:', err.message)
      )
    );

    if (uid && auth?.currentUser) {
      const enrollQuery = isManager
        ? collection(db, 'courseEnrollments')
        : query(collection(db, 'courseEnrollments'), where('userId', '==', uid));

      unsubs.push(
        onSnapshot(
          enrollQuery,
          (snap) => {
            mockStore.courseEnrollments = snap.docs.map((d) =>
              normalizeDoc<CourseEnrollment>(d.id, d.data())
            );
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Enrollments listener skipped:', err.message)
        ),
        onSnapshot(
          isManager
            ? collection(db, 'certificates')
            : query(collection(db, 'certificates'), where('userId', '==', uid)),
          (snap) => {
            mockStore.certificates = snap.docs.map((d) =>
              normalizeDoc<CourseCertificate>(d.id, d.data())
            );
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Certificates listener skipped:', err.message)
        ),
        onSnapshot(
          query(collection(db, 'learningNotifications'), where('userId', '==', uid)),
          (snap) => {
            mockStore.learningNotifications = snap.docs
              .map((d) => normalizeDoc<LearningNotification>(d.id, d.data()))
              .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('LearningNotifications listener skipped:', err.message)
        )
      );

      if (isManager || isInstructorRole) {
        unsubs.push(
          onSnapshot(
            isManager
              ? collection(db, 'instructorAssignments')
              : query(collection(db, 'instructorAssignments'), where('instructorUid', '==', uid)),
            (snap) => {
              mockStore.instructorAssignments = snap.docs.map((d) =>
                normalizeDoc<InstructorAssignment>(d.id, d.data())
              );
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('InstructorAssignments listener skipped:', err.message)
          )
        );
      }

      if (isManager) {
        unsubs.push(
          onSnapshot(
            collection(db, 'users'),
            (snap) => {
              const map: Record<string, AppUser> = { ...mockStore.users };
              snap.docs.forEach((d) => {
                const u = normalizeDoc<AppUser>(d.id, d.data());
                map[d.id] = { ...u, uid: u.uid || d.id };
              });
              if (auth?.currentUser?.uid && map[auth.currentUser.uid]) {
                mockStore.setCurrentUserRecord(map[auth.currentUser.uid]);
              }
              mockStore.users = map;
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('LMS manager users listener skipped:', err.message)
          ),
          onSnapshot(
            collection(db, 'courseSessions'),
            (snap) => {
              if (!isDemoModeEnabled || !snap.empty) {
                mockStore.courseSessions = snap.docs.map((d) => normalizeDoc<CourseSession>(d.id, d.data()));
                mockStore.notifyExternalSubscribers();
              }
            },
            (err) => console.warn('LMS manager sessions listener skipped:', err.message)
          )
        );
      }
    }

    return () => unsubs.forEach((u) => u());
  },

  subscribeCourseWorkspace(courseId: string, uid?: string, role?: UserRole): Unsubscribe {
    if (!isFirebaseConfigured || !db || !courseId) return () => undefined;
    const unsubs: Unsubscribe[] = [];
    const targetCourse = mockStore.courses.find((c) => c.id === courseId);
    const isManager = role === 'learning_manager' || role === 'admin';
    const isCourseInstructor =
      Boolean(uid) &&
      (role === 'instructor' || (role === 'mentor' && mockStore.getLiveCurrentUser()?.instructorAuthorized === true)) &&
      Boolean(
        targetCourse &&
          (targetCourse.createdBy === uid || targetCourse.instructorIds.includes(uid!))
      );
    const isStaff = isManager || isCourseInstructor;

    unsubs.push(
      onSnapshot(
        query(collection(db, 'courseModules'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.courseModules.filter((m) => m.courseId !== courseId);
          mockStore.courseModules = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<CourseModule>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace courseModules skipped:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'courseLessons'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.courseLessons.filter((l) => l.courseId !== courseId);
          mockStore.courseLessons = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<CourseLesson>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace courseLessons skipped:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'courseAssets'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.courseAssets.filter((a) => a.courseId !== courseId);
          mockStore.courseAssets = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<CourseAsset>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace courseAssets skipped:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'assessments'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.assessments.filter((a) => a.courseId !== courseId);
          mockStore.assessments = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<Assessment>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace assessments skipped:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'assessmentQuestions'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.assessmentQuestions.filter((q) => q.courseId !== courseId);
          mockStore.assessmentQuestions = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<AssessmentQuestion>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace questions skipped:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'courseSessions'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.courseSessions.filter((s) => s.courseId !== courseId);
          mockStore.courseSessions = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<CourseSession>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace courseSessions skipped:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'zoomMeetings'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.zoomMeetings.filter((m) => m.courseId !== courseId);
          mockStore.zoomMeetings = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<ZoomMeetingRecord>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace zoomMeetings skipped:', err.message)
      ),
      onSnapshot(
        query(collection(db, 'courseAnnouncements'), where('courseId', '==', courseId)),
        (snap) => {
          const others = mockStore.courseAnnouncements.filter((a) => a.courseId !== courseId);
          mockStore.courseAnnouncements = [
            ...others,
            ...snap.docs.map((d) => normalizeDoc<CourseAnnouncement>(d.id, d.data())),
          ];
          mockStore.notifyExternalSubscribers();
        },
        (err) => console.warn('Workspace announcements skipped:', err.message)
      )
    );

    if (uid && auth?.currentUser) {
      unsubs.push(
        onSnapshot(
          isStaff
            ? query(collection(db, 'lessonProgress'), where('courseId', '==', courseId))
            : query(
                collection(db, 'lessonProgress'),
                where('courseId', '==', courseId),
                where('userId', '==', uid)
              ),
          (snap) => {
            const others = mockStore.lessonProgress.filter((p) => p.courseId !== courseId);
            mockStore.lessonProgress = [
              ...others,
              ...snap.docs.map((d) => normalizeDoc<LessonProgress>(d.id, d.data())),
            ];
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Workspace lessonProgress skipped:', err.message)
        ),
        onSnapshot(
          isStaff
            ? query(collection(db, 'assessmentAttempts'), where('courseId', '==', courseId))
            : query(
                collection(db, 'assessmentAttempts'),
                where('courseId', '==', courseId),
                where('userId', '==', uid)
              ),
          (snap) => {
            const others = mockStore.assessmentAttempts.filter((a) => a.courseId !== courseId);
            mockStore.assessmentAttempts = [
              ...others,
              ...snap.docs.map((d) => normalizeDoc<AssessmentAttempt>(d.id, d.data())),
            ];
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Workspace attempts skipped:', err.message)
        ),
        onSnapshot(
          isStaff
            ? query(collection(db, 'assignmentSubmissions'), where('courseId', '==', courseId))
            : query(
                collection(db, 'assignmentSubmissions'),
                where('courseId', '==', courseId),
                where('userId', '==', uid)
              ),
          (snap) => {
            const others = mockStore.assignmentSubmissions.filter((s) => s.courseId !== courseId);
            mockStore.assignmentSubmissions = [
              ...others,
              ...snap.docs.map((d) => normalizeDoc<AssignmentSubmission>(d.id, d.data())),
            ];
            mockStore.notifyExternalSubscribers();
          },
          (err) => console.warn('Workspace submissions skipped:', err.message)
        )
      );

      // Strictly only subscribe to answer keys and attendance roster for staff — NEVER for learners
      if (isStaff) {
        unsubs.push(
          onSnapshot(
            query(collection(db, 'assessmentAnswerKeys'), where('courseId', '==', courseId)),
            (snap) => {
              const others = mockStore.assessmentAnswerKeys.filter((k) => k.courseId !== courseId);
              mockStore.assessmentAnswerKeys = [
                ...others,
                ...snap.docs.map((d) => normalizeDoc<AssessmentAnswerKey>(d.id, d.data())),
              ];
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Workspace answerKeys skipped:', err.message)
          ),
          onSnapshot(
            query(collection(db, 'sessionAttendance'), where('courseId', '==', courseId)),
            (snap) => {
              const others = mockStore.sessionAttendance.filter((s) => s.courseId !== courseId);
              mockStore.sessionAttendance = [
                ...others,
                ...snap.docs.map((d) => normalizeDoc<SessionAttendance>(d.id, d.data())),
              ];
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Workspace attendance skipped:', err.message)
          ),
          onSnapshot(
            query(collection(db, 'courseEnrollments'), where('courseId', '==', courseId)),
            (snap) => {
              const others = mockStore.courseEnrollments.filter((e) => e.courseId !== courseId);
              mockStore.courseEnrollments = [
                ...others,
                ...snap.docs.map((d) => normalizeDoc<CourseEnrollment>(d.id, d.data())),
              ];
              mockStore.notifyExternalSubscribers();
            },
            (err) => console.warn('Workspace enrollments skipped:', err.message)
          )
        );
      }
    }

    return () => unsubs.forEach((u) => u());
  },

  // --- Courses & Structure ---
  getCourses(includeNonPublished = false): Course[] {
    return includeNonPublished
      ? mockStore.courses
      : mockStore.courses.filter((c) => c.status === 'published');
  },

  getCourseCategories(): string[] {
    return mockStore.courseCategories;
  },

  getCourseModules(courseId?: string): CourseModule[] {
    const list = courseId
      ? mockStore.courseModules.filter((m) => m.courseId === courseId)
      : mockStore.courseModules;
    return [...list].sort((a, b) => a.orderIndex - b.orderIndex);
  },

  getCourseLessons(courseId?: string, moduleId?: string): CourseLesson[] {
    return mockStore.courseLessons
      .filter((l) => (!courseId || l.courseId === courseId) && (!moduleId || l.moduleId === moduleId))
      .sort((a, b) => a.orderIndex - b.orderIndex);
  },

  getCourseAssets(courseId?: string, moduleId?: string): CourseAsset[] {
    return mockStore.courseAssets.filter(
      (a) => (!courseId || a.courseId === courseId) && (!moduleId || a.moduleId === moduleId)
    );
  },

  getInstructorAssignments(uid?: string): InstructorAssignment[] {
    if (!uid) return mockStore.instructorAssignments;
    return mockStore.instructorAssignments.filter((a) => a.instructorUid === uid && a.status === 'active');
  },

  async saveCourseDraft(
    courseInput: Partial<Course> & { id?: string; title: string; category: string },
    actorUid: string
  ): Promise<Course> {
    const isNew = !courseInput.id || !mockStore.courses.some((c) => c.id === courseInput.id);
    const saved = mockStore.upsertCourseDraft(courseInput, actorUid);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      const { createdAt: _c, updatedAt: _u, ...rest } = saved as unknown as Record<string, unknown>;
      void _c;
      void _u;
      try {
        await setDoc(
          doc(db, 'courses', saved.id),
          {
            ...stripUndefined(rest),
            ...(isNew ? { createdAt: serverTimestamp() } : {}),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `courses/${saved.id}`);
      }
    }
    return saved;
  },

  async submitCourseForApproval(courseId: string, actorUid: string) {
    const existing = mockStore.courses.find((c) => c.id === courseId);
    if (!existing) throw new Error('Course not found.');
    mockStore.upsertCourseDraft({ ...existing, status: 'pending_approval' }, actorUid);
    const cloudRes = await tryCallable('submitCourseForApproval', { courseId });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'courses', courseId), {
          status: 'pending_approval',
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `courses/${courseId}`);
      }
    }
  },

  async reviewCoursePublication(
    courseId: string,
    status: Course['status'],
    actorUid: string,
    approvalNotes?: string
  ) {
    mockStore.reviewCoursePublication(courseId, status, actorUid, approvalNotes);
    const cloudRes = await tryCallable('reviewCoursePublication', {
      courseId,
      status,
      approvalNotes,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'courses', courseId), {
          status,
          approvedBy: auth.currentUser.displayName || actorUid,
          ...(approvalNotes ? { approvalNotes } : {}),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `courses/${courseId}`);
      }
    }
  },

  async assignCourseInstructor(
    courseId: string,
    instructorUid: string,
    actorUid: string,
    roleType: 'lead_instructor' | 'co_instructor' = 'lead_instructor',
    authorizeMentor = true
  ): Promise<InstructorAssignment> {
    const assignment = mockStore.assignInstructorToCourse(
      courseId,
      instructorUid,
      actorUid,
      roleType,
      authorizeMentor
    );
    const cloudRes = await tryCallable('assignCourseInstructor', {
      courseId,
      instructorUid,
      roleType,
      authorizeMentorForInstruction: authorizeMentor,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'instructorAssignments', assignment.id), {
          ...stripUndefined(assignment as unknown as Record<string, unknown>),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `instructorAssignments/${assignment.id}`);
      }
    }
    return assignment;
  },

  async saveCourseModule(
    input: Omit<CourseModule, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<CourseModule> {
    const isNew = !input.id || !mockStore.courseModules.some((m) => m.id === input.id);
    const saved = mockStore.upsertCourseModule(input);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      const { createdAt: _c, updatedAt: _u, ...rest } = saved as unknown as Record<string, unknown>;
      void _c;
      void _u;
      try {
        await setDoc(
          doc(db, 'courseModules', saved.id),
          {
            ...stripUndefined(rest),
            ...(isNew ? { createdAt: serverTimestamp() } : {}),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `courseModules/${saved.id}`);
      }
    }
    return saved;
  },

  async saveCourseLesson(
    input: Omit<CourseLesson, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<CourseLesson> {
    const isNew = !input.id || !mockStore.courseLessons.some((l) => l.id === input.id);
    const saved = mockStore.upsertCourseLesson(input);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      const { createdAt: _c, updatedAt: _u, ...rest } = saved as unknown as Record<string, unknown>;
      void _c;
      void _u;
      try {
        await setDoc(
          doc(db, 'courseLessons', saved.id),
          {
            ...stripUndefined(rest),
            ...(isNew ? { createdAt: serverTimestamp() } : {}),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `courseLessons/${saved.id}`);
      }
    }
    return saved;
  },

  async saveCourseAsset(
    asset: Omit<CourseAsset, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<CourseAsset> {
    const saved = mockStore.addCourseAsset(asset);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'courseAssets', saved.id), {
          ...stripUndefined(saved as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `courseAssets/${saved.id}`);
      }
    }
    return saved;
  },

  async removeCourseAsset(assetId: string) {
    mockStore.deleteCourseAsset(assetId);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await deleteDoc(doc(db, 'courseAssets', assetId));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `courseAssets/${assetId}`);
      }
    }
  },

  async getAuthorizedMediaUrl(assetId: string): Promise<{ url: string | null; mimeType: string; storagePath: string }> {
    const asset = mockStore.courseAssets.find((a) => a.id === assetId);
    const cloudRes = await tryCallable<
      { assetId: string },
      { url: string | null; mimeType: string; storagePath: string }
    >('getAuthorizedMediaUrl', { assetId });
    if (cloudRes) return cloudRes;
    return {
      url: asset?.previewDataUrl || null,
      mimeType: asset?.mimeType || 'application/octet-stream',
      storagePath: asset?.storagePath || '',
    };
  },

  // --- Enrolment & Lesson Progress ---
  getEnrollments(filters?: { courseId?: string; userId?: string }): CourseEnrollment[] {
    return mockStore.courseEnrollments.filter((e) => {
      if (filters?.courseId && e.courseId !== filters.courseId) return false;
      if (filters?.userId && e.userId !== filters.userId) return false;
      return true;
    });
  },

  async enrollInCourse(courseId: string, userId: string): Promise<CourseEnrollment> {
    const enroll = mockStore.enrollInCourse(courseId, userId);
    const cloudRes = await tryCallable<{ courseId: string }, { status: CourseEnrollment['status'] }>(
      'applyOrEnrollCourse',
      { courseId }
    );
    if (cloudRes) {
      enroll.status = cloudRes.status;
    } else if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'courseEnrollments', enroll.id), {
          ...stripUndefined(enroll as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `courseEnrollments/${enroll.id}`);
      }
    }
    return enroll;
  },

  async reviewCourseEnrollment(
    enrollmentId: string,
    decision: 'approved' | 'rejected',
    reason?: string
  ) {
    mockStore.reviewCourseEnrollment(enrollmentId, decision, reason);
    const cloudRes = await tryCallable('reviewCourseEnrollment', { enrollmentId, decision, reason });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'courseEnrollments', enrollmentId), {
          status: decision === 'approved' ? 'enrolled' : 'rejected',
          ...(reason ? { rejectionReason: reason } : {}),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `courseEnrollments/${enrollmentId}`);
      }
    }
  },

  getLessonProgress(courseId: string, userId: string): LessonProgress[] {
    return mockStore.lessonProgress.filter((p) => p.courseId === courseId && p.userId === userId);
  },

  async saveLessonProgress(params: {
    courseId: string;
    moduleId: string;
    lessonId: string;
    userId: string;
    completed?: boolean;
    lastPositionSeconds?: number;
    watchedSecondsDelta?: number;
    playbackSpeed?: number;
  }): Promise<LessonProgress> {
    const rec = mockStore.recordLessonProgress(params);
    if (!isDemoModeEnabled && isFirebaseConfigured && db && auth?.currentUser) {
      const cloudRes = await tryCallable<typeof params, { progressPercent: number; completedCount: number; totalCount: number }>(
        'saveLessonProgress',
        params
      );
      if (cloudRes) {
        const enrollment = mockStore.courseEnrollments.find(
          (e) => e.courseId === params.courseId && e.userId === params.userId
        );
        if (enrollment) {
          enrollment.progressPercent = cloudRes.progressPercent;
          enrollment.completedLessonsCount = cloudRes.completedCount;
          enrollment.totalLessonsCount = cloudRes.totalCount;
          mockStore.notifyExternalSubscribers();
        }
        return rec;
      }

      try {
        await setDoc(
          doc(db, 'lessonProgress', rec.id),
          {
            ...stripUndefined(rec as unknown as Record<string, unknown>),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
        const updatedEnrollment = mockStore.courseEnrollments.find(
          (e) => e.courseId === params.courseId && e.userId === params.userId
        );
        if (updatedEnrollment) {
          await updateDoc(doc(db, 'courseEnrollments', updatedEnrollment.id), {
            learningMinutes: updatedEnrollment.learningMinutes,
            updatedAt: serverTimestamp(),
          }).catch(() => undefined);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `lessonProgress/${rec.id}`);
      }
    }
    return rec;
  },

  // --- Assessments, Questions, Attempts & Assignments ---
  getAssessments(courseId?: string): Assessment[] {
    return courseId
      ? mockStore.assessments.filter((a) => a.courseId === courseId)
      : mockStore.assessments;
  },

  getAssessmentQuestions(assessmentId: string): AssessmentQuestion[] {
    return mockStore.assessmentQuestions
      .filter((q) => q.assessmentId === assessmentId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
  },

  getAssessmentAnswerKeys(assessmentId: string): AssessmentAnswerKey[] {
    return mockStore.assessmentAnswerKeys.filter((k) => k.assessmentId === assessmentId);
  },

  async saveAssessment(
    input: Omit<Assessment, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<Assessment> {
    const isNew = !input.id || !mockStore.assessments.some((a) => a.id === input.id);
    const saved = mockStore.upsertAssessment(input);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      const { createdAt: _c, updatedAt: _u, ...rest } = saved as unknown as Record<string, unknown>;
      void _c;
      void _u;
      try {
        await setDoc(
          doc(db, 'assessments', saved.id),
          {
            ...stripUndefined(rest),
            ...(isNew ? { createdAt: serverTimestamp() } : {}),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `assessments/${saved.id}`);
      }
    }
    return saved;
  },

  async saveAssessmentQuestion(params: {
    assessmentId: string;
    courseId: string;
    orderIndex: number;
    questionType: AssessmentQuestion['questionType'];
    prompt: string;
    options?: string[];
    points: number;
    correctOptionIndex?: number;
    correctBoolean?: boolean;
    expectedKeywords?: string[];
    explanation?: string;
    createdBy: string;
  }): Promise<AssessmentQuestion> {
    const saved = mockStore.upsertAssessmentQuestion(params);
    await tryCallable('upsertAssessmentQuestion', {
      questionId: saved.id,
      assessmentId: params.assessmentId,
      courseId: params.courseId,
      orderIndex: params.orderIndex,
      questionType: params.questionType,
      prompt: params.prompt,
      options: params.options,
      points: params.points,
      correctOptionIndex: params.correctOptionIndex,
      correctBoolean: params.correctBoolean,
      expectedKeywords: params.expectedKeywords,
      explanation: params.explanation,
    });
    return saved;
  },

  getAssessmentAttempts(filters?: { assessmentId?: string; courseId?: string; userId?: string }): AssessmentAttempt[] {
    return mockStore.assessmentAttempts.filter((a) => {
      if (filters?.assessmentId && a.assessmentId !== filters.assessmentId) return false;
      if (filters?.courseId && a.courseId !== filters.courseId) return false;
      if (filters?.userId && a.userId !== filters.userId) return false;
      return true;
    });
  },

  async submitAssessmentAttempt(
    assessmentId: string,
    courseId: string,
    userId: string,
    answers: Record<string, string | number | boolean>
  ): Promise<AssessmentAttempt> {
    const attempt = mockStore.submitAssessmentAttempt(assessmentId, courseId, userId, answers);
    const cloudRes = await tryCallable<
      { assessmentId: string; courseId: string; answers: Record<string, string | number | boolean> },
      { attemptId: string; scorePercent: number; earnedPoints: number; totalPoints: number; passed: boolean }
    >('submitAssessmentAttempt', { assessmentId, courseId, answers });
    if (cloudRes) {
      attempt.scorePercent = cloudRes.scorePercent;
      attempt.earnedPoints = cloudRes.earnedPoints;
      attempt.totalPoints = cloudRes.totalPoints;
      attempt.passed = cloudRes.passed;
    } else if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'assessmentAttempts', attempt.id), {
          ...stripUndefined(attempt as unknown as Record<string, unknown>),
          submittedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `assessmentAttempts/${attempt.id}`);
      }
    }
    return attempt;
  },

  getAssignmentSubmissions(filters?: { courseId?: string; assessmentId?: string; userId?: string }): AssignmentSubmission[] {
    return mockStore.assignmentSubmissions.filter((s) => {
      if (filters?.courseId && s.courseId !== filters.courseId) return false;
      if (filters?.assessmentId && s.assessmentId !== filters.assessmentId) return false;
      if (filters?.userId && s.userId !== filters.userId) return false;
      return true;
    });
  },

  async submitAssignmentWork(params: {
    assessmentId: string;
    courseId: string;
    userId: string;
    submissionText: string;
    fileAssetPath?: string;
    fileName?: string;
  }): Promise<AssignmentSubmission> {
    const sub = mockStore.submitAssignmentWork(params);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'assignmentSubmissions', sub.id), {
          ...stripUndefined(sub as unknown as Record<string, unknown>),
          submittedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `assignmentSubmissions/${sub.id}`);
      }
    }
    return sub;
  },

  async gradeAssignmentSubmission(
    submissionId: string,
    scorePercent: number,
    feedback: string,
    graderName: string,
    requestResubmit = false
  ) {
    mockStore.gradeAssignmentSubmission(submissionId, scorePercent, feedback, graderName, requestResubmit);
    const cloudRes = await tryCallable('gradeAssignmentSubmission', {
      submissionId,
      scorePercent,
      instructorFeedback: feedback,
      requestResubmit,
    });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'assignmentSubmissions', submissionId), {
          status: requestResubmit ? 'resubmit_requested' : 'graded',
          scorePercent,
          instructorFeedback: feedback,
          gradedBy: graderName,
          gradedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `assignmentSubmissions/${submissionId}`);
      }
    }
  },

  // --- Zoom Integration, Live Sessions & Attendance ---
  getZoomConfig(): ZoomConfigStatus {
    return mockStore.zoomConfig;
  },

  async connectZoomConfiguration(hostUserIdOrEmail: string, actorName: string): Promise<ZoomConfigStatus> {
    const updated = mockStore.updateZoomConfiguration(hostUserIdOrEmail, actorName);
    const cloudRes = await tryCallable<
      { hostUserIdOrEmail: string; defaultTimezone: 'Africa/Kampala'; minorSafeguardingLock: boolean },
      ZoomConfigStatus
    >('connectZoomConfiguration', {
      hostUserIdOrEmail,
      defaultTimezone: 'Africa/Kampala',
      minorSafeguardingLock: true,
    });
    if (cloudRes) {
      mockStore.zoomConfig = cloudRes;
      mockStore.notifyExternalSubscribers();
      return cloudRes;
    }
    return updated;
  },

  async testZoomConnection(): Promise<ZoomConfigStatus> {
    const cloudRes = await tryCallable<Record<string, never>, ZoomConfigStatus>('testZoomConnection', {});
    if (cloudRes) {
      mockStore.zoomConfig = cloudRes;
      mockStore.notifyExternalSubscribers();
      return cloudRes;
    }
    return mockStore.testZoomConnectionOfflineHonest();
  },

  getCourseSessions(courseId?: string): CourseSession[] {
    const list = courseId
      ? mockStore.courseSessions.filter((s) => s.courseId === courseId)
      : mockStore.courseSessions;
    return [...list].sort((a, b) => new Date(a.startsAtIso).getTime() - new Date(b.startsAtIso).getTime());
  },

  getZoomMeetings(courseId?: string): ZoomMeetingRecord[] {
    return courseId
      ? mockStore.zoomMeetings.filter((m) => m.courseId === courseId)
      : mockStore.zoomMeetings;
  },

  async scheduleLiveSession(params: {
    courseId: string;
    moduleId?: string;
    title: string;
    description: string;
    instructorUid: string;
    scheduledDate: string;
    startTimeKampala: string;
    durationMinutes: number;
    isRecurring?: boolean;
    manualJoinUrl?: string;
    manualPasscode?: string;
  }): Promise<CourseSession> {
    if (isFirebaseConfigured && functions && auth?.currentUser) {
      try {
        const fn = httpsCallable<typeof params, { sessionId: string; zoomMeetingId: string; startsAtIso: string }>(
          functions,
          'createZoomMeeting'
        );
        const res = await fn(params);
        const session = mockStore.scheduleCourseSession({
          ...params,
          manualJoinUrl: params.manualJoinUrl || `https://zoom.us/j/${res.data.zoomMeetingId}`,
        });
        session.id = res.data.sessionId;
        mockStore.notifyExternalSubscribers();
        return session;
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (code.includes('failed-precondition') || code.includes('permission-denied') || code.includes('unavailable')) {
          throw err;
        }
        console.warn('createZoomMeeting fallback to local/Firestore mode:', err);
      }
    }
    return mockStore.scheduleCourseSession(params);
  },

  async updateLiveSession(
    sessionId: string,
    patch: { title?: string; scheduledDate?: string; startTimeKampala?: string; durationMinutes?: number }
  ) {
    const session = mockStore.courseSessions.find((s) => s.id === sessionId);
    if (!session) throw new Error('Live session not found.');
    const nextDate = patch.scheduledDate || session.scheduledDate;
    const nextTime = patch.startTimeKampala || session.startTimeKampala;
    const utcDate = new Date(`${nextDate}T${nextTime}:00+03:00`);
    if (Number.isNaN(utcDate.getTime())) throw new Error('Invalid date or Kampala time.');

    Object.assign(session, {
      ...(patch.title ? { title: patch.title } : {}),
      scheduledDate: nextDate,
      startTimeKampala: nextTime,
      startsAtIso: utcDate.toISOString(),
      ...(patch.durationMinutes ? { durationMinutes: patch.durationMinutes } : {}),
      updatedAt: new Date().toISOString(),
    });
    mockStore.notifyExternalSubscribers();

    const cloudRes = await tryCallable('updateZoomMeeting', { sessionId, ...patch });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'courseSessions', sessionId), {
          title: session.title,
          scheduledDate: session.scheduledDate,
          startTimeKampala: session.startTimeKampala,
          startsAtIso: session.startsAtIso,
          durationMinutes: session.durationMinutes,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `courseSessions/${sessionId}`);
      }
    }
  },

  async cancelLiveSession(sessionId: string, reason?: string) {
    mockStore.cancelCourseSession(sessionId);
    const cloudRes = await tryCallable('cancelZoomMeeting', { sessionId, reason });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'courseSessions', sessionId), {
          status: 'cancelled',
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `courseSessions/${sessionId}`);
      }
    }
  },

  async getAuthorizedMeetingAccess(sessionId: string, callerUid: string): Promise<AuthorizedMeetingAccess> {
    if (isFirebaseConfigured && functions && auth?.currentUser) {
      try {
        const fn = httpsCallable<{ sessionId: string }, AuthorizedMeetingAccess>(
          functions,
          'getAuthorizedMeetingDetails'
        );
        const res = await fn({ sessionId });
        return res.data;
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (code.includes('permission-denied') || code.includes('failed-precondition')) {
          throw err;
        }
      }
    }
    return mockStore.getAuthorizedMeetingAccess(sessionId, callerUid);
  },

  async syncLiveSessionStatus(sessionId: string): Promise<{ status: CourseSession['status'] }> {
    const cloudRes = await tryCallable<{ sessionId: string }, { ok: boolean; status: CourseSession['status'] }>(
      'syncMeetingStatus',
      { sessionId }
    );
    if (cloudRes) {
      const s = mockStore.courseSessions.find((item) => item.id === sessionId);
      if (s) {
        s.status = cloudRes.status;
        mockStore.notifyExternalSubscribers();
      }
      return { status: cloudRes.status };
    }
    const existing = mockStore.courseSessions.find((item) => item.id === sessionId);
    return { status: existing?.status || 'scheduled' };
  },

  getSessionAttendance(sessionId?: string, courseId?: string): SessionAttendance[] {
    return mockStore.sessionAttendance.filter(
      (a) => (!sessionId || a.sessionId === sessionId) && (!courseId || a.courseId === courseId)
    );
  },

  async recordSessionAttendance(params: {
    sessionId: string;
    courseId: string;
    userId: string;
    learnerName: string;
    status: SessionAttendance['status'];
    markedBy: string;
    markedByName: string;
  }) {
    mockStore.recordSessionAttendance(params);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      const id = `${params.sessionId}_${params.userId}`;
      try {
        await setDoc(
          doc(db, 'sessionAttendance', id),
          { ...params, id, recordedAt: serverTimestamp() },
          { merge: true }
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `sessionAttendance/${id}`);
      }
    }
  },

  async dispatchLiveClassReminders(sessionId: string, leadTime: '24h' | '1h' | 'immediate' = '1h'): Promise<number> {
    const cloudRes = await tryCallable<{ sessionId: string; leadTime: string }, { notifiedCount: number }>(
      'dispatchLiveClassReminders',
      { sessionId, leadTime }
    );
    if (cloudRes) return cloudRes.notifiedCount;
    const session = mockStore.courseSessions.find((s) => s.id === sessionId);
    if (!session) return 0;
    const enrolled = mockStore.courseEnrollments.filter(
      (e) => e.courseId === session.courseId && ['enrolled', 'approved'].includes(e.status)
    );
    enrolled.forEach((e) => {
      mockStore.learningNotifications.unshift({
        id: `rem_${session.id}_${leadTime}_${e.userId}`,
        userId: e.userId,
        courseId: session.courseId,
        sessionId: session.id,
        title: `Live Class Reminder (${leadTime})`,
        message: `${session.title} starts ${session.scheduledDate} at ${session.startTimeKampala} (Kampala EAT).`,
        category: 'live_class_reminder',
        reminderLeadTime: leadTime,
        read: false,
        createdAt: new Date().toISOString(),
      });
    });
    mockStore.notifyExternalSubscribers();
    return enrolled.length;
  },

  // --- Announcements, Certificates & Learning Notifications ---
  getCourseAnnouncements(courseId?: string): CourseAnnouncement[] {
    return courseId
      ? mockStore.courseAnnouncements.filter((a) => a.courseId === courseId)
      : mockStore.courseAnnouncements;
  },

  async publishCourseAnnouncement(ann: Omit<CourseAnnouncement, 'id' | 'createdAt'>): Promise<CourseAnnouncement> {
    const created = mockStore.addCourseAnnouncement(ann);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await setDoc(doc(db, 'courseAnnouncements', created.id), {
          ...stripUndefined(created as unknown as Record<string, unknown>),
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `courseAnnouncements/${created.id}`);
      }
    }
    return created;
  },

  getCertificates(userId?: string): CourseCertificate[] {
    return userId
      ? mockStore.certificates.filter((c) => c.userId === userId)
      : mockStore.certificates;
  },

  async issueCourseCertificate(
    courseId: string,
    userId: string,
    signatoryManager?: string
  ): Promise<CourseCertificate> {
    const cert = mockStore.issueCertificate(courseId, userId, signatoryManager);
    const cloudRes = await tryCallable<
      { courseId: string; userId: string },
      { certificateNumber: string; qrToken: string }
    >('issueCourseCertificate', { courseId, userId });
    if (cloudRes) {
      cert.certificateNumber = cloudRes.certificateNumber;
      cert.qrToken = cloudRes.qrToken;
    }
    return cert;
  },

  async revokeCourseCertificate(certificateId: string, reason: string, actorName: string) {
    mockStore.revokeCertificate(certificateId, reason, actorName);
    const cloudRes = await tryCallable('revokeCourseCertificate', { certificateId, reason });
    if (!cloudRes && isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'certificates', certificateId), {
          status: 'revoked',
          revokedReason: reason,
          revokedBy: actorName,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `certificates/${certificateId}`);
      }
    }
  },

  async verifyCertificateAsync(certNumber: string): Promise<CertificateVerificationRecord | null> {
    const clean = certNumber.trim().toUpperCase();
    if (!clean) return null;
    if (isFirebaseConfigured && db) {
      try {
        const snap = await getDoc(doc(db, 'certificateVerifications', clean));
        if (snap.exists()) {
          return normalizeDoc<CertificateVerificationRecord>(snap.id, snap.data());
        }
      } catch (err) {
        console.warn('Firestore certificate lookup fallback:', err);
      }
    }
    return isDemoModeEnabled ? mockStore.verifyCertificate(clean) : null;
  },

  getLearningNotifications(userId: string): LearningNotification[] {
    return mockStore.learningNotifications.filter((n) => n.userId === userId);
  },

  async markLearningNotificationRead(notifId: string) {
    mockStore.markLearningNotificationRead(notifId);
    if (isFirebaseConfigured && db && auth?.currentUser) {
      try {
        await updateDoc(doc(db, 'learningNotifications', notifId), { read: true });
      } catch (err) {
        console.warn('Learning notification read sync skipped:', err);
      }
    }
  },
};

export async function runOneShotHealthQuery(): Promise<number> {
  if (!isFirebaseConfigured || !db) return 0;
  try {
    const snap = await getDocs(query(collection(db, 'programmes'), where('status', '==', 'published')));
    return snap.size;
  } catch {
    return 0;
  }
}
