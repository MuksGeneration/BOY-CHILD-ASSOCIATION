"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.issueCourseCertificate = exports.gradeAssignmentSubmission = exports.submitAssessmentAttempt = exports.upsertAssessmentQuestion = exports.getAuthorizedMediaUrl = exports.reviewCourseEnrollment = exports.applyOrEnrollCourse = exports.assignCourseInstructor = exports.reviewCoursePublication = exports.submitCourseForApproval = exports.processZoomWebhook = exports.syncMeetingStatus = exports.listCourseMeetings = exports.getAuthorizedMeetingDetails = exports.cancelZoomMeeting = exports.updateZoomMeeting = exports.createZoomMeeting = exports.testZoomConnection = exports.connectZoomConfiguration = exports.saveLessonProgress = exports.purgeExpiredRetentionRecords = exports.reviewDppaRequest = exports.submitProgressReport = exports.submitContactMessage = exports.recordEventAttendance = exports.registerForEvent = exports.addSafeguardingFollowUp = exports.logSafeguardingAccess = exports.sendNotification = exports.subscribeNewsletter = exports.requestAccountDeletion = exports.exportUserData = exports.suspendUserAccount = exports.assignUserRole = exports.publishCmsContent = exports.triageSafeguardingCase = exports.submitConcernReport = exports.recordAttendance = exports.assignMemberToCircle = exports.approvePartnerApplication = exports.submitPartnerApplication = exports.approveMentorApplication = exports.verifyMentorReferee = exports.submitMentorApplication = exports.withdrawGuardianConsent = exports.submitGuardianConsent = exports.verifyGuardianLink = exports.requestGuardianLink = exports.approveMembershipApplication = exports.submitMembershipApplication = void 0;
exports.ensureUserProfile = exports.dispatchLiveClassReminders = exports.revokeCourseCertificate = void 0;
const app_1 = require("firebase-admin/app");
const auth_1 = require("firebase-admin/auth");
const firestore_1 = require("firebase-admin/firestore");
const storage_1 = require("firebase-admin/storage");
const https_1 = require("firebase-functions/v2/https");
const params_1 = require("firebase-functions/params");
const crypto_1 = require("crypto");
const zod_1 = require("zod");
(0, app_1.initializeApp)();
const DATABASE_ID = 'ai-studio-boychildassociat-e2cf5f8e-ec8b-4c04-89e0-7eec41b5c3d0';
const db = (0, firestore_1.getFirestore)(DATABASE_ID);
const adminAuth = (0, auth_1.getAuth)();
const ZOOM_ACCOUNT_ID = (0, params_1.defineSecret)('ZOOM_ACCOUNT_ID');
const ZOOM_CLIENT_ID = (0, params_1.defineSecret)('ZOOM_CLIENT_ID');
const ZOOM_CLIENT_SECRET = (0, params_1.defineSecret)('ZOOM_CLIENT_SECRET');
const ZOOM_WEBHOOK_SECRET_TOKEN = (0, params_1.defineSecret)('ZOOM_WEBHOOK_SECRET_TOKEN');
const sanitize = (val) => val.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const ugandaPhoneSchema = zod_1.z.string().transform(sanitize).refine((v) => {
    const cleaned = v.replace(/[\s\-\(\)]/g, '');
    const digits = cleaned.startsWith('+256')
        ? cleaned.slice(4)
        : cleaned.startsWith('256')
            ? cleaned.slice(3)
            : cleaned.startsWith('0')
                ? cleaned.slice(1)
                : cleaned;
    return /^7\d{8}$/.test(digits);
}, 'Invalid Ugandan phone number');
function normalizePhone(v) {
    const cleaned = sanitize(v).replace(/[\s\-\(\)]/g, '');
    const digits = cleaned.startsWith('+256')
        ? cleaned.slice(4)
        : cleaned.startsWith('256')
            ? cleaned.slice(3)
            : cleaned.startsWith('0')
                ? cleaned.slice(1)
                : cleaned;
    return `+256${digits}`;
}
async function getCallerContext(request) {
    if (!request.auth) {
        throw new https_1.HttpsError('unauthenticated', 'Authentication is required.');
    }
    const uid = request.auth.uid;
    const userSnap = await db.collection('users').doc(uid).get();
    const userData = userSnap.data() || {};
    const tokenRole = request.auth.token.role || userData.role || 'boy';
    const status = userData.status || 'active';
    if (request.auth.token.suspended === true || status === 'suspended') {
        throw new https_1.HttpsError('permission-denied', 'Account is suspended.');
    }
    return {
        uid,
        role: tokenRole,
        fullName: userData.fullName || request.auth.token.name || 'BCA User',
        safeguardingCleared: tokenRole === 'admin' || Boolean(request.auth.token.safeguardingCleared || userData.safeguardingCleared),
        instructorAuthorized: tokenRole === 'instructor' ||
            tokenRole === 'learning_manager' ||
            tokenRole === 'admin' ||
            Boolean(request.auth.token.instructorAuthorized || userData.instructorAuthorized),
        assignedCaseIds: Array.isArray(userData.assignedCaseIds) ? userData.assignedCaseIds : [],
    };
}
function generateMembershipNumber(uid) {
    const suffix = uid.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(-4).padStart(4, '0');
    const rand = (0, crypto_1.randomInt)(100, 1000);
    const membershipNumber = `BCA-UG-${new Date().getFullYear()}-${suffix}${rand}`.slice(0, 18);
    const qrToken = `QR-${(0, crypto_1.randomBytes)(5).toString('hex').toUpperCase()}`;
    return { membershipNumber, qrToken };
}
function assertRole(role, allowed) {
    if (!allowed.includes(role)) {
        throw new https_1.HttpsError('permission-denied', `Role ${role} is not authorized for this action.`);
    }
}
async function writeAuditLog(params) {
    await db.collection('auditLogs').add({
        ...params,
        timestamp: firestore_1.FieldValue.serverTimestamp(),
    });
}
async function checkRateLimit(bucketKey, limit, windowSeconds) {
    const ref = db.collection('systemSettings').doc(`ratelimit_${bucketKey}`);
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const now = Date.now();
        const data = snap.data();
        if (!data || now - (data.windowStartMs || 0) > windowSeconds * 1000) {
            tx.set(ref, {
                key: bucketKey,
                status: 'archived',
                payload: {},
                count: 1,
                windowStartMs: now,
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            });
            return;
        }
        if ((data.count || 0) >= limit) {
            throw new https_1.HttpsError('resource-exhausted', 'Rate limit exceeded. Please wait before retrying.');
        }
        tx.update(ref, {
            count: firestore_1.FieldValue.increment(1),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
}
// 1. submitMembershipApplication
exports.submitMembershipApplication = (0, https_1.onCall)(async (request) => {
    const schema = zod_1.z.object({
        fullName: zod_1.z.string().min(2).max(80).transform(sanitize),
        dateOfBirth: zod_1.z.string().min(4),
        calculatedAge: zod_1.z.number().int().min(5).max(35),
        district: zod_1.z.string().min(2).max(60).transform(sanitize),
        town: zod_1.z.string().min(2).max(80).transform(sanitize),
        schoolOrOccupation: zod_1.z.string().max(120).optional().transform((v) => (v ? sanitize(v) : '')),
        interests: zod_1.z.array(zod_1.z.string().max(60)).min(1).max(10),
        guardianName: zod_1.z.string().max(80).optional(),
        guardianPhone: zod_1.z.string().optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success) {
        throw new https_1.HttpsError('invalid-argument', parsed.error.issues[0]?.message || 'Invalid membership application.');
    }
    const d = parsed.data;
    const ageCategory = d.calculatedAge < 18 ? 'child_5_17' : 'young_adult_18_35';
    if (ageCategory === 'child_5_17' && (!d.guardianName || !d.guardianPhone || !ugandaPhoneSchema.safeParse(d.guardianPhone).success)) {
        throw new https_1.HttpsError('failed-precondition', 'Verified guardian details are mandatory for applicants under 18.');
    }
    const applicantUid = request.auth?.uid || `anon_${Date.now()}`;
    const docRef = await db.collection('membershipApplications').add({
        applicantUid,
        fullName: d.fullName,
        dateOfBirth: d.dateOfBirth,
        calculatedAge: d.calculatedAge,
        ageCategory,
        district: d.district,
        town: d.town,
        schoolOrOccupation: d.schoolOrOccupation || '',
        interests: d.interests,
        guardianName: d.guardianName ? sanitize(d.guardianName) : null,
        guardianPhone: d.guardianPhone ? normalizePhone(d.guardianPhone) : null,
        status: 'pending',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: applicantUid,
    });
    await writeAuditLog({
        action: 'MEMBERSHIP_APPLICATION_SUBMITTED',
        performedBy: d.fullName,
        performedByRole: request.auth ? 'applicant' : 'public',
        targetEntity: 'membershipApplications',
        targetId: docRef.id,
        details: `Submitted ${ageCategory} application in ${d.district}`,
    });
    return { applicationId: docRef.id, ageCategory, status: 'pending' };
});
// 2. approveMembershipApplication
exports.approveMembershipApplication = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['coordinator', 'admin']);
    const schema = zod_1.z.object({
        applicationId: zod_1.z.string().min(1),
        decision: zod_1.z.enum(['approved', 'rejected']),
        notes: zod_1.z.string().max(500).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid parameters.');
    const { applicationId, decision, notes } = parsed.data;
    const appRef = db.collection('membershipApplications').doc(applicationId);
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(appRef);
        if (!snap.exists)
            throw new https_1.HttpsError('not-found', 'Application not found.');
        const appData = snap.data();
        tx.update(appRef, {
            status: decision,
            reviewedBy: caller.uid,
            reviewNotes: notes ? sanitize(notes) : '',
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        if (decision === 'approved' && appData.applicantUid && !String(appData.applicantUid).startsWith('anon_')) {
            const nextStatus = appData.ageCategory === 'child_5_17' ? 'pending_guardian_consent' : 'active';
            const userUpdate = {
                status: nextStatus,
                ageCategory: appData.ageCategory,
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            };
            if (nextStatus === 'active') {
                const { membershipNumber, qrToken } = generateMembershipNumber(String(appData.applicantUid));
                userUpdate.membershipNumber = membershipNumber;
                userUpdate.membershipIssuedAt = new Date().toISOString();
                userUpdate.membershipQrToken = qrToken;
                tx.set(db.collection('membershipVerifications').doc(membershipNumber), {
                    membershipNumber,
                    uid: appData.applicantUid,
                    status: 'active',
                    ageCategory: appData.ageCategory,
                    district: appData.district || 'Kampala',
                    issuedAt: userUpdate.membershipIssuedAt,
                    qrToken,
                    isMinor: false,
                    updatedAt: firestore_1.FieldValue.serverTimestamp(),
                });
            }
            tx.set(db.collection('users').doc(appData.applicantUid), userUpdate, { merge: true });
        }
    });
    await writeAuditLog({
        action: `MEMBERSHIP_APPLICATION_${decision.toUpperCase()}`,
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'membershipApplications',
        targetId: applicationId,
        details: `Membership application ${decision}. ${notes ? sanitize(notes) : ''}`,
    });
    return { ok: true, applicationId, decision };
});
// 3. requestGuardianLink
exports.requestGuardianLink = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['guardian', 'coordinator', 'admin']);
    const schema = zod_1.z.object({
        boyEmailOrUid: zod_1.z.string().min(3).max(254).transform(sanitize),
        relationship: zod_1.z.enum(['father', 'mother', 'legal_guardian', 'elder_sibling', 'extended_family', 'other']),
        verificationMethod: zod_1.z
            .enum(['child_code_confirmation', 'coordinator_id_check', 'guardian_sms_otp', 'school_patron_attestation'])
            .default('child_code_confirmation'),
        authorityEvidence: zod_1.z.string().min(4).max(240).transform(sanitize).default('Guardian portal code challenge'),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid boy UID or email, relationship, and verification method are required.');
    const boyQuery = parsed.data.boyEmailOrUid.includes('@')
        ? await db.collection('users').where('email', '==', parsed.data.boyEmailOrUid.toLowerCase()).limit(1).get()
        : await db.collection('users').where('uid', '==', parsed.data.boyEmailOrUid).limit(1).get();
    if (boyQuery.empty) {
        throw new https_1.HttpsError('not-found', 'No member record found matching that identifier.');
    }
    const boyDoc = boyQuery.docs[0].data();
    const verificationCode = `BCA-${(0, crypto_1.randomInt)(100000, 1000000)}`;
    const linkId = `${caller.uid}_${boyDoc.uid}`;
    await db.collection('guardianLinks').doc(linkId).set({
        id: linkId,
        guardianId: caller.uid,
        guardianName: caller.fullName,
        boyId: boyDoc.uid,
        boyName: boyDoc.fullName || 'Member',
        relationship: parsed.data.relationship,
        verificationCode,
        verificationMethod: parsed.data.verificationMethod,
        authorityEvidence: parsed.data.authorityEvidence,
        status: 'pending_verification',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: caller.uid,
    });
    await db.collection('notifications').add({
        userId: boyDoc.uid,
        title: 'Guardian Link Verification Requested',
        message: `${caller.fullName} requested to link as your ${parsed.data.relationship}. Share code ${verificationCode} only if you recognise this guardian.`,
        category: 'safeguarding',
        read: false,
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: caller.uid,
    });
    await writeAuditLog({
        action: 'GUARDIAN_LINK_REQUESTED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'guardianLinks',
        targetId: linkId,
        details: `Pending verification guardian link created for ${boyDoc.uid}`,
    });
    return { linkId, status: 'pending_verification', verificationCode };
});
// 4. verifyGuardianLink
exports.verifyGuardianLink = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({
        linkId: zod_1.z.string().min(3),
        verificationCode: zod_1.z.string().min(6).max(16),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid link ID and verification code required.');
    const linkRef = db.collection('guardianLinks').doc(parsed.data.linkId);
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(linkRef);
        if (!snap.exists)
            throw new https_1.HttpsError('not-found', 'Link request not found.');
        const data = snap.data();
        const isAllowed = caller.role === 'admin' || caller.role === 'coordinator' || data.boyId === caller.uid;
        if (!isAllowed)
            throw new https_1.HttpsError('permission-denied', 'Only the child member or coordinator can verify this link.');
        if (data.verificationCode !== parsed.data.verificationCode.trim()) {
            throw new https_1.HttpsError('failed-precondition', 'Verification code does not match.');
        }
        tx.update(linkRef, {
            status: 'verified',
            verifiedAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.update(db.collection('users').doc(data.boyId), {
            guardianId: data.guardianId,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'GUARDIAN_LINK_VERIFIED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'guardianLinks',
        targetId: parsed.data.linkId,
        details: 'Guardian-child relationship verified with code.',
    });
    return { ok: true, status: 'verified' };
});
// 5. submitGuardianConsent
exports.submitGuardianConsent = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['guardian', 'coordinator', 'admin']);
    const schema = zod_1.z.object({
        boyId: zod_1.z.string().min(1),
        consentVersion: zod_1.z.string().min(1).max(20).default('2026.1'),
        method: zod_1.z.enum(['guardian_portal', 'sms_otp', 'coordinator_verified']).default('guardian_portal'),
        verificationMethod: zod_1.z.enum(['child_code_confirmation', 'coordinator_id_check', 'guardian_sms_otp', 'school_patron_attestation']),
        authorityEvidence: zod_1.z.string().min(4).max(240).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid verificationMethod and authorityEvidence are required.');
    const { boyId, consentVersion, method, verificationMethod, authorityEvidence } = parsed.data;
    if (caller.role === 'guardian') {
        const linkSnap = await db.collection('guardianLinks').doc(`${caller.uid}_${boyId}`).get();
        if (!linkSnap.exists || linkSnap.data()?.status !== 'verified') {
            throw new https_1.HttpsError('permission-denied', 'A verified guardian link is required before granting consent.');
        }
    }
    const boySnap = await db.collection('users').doc(boyId).get();
    if (!boySnap.exists)
        throw new https_1.HttpsError('not-found', 'Child member account not found.');
    const boyData = boySnap.data();
    const existingCard = boyData.membershipNumber;
    const generated = generateMembershipNumber(boyId);
    const membershipNumber = existingCard || generated.membershipNumber;
    const qrToken = boyData.membershipQrToken || generated.qrToken;
    const issuedAt = boyData.membershipIssuedAt || new Date().toISOString();
    const consentRef = db.collection('consentRecords').doc();
    await db.runTransaction(async (tx) => {
        tx.set(consentRef, {
            id: consentRef.id,
            boyId,
            guardianId: caller.uid,
            action: 'granted',
            consentVersion,
            method,
            verificationMethod,
            authorityEvidence,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            createdBy: caller.uid,
        });
        tx.update(db.collection('users').doc(boyId), {
            status: 'active',
            membershipNumber,
            membershipIssuedAt: issuedAt,
            membershipQrToken: qrToken,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.set(db.collection('membershipVerifications').doc(membershipNumber), {
            membershipNumber,
            uid: boyId,
            status: 'active',
            ageCategory: boyData.ageCategory || 'child_5_17',
            district: boyData.district || 'Kampala',
            issuedAt,
            qrToken,
            isMinor: (boyData.calculatedAge ?? 16) < 18 || boyData.ageCategory === 'child_5_17',
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'GUARDIAN_CONSENT_GRANTED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'users',
        targetId: boyId,
        details: `Consent v${consentVersion} verified via ${verificationMethod} (${authorityEvidence}). Card ${membershipNumber} issued.`,
    });
    return { consentId: consentRef.id, status: 'active', membershipNumber };
});
// 6. withdrawGuardianConsent
exports.withdrawGuardianConsent = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['guardian', 'coordinator', 'admin']);
    const schema = zod_1.z.object({
        boyId: zod_1.z.string().min(1),
        reason: zod_1.z.string().min(5).max(400).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Reason for consent withdrawal is required.');
    const { boyId, reason } = parsed.data;
    if (caller.role === 'guardian') {
        const linkSnap = await db.collection('guardianLinks').doc(`${caller.uid}_${boyId}`).get();
        if (!linkSnap.exists || linkSnap.data()?.status !== 'verified') {
            throw new https_1.HttpsError('permission-denied', 'Verified guardian relationship required.');
        }
    }
    const consentRef = db.collection('consentRecords').doc();
    await db.runTransaction(async (tx) => {
        tx.set(consentRef, {
            id: consentRef.id,
            boyId,
            guardianId: caller.uid,
            action: 'withdrawn',
            consentVersion: '2026.1',
            reason,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            createdBy: caller.uid,
        });
        tx.update(db.collection('users').doc(boyId), {
            status: 'pending_guardian_consent',
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'GUARDIAN_CONSENT_WITHDRAWN',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'users',
        targetId: boyId,
        details: `Guardian withdrew consent: ${reason}`,
    });
    return { consentId: consentRef.id, childStatus: 'pending_guardian_consent' };
});
// 7. submitMentorApplication
exports.submitMentorApplication = (0, https_1.onCall)(async (request) => {
    const schema = zod_1.z.object({
        fullName: zod_1.z.string().min(2).max(80).transform(sanitize),
        email: zod_1.z.string().email().max(254).transform((v) => v.toLowerCase()),
        phone: ugandaPhoneSchema,
        district: zod_1.z.string().min(2).max(60).transform(sanitize),
        occupation: zod_1.z.string().min(2).max(100).transform(sanitize),
        motivation: zod_1.z.string().min(50).max(800).transform(sanitize),
        referee1Name: zod_1.z.string().min(2).max(80).transform(sanitize),
        referee1Phone: ugandaPhoneSchema,
        referee2Name: zod_1.z.string().min(2).max(80).transform(sanitize),
        referee2Phone: ugandaPhoneSchema,
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', parsed.error.issues[0]?.message || 'Invalid mentor application.');
    const d = parsed.data;
    const uid = request.auth?.uid || `mentor_cand_${Date.now()}`;
    const appRef = db.collection('mentorApplications').doc();
    const batch = db.batch();
    batch.set(appRef, {
        id: appRef.id,
        applicantUid: uid,
        fullName: d.fullName,
        email: d.email,
        phone: normalizePhone(d.phone),
        district: d.district,
        occupation: d.occupation,
        motivation: d.motivation,
        status: 'pending_vetting',
        dbsSafeguardingCheck: 'pending',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: uid,
    });
    batch.set(db.collection('mentorReferees').doc(`${appRef.id}_ref1`), {
        applicationId: appRef.id,
        mentorUid: uid,
        refereeIndex: 1,
        name: d.referee1Name,
        phone: normalizePhone(d.referee1Phone),
        status: 'pending',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: uid,
    });
    batch.set(db.collection('mentorReferees').doc(`${appRef.id}_ref2`), {
        applicationId: appRef.id,
        mentorUid: uid,
        refereeIndex: 2,
        name: d.referee2Name,
        phone: normalizePhone(d.referee2Phone),
        status: 'pending',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: uid,
    });
    await batch.commit();
    return { applicationId: appRef.id, status: 'pending_vetting' };
});
// 8. verifyMentorReferee
exports.verifyMentorReferee = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['coordinator', 'admin']);
    const schema = zod_1.z.object({
        refereeId: zod_1.z.string().min(1),
        status: zod_1.z.enum(['verified', 'flagged']),
        notes: zod_1.z.string().max(400).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid referee verification payload.');
    await db.collection('mentorReferees').doc(parsed.data.refereeId).update({
        status: parsed.data.status,
        verifiedBy: caller.uid,
        notes: parsed.data.notes ? sanitize(parsed.data.notes) : '',
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await writeAuditLog({
        action: 'MENTOR_REFEREE_VERIFIED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'mentorReferees',
        targetId: parsed.data.refereeId,
        details: `Referee marked ${parsed.data.status}`,
    });
    return { ok: true };
});
// 9. approveMentorApplication
exports.approveMentorApplication = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['coordinator', 'admin']);
    const schema = zod_1.z.object({
        applicationId: zod_1.z.string().min(1),
        decision: zod_1.z.enum(['approved', 'declined']),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid decision.');
    const appRef = db.collection('mentorApplications').doc(parsed.data.applicationId);
    const appSnap = await appRef.get();
    if (!appSnap.exists)
        throw new https_1.HttpsError('not-found', 'Mentor application not found.');
    const appData = appSnap.data();
    if (parsed.data.decision === 'approved') {
        const refs = await db.collection('mentorReferees').where('applicationId', '==', parsed.data.applicationId).get();
        const verifiedCount = refs.docs.filter((d) => d.data().status === 'verified').length;
        if (verifiedCount < 2) {
            throw new https_1.HttpsError('failed-precondition', 'Both community referees must be verified before mentor approval.');
        }
    }
    await appRef.update({
        status: parsed.data.decision,
        dbsSafeguardingCheck: parsed.data.decision === 'approved' ? 'cleared' : 'flagged',
        vettedBy: caller.uid,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    if (parsed.data.decision === 'approved' && appData.applicantUid && !String(appData.applicantUid).startsWith('mentor_cand_')) {
        await db.collection('users').doc(appData.applicantUid).set({ role: 'mentor', status: 'active', updatedAt: firestore_1.FieldValue.serverTimestamp() }, { merge: true });
        await adminAuth.setCustomUserClaims(appData.applicantUid, { role: 'mentor' }).catch(() => undefined);
    }
    await writeAuditLog({
        action: parsed.data.decision === 'approved' ? 'MENTOR_APPROVED' : 'MENTOR_DECLINED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'mentorApplications',
        targetId: parsed.data.applicationId,
        details: `Mentor application ${parsed.data.decision}`,
    });
    return { ok: true, decision: parsed.data.decision };
});
// 10. submitPartnerApplication
exports.submitPartnerApplication = (0, https_1.onCall)(async (request) => {
    const schema = zod_1.z.object({
        orgName: zod_1.z.string().min(3).max(120).transform(sanitize),
        orgType: zod_1.z.enum(['school', 'church', 'business', 'ngo', 'community_cbo']),
        contactPerson: zod_1.z.string().min(2).max(80).transform(sanitize),
        email: zod_1.z.string().email().max(254),
        phone: ugandaPhoneSchema,
        district: zod_1.z.string().min(2).max(60).transform(sanitize),
        applicationType: zod_1.z.enum(['institutional_partner', 'vanguard_club', 'event_collaboration']).default('institutional_partner'),
        proposal: zod_1.z.string().min(30).max(1200).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', parsed.error.issues[0]?.message || 'Invalid partner application.');
    const d = parsed.data;
    const uid = request.auth?.uid || `partner_${Date.now()}`;
    const docRef = await db.collection('partnerApplications').add({
        ...d,
        phone: normalizePhone(d.phone),
        applicantUid: uid,
        status: 'pending',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: uid,
    });
    return { applicationId: docRef.id, status: 'pending' };
});
// 11. approvePartnerApplication
exports.approvePartnerApplication = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['coordinator', 'admin']);
    const schema = zod_1.z.object({ applicationId: zod_1.z.string().min(1), decision: zod_1.z.enum(['approved', 'declined']) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid partner approval request.');
    const appRef = db.collection('partnerApplications').doc(parsed.data.applicationId);
    const snap = await appRef.get();
    if (!snap.exists)
        throw new https_1.HttpsError('not-found', 'Partner application not found.');
    const data = snap.data();
    await appRef.update({ status: parsed.data.decision, updatedAt: firestore_1.FieldValue.serverTimestamp() });
    if (parsed.data.decision === 'approved') {
        await db.collection('partners').add({
            ownerUid: data.applicantUid,
            orgName: data.orgName,
            orgType: data.orgType,
            district: data.district,
            status: 'verified',
            vanguardClubActive: data.applicationType === 'vanguard_club',
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
            createdBy: caller.uid,
        });
    }
    await writeAuditLog({
        action: `PARTNER_APPLICATION_${parsed.data.decision.toUpperCase()}`,
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'partnerApplications',
        targetId: parsed.data.applicationId,
        details: `Partner ${data.orgName} ${parsed.data.decision}`,
    });
    return { ok: true };
});
// 12. assignMemberToCircle
exports.assignMemberToCircle = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['coordinator', 'admin']);
    const schema = zod_1.z.object({ userId: zod_1.z.string().min(1), circleId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'userId and circleId are required.');
    const { userId, circleId } = parsed.data;
    await db.runTransaction(async (tx) => {
        const userSnap = await tx.get(db.collection('users').doc(userId));
        const circleSnap = await tx.get(db.collection('mentorshipCircles').doc(circleId));
        if (!userSnap.exists || !circleSnap.exists)
            throw new https_1.HttpsError('not-found', 'User or circle not found.');
        const userData = userSnap.data();
        const circleData = circleSnap.data();
        if (userData.status !== 'active') {
            throw new https_1.HttpsError('failed-precondition', 'Cannot assign a minor or pending account until active consent is verified.');
        }
        const membershipRef = db.collection('circleMemberships').doc(`${circleId}_${userId}`);
        tx.set(membershipRef, {
            id: `${circleId}_${userId}`,
            circleId,
            userId,
            memberName: userData.fullName,
            ageCategory: userData.ageCategory || 'child_5_17',
            leadMentorId: circleData.leadMentorId,
            status: 'active',
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
            createdBy: caller.uid,
        });
        tx.update(db.collection('users').doc(userId), { circleId, updatedAt: firestore_1.FieldValue.serverTimestamp() });
        tx.update(db.collection('mentorshipCircles').doc(circleId), {
            activeMembersCount: firestore_1.FieldValue.increment(1),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'CIRCLE_MEMBER_ASSIGNED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'mentorshipCircles',
        targetId: circleId,
        details: `Assigned member ${userId} to circle ${circleId}`,
    });
    return { ok: true };
});
// 13. recordAttendance
exports.recordAttendance = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['mentor', 'coordinator', 'admin']);
    const schema = zod_1.z.object({
        sessionId: zod_1.z.string().min(1),
        circleId: zod_1.z.string().min(1),
        memberId: zod_1.z.string().min(1),
        memberName: zod_1.z.string().min(2).max(80),
        status: zod_1.z.enum(['present', 'absent', 'excused']),
        date: zod_1.z.string().min(4),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid attendance payload.');
    const d = parsed.data;
    if (caller.role === 'mentor') {
        const circleSnap = await db.collection('mentorshipCircles').doc(d.circleId).get();
        if (!circleSnap.exists || circleSnap.data()?.leadMentorId !== caller.uid) {
            throw new https_1.HttpsError('permission-denied', 'Mentors may only record attendance for their assigned circles.');
        }
    }
    const recordId = `${d.sessionId}_${d.memberId}`;
    await db.collection('attendance').doc(recordId).set({
        id: recordId,
        ...d,
        mentorId: caller.uid,
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: caller.uid,
    });
    return { ok: true, recordId };
});
// 14. submitConcernReport
exports.submitConcernReport = (0, https_1.onCall)(async (request) => {
    const rateKey = request.auth?.uid || 'public_intake';
    await checkRateLimit(`concern_${rateKey}`, 8, 3600);
    const schema = zod_1.z.object({
        isAnonymous: zod_1.z.boolean(),
        reporterName: zod_1.z.string().max(80).optional(),
        reporterContact: zod_1.z.string().max(80).optional(),
        boyName: zod_1.z.string().max(80).optional(),
        district: zod_1.z.string().min(2).max(60).transform(sanitize),
        concernCategory: zod_1.z.string().min(2).max(60).transform(sanitize),
        urgency: zod_1.z.enum(['low', 'medium', 'high', 'immediate']),
        details: zod_1.z.string().min(10).max(2000).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', parsed.error.issues[0]?.message || 'Invalid concern report.');
    const d = parsed.data;
    const refNumber = `BCA-SG-${new Date().getFullYear()}-${(0, crypto_1.randomInt)(1000, 10000)}`;
    const reportRef = db.collection('concernReports').doc();
    const caseRef = db.collection('safeguardingCases').doc();
    const batch = db.batch();
    batch.set(reportRef, {
        id: reportRef.id,
        refNumber,
        isAnonymous: d.isAnonymous,
        reporterName: d.isAnonymous ? null : d.reporterName ? sanitize(d.reporterName) : null,
        reporterContact: d.isAnonymous ? null : d.reporterContact ? sanitize(d.reporterContact) : null,
        boyName: d.boyName ? sanitize(d.boyName) : null,
        district: d.district,
        concernCategory: d.concernCategory,
        urgency: d.urgency,
        details: d.details,
        status: 'new',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    batch.set(caseRef, {
        id: caseRef.id,
        refNumber,
        reportId: reportRef.id,
        urgency: d.urgency,
        district: d.district,
        concernCategory: d.concernCategory,
        status: 'new',
        assignedLeadId: null,
        assignedLeadName: 'Unassigned',
        triageNotes: '',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: request.auth?.uid || 'anonymous_intake',
    });
    await batch.commit();
    await writeAuditLog({
        action: 'SAFEGUARDING_CONCERN_FILED',
        performedBy: d.isAnonymous ? 'Anonymous' : d.reporterName || 'Signed Reporter',
        performedByRole: 'confidential',
        targetEntity: 'safeguardingCases',
        targetId: caseRef.id,
        details: `Case ${refNumber} opened (${d.urgency}) in ${d.district}`,
    });
    return { reportId: reportRef.id, caseId: caseRef.id, refNumber };
});
// 15. triageSafeguardingCase
exports.triageSafeguardingCase = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    if (caller.role !== 'admin' && !(caller.role === 'coordinator' && caller.safeguardingCleared)) {
        throw new https_1.HttpsError('permission-denied', 'Independent safeguarding clearance required.');
    }
    const schema = zod_1.z.object({
        caseId: zod_1.z.string().min(1),
        status: zod_1.z.enum(['new', 'unassigned', 'under_review', 'follow_up', 'escalated', 'resolved']),
        triageNotes: zod_1.z.string().max(2000).transform(sanitize),
        assignedLeadId: zod_1.z.string().optional(),
        assignedLeadName: zod_1.z.string().optional(),
        escalationChannel: zod_1.z.enum(['Sauti 116', 'Uganda Police CFPU (0800 199 699)', 'District Probation Officer']).optional(),
        escalationRef: zod_1.z.string().max(120).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid triage update.');
    const d = parsed.data;
    await db.collection('safeguardingCases').doc(d.caseId).update({
        status: d.status,
        triageNotes: d.triageNotes,
        ...(d.assignedLeadId ? { assignedLeadId: d.assignedLeadId } : {}),
        ...(d.assignedLeadName ? { assignedLeadName: sanitize(d.assignedLeadName) } : {}),
        ...(d.escalationChannel ? { escalationChannel: d.escalationChannel } : {}),
        ...(d.escalationRef ? { escalationRef: sanitize(d.escalationRef) } : {}),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await writeAuditLog({
        action: 'SAFEGUARDING_CASE_TRIAGED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'safeguardingCases',
        targetId: d.caseId,
        details: `Case status updated to ${d.status}${d.escalationChannel ? ` via ${d.escalationChannel}` : ''}`,
    });
    return { ok: true };
});
// 16. publishCmsContent
exports.publishCmsContent = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['admin']);
    const schema = zod_1.z.object({
        collectionName: zod_1.z.enum(['programmes', 'events', 'learningResources', 'announcements', 'systemSettings']),
        docId: zod_1.z.string().min(1),
        status: zod_1.z.enum(['draft', 'published', 'archived']),
        payload: zod_1.z.record(zod_1.z.string(), zod_1.z.unknown()),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid CMS payload.');
    const { collectionName, docId, status, payload } = parsed.data;
    await db.collection(collectionName).doc(docId).set({
        ...payload,
        status,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        updatedBy: caller.uid,
    }, { merge: true });
    await writeAuditLog({
        action: 'CMS_CONTENT_UPDATED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: collectionName,
        targetId: docId,
        details: `CMS item set to ${status}`,
    });
    return { ok: true };
});
// 17. assignUserRole
exports.assignUserRole = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['admin']);
    const schema = zod_1.z.object({
        targetUid: zod_1.z.string().min(1),
        newRole: zod_1.z.enum(['boy', 'guardian', 'mentor', 'partner', 'coordinator', 'instructor', 'learning_manager', 'admin']),
        safeguardingCleared: zod_1.z.boolean().optional(),
        instructorAuthorized: zod_1.z.boolean().optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid role assignment.');
    const { targetUid, newRole, safeguardingCleared, instructorAuthorized } = parsed.data;
    const cleared = newRole === 'admin' ? true : Boolean(safeguardingCleared);
    const canInstruct = newRole === 'instructor' || newRole === 'learning_manager' || newRole === 'admin'
        ? true
        : Boolean(instructorAuthorized);
    await db.collection('users').doc(targetUid).update({
        role: newRole,
        safeguardingCleared: cleared,
        instructorAuthorized: canInstruct,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await adminAuth
        .setCustomUserClaims(targetUid, {
        role: newRole,
        safeguardingCleared: cleared,
        instructorAuthorized: canInstruct,
    })
        .catch(() => undefined);
    await writeAuditLog({
        action: 'USER_ROLE_ASSIGNED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'users',
        targetId: targetUid,
        details: `Role assigned: ${newRole}, safeguardingCleared=${cleared}, instructorAuthorized=${canInstruct}`,
    });
    return { ok: true };
});
// 18. suspendUserAccount
exports.suspendUserAccount = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['admin']);
    const schema = zod_1.z.object({
        targetUid: zod_1.z.string().min(1),
        suspend: zod_1.z.boolean(),
        reason: zod_1.z.string().min(5).max(300).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Reason required to change suspension status.');
    const { targetUid, suspend, reason } = parsed.data;
    const nextStatus = suspend ? 'suspended' : 'active';
    const targetUserSnap = await db.collection('users').doc(targetUid).get();
    const targetData = targetUserSnap.data() || {};
    await db.collection('users').doc(targetUid).update({
        status: nextStatus,
        suspensionReason: suspend ? reason : null,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await adminAuth.setCustomUserClaims(targetUid, {
        role: targetData.role || 'boy',
        safeguardingCleared: Boolean(targetData.safeguardingCleared),
        suspended: suspend,
    }).catch(() => undefined);
    await adminAuth.updateUser(targetUid, { disabled: suspend }).catch(() => undefined);
    await writeAuditLog({
        action: suspend ? 'USER_SUSPENDED' : 'USER_REACTIVATED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'users',
        targetId: targetUid,
        details: reason,
    });
    return { ok: true, status: nextStatus };
});
// 19. exportUserData (DPPA Subject Access Request)
exports.exportUserData = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({ targetUid: zod_1.z.string().optional() });
    const parsed = schema.safeParse(request.data || {});
    const targetUid = parsed.success && parsed.data.targetUid ? parsed.data.targetUid : caller.uid;
    if (targetUid !== caller.uid && caller.role !== 'admin') {
        throw new https_1.HttpsError('permission-denied', 'Cannot export another user’s personal data.');
    }
    const [userSnap, profileSnap, goalsSnap, attendanceSnap, consentsSnap] = await Promise.all([
        db.collection('users').doc(targetUid).get(),
        db.collection('memberProfiles').doc(targetUid).get(),
        db.collection('goals').where('userId', '==', targetUid).get(),
        db.collection('attendance').where('memberId', '==', targetUid).get(),
        db.collection('consentRecords').where('boyId', '==', targetUid).get(),
    ]);
    await writeAuditLog({
        action: 'DPPA_SAR_DATA_EXPORTED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'users',
        targetId: targetUid,
        details: 'User personal record archive generated under DPPA 2019.',
    });
    return {
        exportedAt: new Date().toISOString(),
        user: userSnap.data() || null,
        memberProfile: profileSnap.data() || null,
        goals: goalsSnap.docs.map((d) => d.data()),
        attendance: attendanceSnap.docs.map((d) => d.data()),
        consentRecords: consentsSnap.docs.map((d) => d.data()),
    };
});
// 20. requestAccountDeletion
exports.requestAccountDeletion = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({
        targetUid: zod_1.z.string().optional(),
        reason: zod_1.z.string().min(5).max(300).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Deletion reason required.');
    const targetUid = parsed.data.targetUid || caller.uid;
    if (targetUid !== caller.uid && caller.role !== 'admin') {
        throw new https_1.HttpsError('permission-denied', 'Unauthorized deletion request.');
    }
    const reqRef = await db.collection('dataProtectionRequests').add({
        userId: targetUid,
        requestedBy: caller.uid,
        type: 'deletion',
        reason: parsed.data.reason,
        status: 'pending',
        safeguardingRetentionCheck: 'required',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await writeAuditLog({
        action: 'DPPA_DELETION_REQUESTED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'dataProtectionRequests',
        targetId: reqRef.id,
        details: `Deletion queued with safeguarding retention check for ${targetUid}`,
    });
    return { requestId: reqRef.id, status: 'pending' };
});
// 21. subscribeNewsletter
exports.subscribeNewsletter = (0, https_1.onCall)(async (request) => {
    await checkRateLimit('newsletter_public', 25, 3600);
    const schema = zod_1.z.object({
        email: zod_1.z.string().email().max(254).transform((v) => v.toLowerCase()),
        consentGiven: zod_1.z.literal(true),
        district: zod_1.z.string().max(60).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid email and explicit consent required.');
    const id = Buffer.from(parsed.data.email).toString('base64url').slice(0, 64);
    await db.collection('newsletterSubscribers').doc(id).set({
        email: parsed.data.email,
        consentGiven: true,
        district: parsed.data.district ? sanitize(parsed.data.district) : 'Kampala',
        status: 'subscribed',
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    return { ok: true };
});
// 22. sendNotification
exports.sendNotification = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['coordinator', 'admin']);
    const schema = zod_1.z.object({
        userId: zod_1.z.string().min(1),
        title: zod_1.z.string().min(2).max(120).transform(sanitize),
        message: zod_1.z.string().min(2).max(500).transform(sanitize),
        category: zod_1.z.enum(['general', 'circle', 'consent', 'programme']).default('general'),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid notification payload.');
    const ref = await db.collection('notifications').add({
        ...parsed.data,
        read: false,
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: caller.uid,
    });
    return { notificationId: ref.id };
});
// 23. logSafeguardingAccess
exports.logSafeguardingAccess = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    if (caller.role !== 'admin' && !(caller.role === 'coordinator' && caller.safeguardingCleared)) {
        throw new https_1.HttpsError('permission-denied', 'Safeguarding clearance required.');
    }
    const schema = zod_1.z.object({
        caseId: zod_1.z.string().min(1),
        action: zod_1.z.enum(['viewed_case', 'exported_case', 'escalated_case']).default('viewed_case'),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'caseId required.');
    await writeAuditLog({
        action: `SAFEGUARDING_CASE_${parsed.data.action.toUpperCase()}`,
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'safeguardingCases',
        targetId: parsed.data.caseId,
        details: `Confidential safeguarding record accessed at ${firestore_1.Timestamp.now().toDate().toISOString()}`,
    });
    return { ok: true };
});
// 24. addSafeguardingFollowUp
exports.addSafeguardingFollowUp = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    if (caller.role !== 'admin' && !(caller.role === 'coordinator' && caller.safeguardingCleared)) {
        throw new https_1.HttpsError('permission-denied', 'Independent safeguarding clearance required.');
    }
    const schema = zod_1.z.object({
        caseId: zod_1.z.string().min(1),
        actionTaken: zod_1.z.string().min(8).max(800).transform(sanitize),
        outcome: zod_1.z.string().min(4).max(500).transform(sanitize),
        nextReviewDate: zod_1.z.string().max(40).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Action taken and outcome are required.');
    const followUp = {
        id: `fu_${Date.now()}`,
        timestamp: new Date().toISOString(),
        authorId: caller.uid,
        authorName: caller.fullName,
        actionTaken: parsed.data.actionTaken,
        outcome: parsed.data.outcome,
        nextReviewDate: parsed.data.nextReviewDate || null,
    };
    await db.collection('safeguardingCases').doc(parsed.data.caseId).update({
        followUps: firestore_1.FieldValue.arrayUnion(followUp),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await writeAuditLog({
        action: 'SAFEGUARDING_FOLLOWUP_LOGGED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'safeguardingCases',
        targetId: parsed.data.caseId,
        details: `Follow-up recorded: ${parsed.data.actionTaken}`,
    });
    return { ok: true, followUp };
});
// 25. registerForEvent
exports.registerForEvent = (0, https_1.onCall)(async (request) => {
    const schema = zod_1.z.object({
        eventId: zod_1.z.string().min(1),
        attendeeName: zod_1.z.string().min(2).max(80).transform(sanitize),
        attendeeEmail: zod_1.z.string().email().max(254).optional(),
        district: zod_1.z.string().min(2).max(60).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid event registration details required.');
    const { eventId, attendeeName, attendeeEmail, district } = parsed.data;
    const confirmationCode = `BCA-EVT-${(0, crypto_1.randomInt)(1000, 10000)}`;
    const regRef = db.collection('eventRegistrations').doc();
    await db.runTransaction(async (tx) => {
        const evtRef = db.collection('events').doc(eventId);
        const evtSnap = await tx.get(evtRef);
        if (!evtSnap.exists)
            throw new https_1.HttpsError('not-found', 'Event not found.');
        const evtData = evtSnap.data();
        if ((evtData.registeredCount || 0) >= (evtData.capacity || 0)) {
            throw new https_1.HttpsError('failed-precondition', 'Event has reached capacity.');
        }
        tx.set(regRef, {
            id: regRef.id,
            eventId,
            userId: request.auth?.uid || null,
            attendeeName,
            attendeeEmail: attendeeEmail || null,
            district,
            confirmationCode,
            attendanceStatus: 'registered',
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.update(evtRef, {
            registeredCount: firestore_1.FieldValue.increment(1),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    return { registrationId: regRef.id, confirmationCode };
});
// 26. recordEventAttendance
exports.recordEventAttendance = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['mentor', 'coordinator', 'admin']);
    const schema = zod_1.z.object({
        registrationId: zod_1.z.string().min(1),
        attendanceStatus: zod_1.z.enum(['registered', 'present', 'absent', 'excused']),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid attendance status.');
    await db.collection('eventRegistrations').doc(parsed.data.registrationId).update({
        attendanceStatus: parsed.data.attendanceStatus,
        markedBy: caller.fullName,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    return { ok: true };
});
// 27. submitContactMessage
exports.submitContactMessage = (0, https_1.onCall)(async (request) => {
    await checkRateLimit('contact_public', 20, 3600);
    const schema = zod_1.z.object({
        fullName: zod_1.z.string().min(2).max(80).transform(sanitize),
        email: zod_1.z.string().email().max(254).transform((v) => v.toLowerCase()),
        phone: ugandaPhoneSchema,
        subject: zod_1.z.string().min(4).max(140).transform(sanitize),
        message: zod_1.z.string().min(10).max(1500).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', parsed.error.issues[0]?.message || 'Invalid contact inquiry.');
    const ref = db.collection('contactMessages').doc();
    await ref.set({
        id: ref.id,
        fullName: parsed.data.fullName,
        email: parsed.data.email,
        phone: normalizePhone(parsed.data.phone),
        subject: parsed.data.subject,
        message: parsed.data.message,
        status: 'new',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    return { messageId: ref.id };
});
// 28. submitProgressReport
exports.submitProgressReport = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['mentor', 'coordinator', 'admin']);
    const schema = zod_1.z.object({
        circleId: zod_1.z.string().min(1),
        circleName: zod_1.z.string().min(2).max(120).transform(sanitize),
        reportingPeriod: zod_1.z.string().min(3).max(60).transform(sanitize),
        attendanceSummary: zod_1.z.string().min(5).max(500).transform(sanitize),
        keyMilestones: zod_1.z.string().min(10).max(1200).transform(sanitize),
        safeguardingObservations: zod_1.z.string().min(5).max(800).transform(sanitize),
        supportNeeded: zod_1.z.string().max(500).transform(sanitize).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', parsed.error.issues[0]?.message || 'Invalid progress report.');
    if (caller.role === 'mentor') {
        const circleSnap = await db.collection('mentorshipCircles').doc(parsed.data.circleId).get();
        if (!circleSnap.exists || circleSnap.data()?.leadMentorId !== caller.uid) {
            throw new https_1.HttpsError('permission-denied', 'Mentors may only submit progress reports for their assigned circle.');
        }
    }
    const ref = db.collection('progressReports').doc();
    await ref.set({
        id: ref.id,
        circleId: parsed.data.circleId,
        circleName: parsed.data.circleName,
        mentorId: caller.uid,
        mentorName: caller.fullName,
        reportingPeriod: parsed.data.reportingPeriod,
        attendanceSummary: parsed.data.attendanceSummary,
        keyMilestones: parsed.data.keyMilestones,
        safeguardingObservations: parsed.data.safeguardingObservations,
        ...(parsed.data.supportNeeded ? { supportNeeded: parsed.data.supportNeeded } : {}),
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await writeAuditLog({
        action: 'MENTOR_PROGRESS_REPORT_SUBMITTED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'progressReports',
        targetId: ref.id,
        details: `${parsed.data.reportingPeriod} report for ${parsed.data.circleName}`,
    });
    return { reportId: ref.id };
});
// 29. reviewDppaRequest
exports.reviewDppaRequest = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['admin']);
    const schema = zod_1.z.object({
        requestId: zod_1.z.string().min(1),
        status: zod_1.z.enum(['pending', 'completed', 'held_for_safeguarding', 'rejected']),
        resolutionNotes: zod_1.z.string().max(400).transform(sanitize).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid DPPA SAR review payload.');
    await db.collection('dataProtectionRequests').doc(parsed.data.requestId).update({
        status: parsed.data.status,
        reviewedBy: caller.fullName,
        reviewedAt: new Date().toISOString(),
        ...(parsed.data.resolutionNotes ? { resolutionNotes: parsed.data.resolutionNotes } : {}),
    });
    await writeAuditLog({
        action: `DPPA_REQUEST_${parsed.data.status.toUpperCase()}`,
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'dataProtectionRequests',
        targetId: parsed.data.requestId,
        details: parsed.data.resolutionNotes || `SAR status set to ${parsed.data.status}`,
    });
    return { ok: true };
});
// 30. purgeExpiredRetentionRecords
exports.purgeExpiredRetentionRecords = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['admin']);
    const settingsSnap = await db.collection('systemSettings').doc('cms').get();
    const settingsData = settingsSnap.data()?.payload || {};
    const membershipDays = Number(settingsData?.retentionDays?.membershipApps || 365);
    const cutoffMs = Date.now() - membershipDays * 24 * 60 * 60 * 1000;
    const cutoffTs = firestore_1.Timestamp.fromMillis(cutoffMs);
    const expiredApps = await db
        .collection('membershipApplications')
        .where('status', 'in', ['approved', 'rejected'])
        .where('updatedAt', '<', cutoffTs)
        .limit(50)
        .get();
    const batch = db.batch();
    expiredApps.docs.forEach((d) => batch.delete(d.ref));
    if (!expiredApps.empty) {
        await batch.commit();
    }
    await writeAuditLog({
        action: 'DPPA_RETENTION_SWEEP',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'membershipApplications',
        targetId: 'batch_sweep',
        details: `Purged ${expiredApps.size} archived membership applications older than ${membershipDays} days (safeguarding cases strictly retained).`,
    });
    return { purgedMembershipApplications: expiredApps.size };
});
// =========================================================================
// BCA ONLINE SKILLING LMS & ZOOM SERVER-TO-SERVER INTEGRATION
// =========================================================================
let cachedZoomToken = null;
function areZoomSecretsConfigured() {
    return Boolean(process.env.ZOOM_ACCOUNT_ID?.trim() &&
        process.env.ZOOM_CLIENT_ID?.trim() &&
        process.env.ZOOM_CLIENT_SECRET?.trim());
}
async function getZoomAccessToken() {
    if (!areZoomSecretsConfigured()) {
        throw new https_1.HttpsError('failed-precondition', 'Zoom Server-to-Server OAuth credentials are not configured in Cloud Functions Secret Manager.');
    }
    if (cachedZoomToken && Date.now() < cachedZoomToken.expiresAtMs - 60_000) {
        return cachedZoomToken.token;
    }
    const accountId = ZOOM_ACCOUNT_ID.value().trim();
    const clientId = ZOOM_CLIENT_ID.value().trim();
    const clientSecret = ZOOM_CLIENT_SECRET.value().trim();
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const response = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(accountId)}`, {
        method: 'POST',
        headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
        },
    });
    if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new https_1.HttpsError('unavailable', `Zoom OAuth authentication failed (${response.status}): ${errText.slice(0, 180)}`);
    }
    const payload = (await response.json());
    cachedZoomToken = {
        token: payload.access_token,
        expiresAtMs: Date.now() + (payload.expires_in || 3600) * 1000,
    };
    return payload.access_token;
}
function toUtcFromKampala(scheduledDate, startTimeKampala) {
    // Uganda observes East Africa Time (UTC+03:00 year-round, no DST)
    const parsed = new Date(`${scheduledDate}T${startTimeKampala}:00+03:00`);
    if (Number.isNaN(parsed.getTime())) {
        throw new https_1.HttpsError('invalid-argument', 'Invalid Kampala date or time format.');
    }
    return parsed.toISOString();
}
function maskDisplayNameForMinorCertificate(fullName, isMinor) {
    const clean = sanitize(fullName);
    if (!isMinor)
        return clean;
    const parts = clean.split(' ').filter(Boolean);
    if (parts.length <= 1)
        return `${parts[0]?.[0] || 'B'}.`;
    return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}
async function assertCourseInstructorOrManager(caller, courseId) {
    if (caller.role === 'admin' || caller.role === 'learning_manager')
        return;
    if (!caller.instructorAuthorized) {
        throw new https_1.HttpsError('permission-denied', 'Instructor authorization required.');
    }
    const [assignSnap, courseSnap] = await Promise.all([
        db.collection('instructorAssignments').doc(`${courseId}_${caller.uid}`).get(),
        db.collection('courses').doc(courseId).get(),
    ]);
    const isAssignedDoc = assignSnap.exists && assignSnap.data()?.status === 'active';
    const courseData = courseSnap.data();
    const isCourseOwner = courseSnap.exists &&
        (courseData?.createdBy === caller.uid ||
            (Array.isArray(courseData?.instructorIds) && courseData.instructorIds.includes(caller.uid)));
    if (!isAssignedDoc && !isCourseOwner) {
        throw new https_1.HttpsError('permission-denied', 'You are not assigned as an instructor on this course.');
    }
}
async function recalculateCourseProgressAndIssue(courseId, userId) {
    const [lessonsSnap, progressSnap, enrollSnap, courseSnap, userSnap, assessmentsSnap, attemptsSnap, submissionsSnap] = await Promise.all([
        db.collection('courseLessons').where('courseId', '==', courseId).where('status', '==', 'published').get(),
        db.collection('lessonProgress').where('courseId', '==', courseId).where('userId', '==', userId).get(),
        db.collection('courseEnrollments').doc(`${courseId}_${userId}`).get(),
        db.collection('courses').doc(courseId).get(),
        db.collection('users').doc(userId).get(),
        db.collection('assessments').where('courseId', '==', courseId).where('status', '==', 'published').get(),
        db.collection('assessmentAttempts').where('courseId', '==', courseId).where('userId', '==', userId).get(),
        db.collection('assignmentSubmissions').where('courseId', '==', courseId).where('userId', '==', userId).get(),
    ]);
    if (!enrollSnap.exists)
        return { progressPercent: 0, completedCount: 0, totalCount: 0, allAssessmentsPassed: false };
    const requiredLessons = lessonsSnap.docs.filter((d) => d.data().isRequired !== false);
    const targetLessons = requiredLessons.length > 0 ? requiredLessons : lessonsSnap.docs;
    const totalCount = targetLessons.length;
    const completedLessonIds = new Set(progressSnap.docs.filter((d) => d.data().completed === true).map((d) => d.data().lessonId));
    const completedCount = targetLessons.filter((d) => completedLessonIds.has(d.id)).length;
    const totalMinutes = Math.round(progressSnap.docs.reduce((sum, d) => sum + Number(d.data().watchedSeconds || 0), 0) / 60);
    const progressPercent = totalCount === 0 ? 0 : Math.min(100, Math.round((completedCount / totalCount) * 100));
    const requiredAssessments = assessmentsSnap.docs.filter((d) => d.data().isRequired !== false && d.data().assessmentType !== 'pre_course');
    const allAssessmentsPassed = requiredAssessments.every((aDoc) => {
        const a = aDoc.data();
        const passMark = Number(a.passMarkPercent ?? 70);
        if (a.assessmentType === 'written_assignment' || a.assessmentType === 'file_assignment') {
            return submissionsSnap.docs.some((sDoc) => {
                const s = sDoc.data();
                return s.assessmentId === aDoc.id && s.status === 'graded' && Number(s.scorePercent ?? 0) >= passMark;
            });
        }
        return attemptsSnap.docs.some((attDoc) => {
            const att = attDoc.data();
            return att.assessmentId === aDoc.id && att.passed === true;
        });
    });
    const isCourseCompleted = progressPercent === 100 && allAssessmentsPassed;
    const updatePayload = {
        progressPercent,
        completedLessonsCount: completedCount,
        totalLessonsCount: totalCount,
        learningMinutes: totalMinutes,
        allAssessmentsPassed,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    };
    if (isCourseCompleted && enrollSnap.data()?.status !== 'completed') {
        updatePayload.status = 'completed';
        updatePayload.completedAt = new Date().toISOString();
    }
    await enrollSnap.ref.update(updatePayload);
    if (isCourseCompleted) {
        const existingCert = await db.collection('certificates').doc(`${courseId}_${userId}`).get();
        if (!existingCert.exists && courseSnap.exists && userSnap.exists) {
            const courseData = courseSnap.data();
            const userData = userSnap.data();
            const isMinor = userData.ageCategory === 'child_5_17' || Number(userData.calculatedAge || 18) < 18;
            const year = new Date().getFullYear();
            const rand = (0, crypto_1.randomInt)(1000, 10000);
            const certificateNumber = `BCA-CERT-${year}-${rand}`;
            const qrToken = `CERTQR-${(0, crypto_1.randomBytes)(5).toString('hex').toUpperCase()}`;
            const completionDate = new Date().toISOString().slice(0, 10);
            const learnerDisplayName = maskDisplayNameForMinorCertificate(userData.fullName || 'BCA Learner', isMinor);
            const instructorSignatory = Array.isArray(courseData.instructorNames) && courseData.instructorNames[0]
                ? String(courseData.instructorNames[0])
                : 'BCA Lead Instructor';
            await db.runTransaction(async (tx) => {
                tx.set(db.collection('certificates').doc(`${courseId}_${userId}`), {
                    id: `${courseId}_${userId}`,
                    certificateNumber,
                    courseId,
                    courseTitle: courseData.title,
                    userId,
                    learnerDisplayName,
                    completionDate,
                    instructorSignatory,
                    learningManagerSignatory: 'BCA Uganda Learning Department',
                    qrToken,
                    status: 'issued',
                    issuedAt: new Date().toISOString(),
                    updatedAt: firestore_1.FieldValue.serverTimestamp(),
                });
                tx.set(db.collection('certificateVerifications').doc(certificateNumber), {
                    certificateNumber,
                    courseTitle: courseData.title,
                    learnerDisplayName,
                    completionDate,
                    instructorSignatory,
                    status: 'issued',
                    qrToken,
                    updatedAt: firestore_1.FieldValue.serverTimestamp(),
                });
            });
            await db.collection('learningNotifications').add({
                userId,
                courseId,
                title: 'Digital Certificate Issued',
                message: `Congratulations! Your certificate ${certificateNumber} for ${courseData.title} is ready to download.`,
                category: 'certificate',
                read: false,
                createdAt: firestore_1.FieldValue.serverTimestamp(),
            });
        }
    }
    return { progressPercent, completedCount, totalCount, allAssessmentsPassed };
}
// 30b. saveLessonProgress (Server-authoritative lesson watch/completion update)
exports.saveLessonProgress = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({
        courseId: zod_1.z.string().min(1).max(128),
        moduleId: zod_1.z.string().min(1).max(128),
        lessonId: zod_1.z.string().min(1).max(128),
        completed: zod_1.z.boolean().optional(),
        lastPositionSeconds: zod_1.z.number().min(0).max(86400).optional(),
        watchedSecondsDelta: zod_1.z.number().min(0).max(600).optional(),
        playbackSpeed: zod_1.z.number().min(0.25).max(4).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success) {
        throw new https_1.HttpsError('invalid-argument', 'Valid lesson progress payload is required.');
    }
    const d = parsed.data;
    const enrollSnap = await db.collection('courseEnrollments').doc(`${d.courseId}_${caller.uid}`).get();
    if (!enrollSnap.exists ||
        !['approved', 'enrolled', 'completed'].includes(String(enrollSnap.data()?.status || ''))) {
        throw new https_1.HttpsError('permission-denied', 'Active course enrolment is required to save lesson progress.');
    }
    const progressId = `${d.lessonId}_${caller.uid}`;
    const progressRef = db.collection('lessonProgress').doc(progressId);
    await db.runTransaction(async (tx) => {
        const existing = await tx.get(progressRef);
        const prevData = existing.data() || {};
        const prevWatched = Number(prevData.watchedSeconds || 0);
        const delta = Math.max(0, Math.round(d.watchedSecondsDelta || 0));
        const nextCompleted = Boolean(prevData.completed) || Boolean(d.completed);
        tx.set(progressRef, {
            id: progressId,
            courseId: d.courseId,
            moduleId: d.moduleId,
            lessonId: d.lessonId,
            userId: caller.uid,
            completed: nextCompleted,
            lastPositionSeconds: Math.max(0, Math.round(d.lastPositionSeconds ?? Number(prevData.lastPositionSeconds || 0))),
            watchedSeconds: prevWatched + delta,
            playbackSpeed: d.playbackSpeed ?? Number(prevData.playbackSpeed || 1),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        }, { merge: true });
    });
    return await recalculateCourseProgressAndIssue(d.courseId, caller.uid);
});
// 31. connectZoomConfiguration
exports.connectZoomConfiguration = (0, https_1.onCall)({ secrets: [ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET] }, async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['learning_manager', 'admin']);
    const schema = zod_1.z.object({
        hostUserIdOrEmail: zod_1.z.string().min(2).max(160).transform(sanitize),
        defaultTimezone: zod_1.z.literal('Africa/Kampala').default('Africa/Kampala'),
        minorSafeguardingLock: zod_1.z.boolean().default(true),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid Zoom host user ID or email is required.');
    const secretsConfigured = areZoomSecretsConfigured();
    const payload = {
        connected: secretsConfigured,
        secretsConfigured,
        hostUserIdOrEmail: parsed.data.hostUserIdOrEmail,
        defaultTimezone: 'Africa/Kampala',
        minorSafeguardingLock: parsed.data.minorSafeguardingLock,
        statusMessage: secretsConfigured
            ? 'Zoom Server-to-Server OAuth secrets detected. Run Test Connection to verify the host account.'
            : 'Zoom Server-to-Server OAuth secrets (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET) are not configured in Cloud Functions Secret Manager yet.',
        updatedBy: caller.fullName,
        updatedAt: new Date().toISOString(),
    };
    await db.collection('systemSettings').doc('zoomIntegration').set({
        key: 'zoomIntegration',
        status: 'published',
        payload,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        updatedBy: caller.uid,
    }, { merge: true });
    await writeAuditLog({
        action: 'ZOOM_CONFIG_UPDATED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'systemSettings',
        targetId: 'zoomIntegration',
        details: `Zoom host set to ${parsed.data.hostUserIdOrEmail}. Secrets configured: ${secretsConfigured}`,
    });
    return payload;
});
// 32. testZoomConnection
exports.testZoomConnection = (0, https_1.onCall)({ secrets: [ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET] }, async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['learning_manager', 'admin']);
    const secretsConfigured = areZoomSecretsConfigured();
    const settingSnap = await db.collection('systemSettings').doc('zoomIntegration').get();
    const existingPayload = settingSnap.data()?.payload || {};
    const hostUser = String(existingPayload.hostUserIdOrEmail || 'me');
    if (!secretsConfigured) {
        const payload = {
            ...existingPayload,
            connected: false,
            secretsConfigured: false,
            hostUserIdOrEmail: hostUser,
            defaultTimezone: 'Africa/Kampala',
            minorSafeguardingLock: true,
            lastTestedAt: new Date().toISOString(),
            statusMessage: 'Zoom API integration is not configured. Missing Cloud Functions Secret Manager keys (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET).',
            updatedAt: new Date().toISOString(),
        };
        await db.collection('systemSettings').doc('zoomIntegration').set({ key: 'zoomIntegration', status: 'published', payload, updatedAt: firestore_1.FieldValue.serverTimestamp(), updatedBy: caller.uid }, { merge: true });
        return payload;
    }
    const token = await getZoomAccessToken();
    const res = await fetch(`https://api.zoom.us/v2/users/${encodeURIComponent(hostUser)}`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new https_1.HttpsError('failed-precondition', `Zoom host verification failed (${res.status}): ${body.slice(0, 160)}`);
    }
    const zoomUser = (await res.json());
    const displayName = [zoomUser.first_name, zoomUser.last_name].filter(Boolean).join(' ') || zoomUser.email || hostUser;
    const payload = {
        ...existingPayload,
        connected: true,
        secretsConfigured: true,
        hostUserIdOrEmail: hostUser,
        verifiedHostDisplayName: displayName,
        defaultTimezone: 'Africa/Kampala',
        minorSafeguardingLock: true,
        lastTestedAt: new Date().toISOString(),
        statusMessage: `Connected to Zoom host ${displayName} (${zoomUser.email || hostUser}).`,
        updatedBy: caller.fullName,
        updatedAt: new Date().toISOString(),
    };
    await db.collection('systemSettings').doc('zoomIntegration').set({ key: 'zoomIntegration', status: 'published', payload, updatedAt: firestore_1.FieldValue.serverTimestamp(), updatedBy: caller.uid }, { merge: true });
    return payload;
});
// 33. createZoomMeeting
exports.createZoomMeeting = (0, https_1.onCall)({ secrets: [ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET] }, async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'mentor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({
        courseId: zod_1.z.string().min(1),
        moduleId: zod_1.z.string().optional(),
        title: zod_1.z.string().min(3).max(160).transform(sanitize),
        description: zod_1.z.string().max(800).transform(sanitize).default('Live interactive class session'),
        scheduledDate: zod_1.z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        startTimeKampala: zod_1.z.string().regex(/^\d{2}:\d{2}$/),
        durationMinutes: zod_1.z.number().int().min(15).max(240),
        isRecurring: zod_1.z.boolean().default(false),
        recurrenceRule: zod_1.z.string().max(120).optional(),
        manualJoinUrl: zod_1.z.string().url().optional(),
        manualPasscode: zod_1.z.string().max(24).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', parsed.error.issues[0]?.message || 'Invalid session payload.');
    const d = parsed.data;
    await assertCourseInstructorOrManager(caller, d.courseId);
    const courseSnap = await db.collection('courses').doc(d.courseId).get();
    if (!courseSnap.exists)
        throw new https_1.HttpsError('not-found', 'Course not found.');
    const courseData = courseSnap.data();
    const startsAtIso = toUtcFromKampala(d.scheduledDate, d.startTimeKampala);
    const sessionRef = db.collection('courseSessions').doc();
    const meetingRef = db.collection('zoomMeetings').doc();
    const secretRef = db.collection('zoomMeetingSecrets').doc(meetingRef.id);
    let zoomMeetingId = '';
    let joinUrl = '';
    let startUrl = '';
    let passcode = '';
    let mode = 'zoom_api';
    if (areZoomSecretsConfigured()) {
        const token = await getZoomAccessToken();
        const settingSnap = await db.collection('systemSettings').doc('zoomIntegration').get();
        const hostUser = String(settingSnap.data()?.payload?.hostUserIdOrEmail || 'me');
        const zoomRes = await fetch(`https://api.zoom.us/v2/users/${encodeURIComponent(hostUser)}/meetings`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                topic: `${courseData.title}: ${d.title}`,
                type: d.isRecurring ? 8 : 2,
                start_time: startsAtIso,
                duration: d.durationMinutes,
                timezone: 'Africa/Kampala',
                agenda: d.description,
                settings: {
                    waiting_room: true,
                    join_before_host: false,
                    mute_upon_entry: true,
                    auto_recording: 'none',
                    meeting_authentication: false,
                },
            }),
        });
        if (!zoomRes.ok) {
            const errBody = await zoomRes.text().catch(() => '');
            throw new https_1.HttpsError('unavailable', `Zoom API failed to create meeting (${zoomRes.status}): ${errBody.slice(0, 180)}`);
        }
        const created = (await zoomRes.json());
        zoomMeetingId = String(created.id);
        joinUrl = created.join_url;
        startUrl = created.start_url;
        passcode = created.password || '';
        mode = 'zoom_api';
    }
    else if (d.manualJoinUrl) {
        mode = 'manual_fallback';
        zoomMeetingId = `MANUAL-${Date.now()}`;
        joinUrl = d.manualJoinUrl;
        startUrl = d.manualJoinUrl;
        passcode = d.manualPasscode || '';
    }
    else {
        throw new https_1.HttpsError('failed-precondition', 'Zoom Server-to-Server OAuth credentials are not configured. Configure Zoom secrets in Learning Manager settings or supply a manual Zoom meeting link fallback.');
    }
    await db.runTransaction(async (tx) => {
        tx.set(sessionRef, {
            id: sessionRef.id,
            courseId: d.courseId,
            courseTitle: courseData.title,
            moduleId: d.moduleId || null,
            title: d.title,
            description: d.description,
            instructorUid: caller.uid,
            instructorName: caller.fullName,
            scheduledDate: d.scheduledDate,
            startTimeKampala: d.startTimeKampala,
            startsAtIso,
            durationMinutes: d.durationMinutes,
            timezone: 'Africa/Kampala',
            zoomMeetingDocId: meetingRef.id,
            isRecurring: d.isRecurring,
            recurrenceRule: d.recurrenceRule || null,
            status: 'scheduled',
            createdBy: caller.uid,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.set(meetingRef, {
            id: meetingRef.id,
            courseId: d.courseId,
            sessionId: sessionRef.id,
            zoomMeetingId,
            topic: d.title,
            startTimeUtc: startsAtIso,
            durationMinutes: d.durationMinutes,
            timezone: 'Africa/Kampala',
            hostIdentity: caller.fullName,
            status: 'scheduled',
            waitingRoom: true,
            joinBeforeHost: false,
            recordingEnabled: false,
            participantRestrictionsApplied: true,
            passcodeProtected: Boolean(passcode),
            mode,
            createdBy: caller.uid,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.set(secretRef, {
            meetingDocId: meetingRef.id,
            joinUrl,
            startUrl,
            passcode,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'ZOOM_MEETING_SCHEDULED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'courseSessions',
        targetId: sessionRef.id,
        details: `Scheduled ${mode} live class (${zoomMeetingId}) for ${d.scheduledDate} ${d.startTimeKampala} EAT.`,
    });
    return { sessionId: sessionRef.id, meetingDocId: meetingRef.id, zoomMeetingId, startsAtIso, mode };
});
// 34. updateZoomMeeting
exports.updateZoomMeeting = (0, https_1.onCall)({ secrets: [ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET] }, async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'mentor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({
        sessionId: zod_1.z.string().min(1),
        title: zod_1.z.string().min(3).max(160).transform(sanitize).optional(),
        scheduledDate: zod_1.z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        startTimeKampala: zod_1.z.string().regex(/^\d{2}:\d{2}$/).optional(),
        durationMinutes: zod_1.z.number().int().min(15).max(240).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid update parameters.');
    const sessionRef = db.collection('courseSessions').doc(parsed.data.sessionId);
    const sessionSnap = await sessionRef.get();
    if (!sessionSnap.exists)
        throw new https_1.HttpsError('not-found', 'Live session not found.');
    const sessionData = sessionSnap.data();
    await assertCourseInstructorOrManager(caller, sessionData.courseId);
    const nextDate = parsed.data.scheduledDate || sessionData.scheduledDate;
    const nextTime = parsed.data.startTimeKampala || sessionData.startTimeKampala;
    const nextIso = toUtcFromKampala(nextDate, nextTime);
    const nextDuration = parsed.data.durationMinutes || sessionData.durationMinutes;
    const nextTitle = parsed.data.title || sessionData.title;
    if (sessionData.zoomMeetingDocId) {
        const mRef = db.collection('zoomMeetings').doc(sessionData.zoomMeetingDocId);
        const mSnap = await mRef.get();
        if (mSnap.exists && mSnap.data()?.mode === 'zoom_api' && areZoomSecretsConfigured()) {
            const token = await getZoomAccessToken();
            await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(mSnap.data().zoomMeetingId)}`, {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    topic: nextTitle,
                    start_time: nextIso,
                    duration: nextDuration,
                    timezone: 'Africa/Kampala',
                }),
            });
        }
        await mRef.update({
            topic: nextTitle,
            startTimeUtc: nextIso,
            durationMinutes: nextDuration,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    }
    await sessionRef.update({
        title: nextTitle,
        scheduledDate: nextDate,
        startTimeKampala: nextTime,
        startsAtIso: nextIso,
        durationMinutes: nextDuration,
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    return { ok: true, startsAtIso: nextIso };
});
// 35. cancelZoomMeeting
exports.cancelZoomMeeting = (0, https_1.onCall)({ secrets: [ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET] }, async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'mentor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({ sessionId: zod_1.z.string().min(1), reason: zod_1.z.string().max(300).optional() });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'sessionId is required.');
    const sessionRef = db.collection('courseSessions').doc(parsed.data.sessionId);
    const sessionSnap = await sessionRef.get();
    if (!sessionSnap.exists)
        throw new https_1.HttpsError('not-found', 'Live session not found.');
    const sessionData = sessionSnap.data();
    await assertCourseInstructorOrManager(caller, sessionData.courseId);
    if (sessionData.zoomMeetingDocId) {
        const mRef = db.collection('zoomMeetings').doc(sessionData.zoomMeetingDocId);
        const mSnap = await mRef.get();
        if (mSnap.exists && mSnap.data()?.mode === 'zoom_api' && areZoomSecretsConfigured()) {
            const token = await getZoomAccessToken();
            await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(mSnap.data().zoomMeetingId)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
            }).catch(() => undefined);
        }
        await mRef.update({ status: 'cancelled', updatedAt: firestore_1.FieldValue.serverTimestamp() });
    }
    await sessionRef.update({ status: 'cancelled', updatedAt: firestore_1.FieldValue.serverTimestamp() });
    await writeAuditLog({
        action: 'ZOOM_MEETING_CANCELLED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'courseSessions',
        targetId: parsed.data.sessionId,
        details: parsed.data.reason ? sanitize(parsed.data.reason) : 'Live session cancelled.',
    });
    return { ok: true };
});
// 36. getAuthorizedMeetingDetails
exports.getAuthorizedMeetingDetails = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({ sessionId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'sessionId is required.');
    const sessionSnap = await db.collection('courseSessions').doc(parsed.data.sessionId).get();
    if (!sessionSnap.exists)
        throw new https_1.HttpsError('not-found', 'Live class session not found.');
    const session = sessionSnap.data();
    if (session.status === 'cancelled') {
        throw new https_1.HttpsError('failed-precondition', 'This live class session has been cancelled.');
    }
    let isHostOrManager = caller.role === 'admin' || caller.role === 'learning_manager';
    if (!isHostOrManager && caller.instructorAuthorized) {
        const assignSnap = await db.collection('instructorAssignments').doc(`${session.courseId}_${caller.uid}`).get();
        isHostOrManager = (assignSnap.exists && assignSnap.data()?.status === 'active') || session.instructorUid === caller.uid;
    }
    if (!isHostOrManager) {
        const enrollSnap = await db.collection('courseEnrollments').doc(`${session.courseId}_${caller.uid}`).get();
        if (!enrollSnap.exists || !['approved', 'enrolled', 'completed'].includes(enrollSnap.data()?.status)) {
            throw new https_1.HttpsError('permission-denied', 'Active enrolment in this course is required to join the live class.');
        }
    }
    if (!session.zoomMeetingDocId) {
        throw new https_1.HttpsError('failed-precondition', 'Meeting link has not been generated for this session.');
    }
    const [meetingSnap, secretSnap] = await Promise.all([
        db.collection('zoomMeetings').doc(session.zoomMeetingDocId).get(),
        db.collection('zoomMeetingSecrets').doc(session.zoomMeetingDocId).get(),
    ]);
    if (!meetingSnap.exists || !secretSnap.exists) {
        throw new https_1.HttpsError('not-found', 'Meeting credentials unavailable.');
    }
    const meeting = meetingSnap.data();
    const secret = secretSnap.data();
    return {
        sessionId: session.id,
        zoomMeetingId: meeting.zoomMeetingId,
        topic: session.title,
        startsAtIso: session.startsAtIso,
        durationMinutes: session.durationMinutes,
        timezone: 'Africa/Kampala',
        joinUrl: secret.joinUrl,
        passcode: secret.passcode || '',
        ...(isHostOrManager && secret.startUrl ? { startUrl: secret.startUrl } : {}),
        safeguardingNotice: 'Waiting Room is enabled and recording is disabled by default for minor safeguarding.',
    };
});
// 37. listCourseMeetings
exports.listCourseMeetings = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({ courseId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'courseId is required.');
    const isManager = caller.role === 'admin' || caller.role === 'learning_manager';
    if (!isManager) {
        const enrollSnap = await db.collection('courseEnrollments').doc(`${parsed.data.courseId}_${caller.uid}`).get();
        const isEnrolled = enrollSnap.exists && ['approved', 'enrolled', 'completed'].includes(enrollSnap.data()?.status);
        if (!isEnrolled) {
            await assertCourseInstructorOrManager(caller, parsed.data.courseId);
        }
    }
    const sessionsSnap = await db.collection('courseSessions').where('courseId', '==', parsed.data.courseId).get();
    return { sessions: sessionsSnap.docs.map((d) => ({ id: d.id, ...d.data() })) };
});
// 38. syncMeetingStatus
exports.syncMeetingStatus = (0, https_1.onCall)({ secrets: [ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET] }, async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'mentor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({ sessionId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'sessionId is required.');
    const sessionSnap = await db.collection('courseSessions').doc(parsed.data.sessionId).get();
    if (!sessionSnap.exists)
        throw new https_1.HttpsError('not-found', 'Session not found.');
    const session = sessionSnap.data();
    await assertCourseInstructorOrManager(caller, session.courseId);
    const meetingSnap = session.zoomMeetingDocId
        ? await db.collection('zoomMeetings').doc(session.zoomMeetingDocId).get()
        : null;
    if (!meetingSnap?.exists || meetingSnap.data()?.mode !== 'zoom_api' || !areZoomSecretsConfigured()) {
        return { ok: true, status: session.status, mode: meetingSnap?.data()?.mode || 'manual_fallback' };
    }
    const token = await getZoomAccessToken();
    const res = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(meetingSnap.data().zoomMeetingId)}`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok)
        throw new https_1.HttpsError('unavailable', 'Unable to sync meeting status from Zoom.');
    const zm = (await res.json());
    const nextStatus = zm.status === 'started' ? 'live' : zm.status === 'finished' ? 'completed' : 'scheduled';
    await sessionSnap.ref.update({ status: nextStatus, updatedAt: firestore_1.FieldValue.serverTimestamp() });
    await meetingSnap.ref.update({
        status: zm.status === 'started' ? 'started' : zm.status === 'finished' ? 'ended' : 'scheduled',
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    return { ok: true, status: nextStatus };
});
// 39. processZoomWebhook
exports.processZoomWebhook = (0, https_1.onRequest)({ secrets: [ZOOM_WEBHOOK_SECRET_TOKEN] }, async (req, res) => {
    const secretToken = ZOOM_WEBHOOK_SECRET_TOKEN.value().trim();
    if (!secretToken) {
        res.status(503).json({ error: 'Zoom webhook secret not configured.' });
        return;
    }
    const body = req.body;
    // Endpoint validation handshake required by Zoom
    if (body?.event === 'endpoint.url_validation' && body.payload?.plainToken) {
        const encryptedToken = (0, crypto_1.createHmac)('sha256', secretToken).update(body.payload.plainToken).digest('hex');
        res.status(200).json({ plainToken: body.payload.plainToken, encryptedToken });
        return;
    }
    const signature = String(req.headers['x-zm-signature'] || '');
    const timestamp = String(req.headers['x-zm-request-timestamp'] || '');
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(body);
    const expectedSig = `v0=${(0, crypto_1.createHmac)('sha256', secretToken).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !(0, crypto_1.timingSafeEqual)(sigBuf, expBuf)) {
        res.status(401).json({ error: 'Invalid Zoom webhook signature.' });
        return;
    }
    const zoomId = body.payload?.object?.id ? String(body.payload.object.id) : '';
    if (zoomId) {
        const mQuery = await db.collection('zoomMeetings').where('zoomMeetingId', '==', zoomId).limit(1).get();
        if (!mQuery.empty) {
            const mDoc = mQuery.docs[0];
            const mData = mDoc.data();
            const sessionId = mData.sessionId;
            const courseId = mData.courseId || '';
            if (body.event === 'meeting.started') {
                await mDoc.ref.update({ status: 'started', updatedAt: firestore_1.FieldValue.serverTimestamp() });
                await db.collection('courseSessions').doc(sessionId).update({ status: 'live', updatedAt: firestore_1.FieldValue.serverTimestamp() });
            }
            else if (body.event === 'meeting.ended') {
                await mDoc.ref.update({ status: 'ended', updatedAt: firestore_1.FieldValue.serverTimestamp() });
                await db.collection('courseSessions').doc(sessionId).update({ status: 'completed', updatedAt: firestore_1.FieldValue.serverTimestamp() });
            }
            else if (body.event === 'meeting.deleted') {
                await mDoc.ref.update({ status: 'cancelled', updatedAt: firestore_1.FieldValue.serverTimestamp() });
                await db.collection('courseSessions').doc(sessionId).update({ status: 'cancelled', updatedAt: firestore_1.FieldValue.serverTimestamp() });
            }
            else if ((body.event === 'meeting.participant_joined' || body.event === 'meeting.participant_left') &&
                sessionId &&
                courseId) {
                const participant = body.payload?.object?.participant;
                const pEmail = typeof participant?.email === 'string' ? participant.email.trim().toLowerCase() : '';
                const pName = typeof participant?.user_name === 'string' ? sanitize(participant.user_name) : '';
                let matchedUid = '';
                let matchedLearnerName = pName || 'BCA Learner';
                if (pEmail) {
                    const uSnap = await db.collection('users').where('email', '==', pEmail).limit(1).get();
                    if (!uSnap.empty) {
                        matchedUid = uSnap.docs[0].id;
                        matchedLearnerName = String(uSnap.docs[0].data().fullName || matchedLearnerName);
                    }
                }
                if (!matchedUid && pName) {
                    const enrollsSnap = await db.collection('courseEnrollments').where('courseId', '==', courseId).get();
                    const normalizedTarget = pName.toLowerCase();
                    const matchedEnroll = enrollsSnap.docs.find((ed) => String(ed.data().learnerName || '').trim().toLowerCase() === normalizedTarget);
                    if (matchedEnroll) {
                        matchedUid = String(matchedEnroll.data().userId || '');
                        matchedLearnerName = String(matchedEnroll.data().learnerName || matchedLearnerName);
                    }
                }
                if (matchedUid) {
                    const attId = `${sessionId}_${matchedUid}`;
                    await db.collection('sessionAttendance').doc(attId).set({
                        id: attId,
                        sessionId,
                        courseId,
                        userId: matchedUid,
                        learnerName: matchedLearnerName,
                        status: 'present',
                        markedBy: 'zoom_webhook',
                        markedByName: 'Zoom Attendance Sync',
                        notes: body.event === 'meeting.participant_joined' ? 'Joined live Zoom session' : 'Left live Zoom session',
                        recordedAt: firestore_1.FieldValue.serverTimestamp(),
                        updatedAt: firestore_1.FieldValue.serverTimestamp(),
                    }, { merge: true });
                }
            }
        }
    }
    res.status(200).json({ received: true });
});
// 40. submitCourseForApproval & 41. reviewCoursePublication
exports.submitCourseForApproval = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'mentor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({ courseId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'courseId is required.');
    await assertCourseInstructorOrManager(caller, parsed.data.courseId);
    await db.collection('courses').doc(parsed.data.courseId).update({
        status: 'pending_approval',
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await writeAuditLog({
        action: 'COURSE_SUBMITTED_FOR_APPROVAL',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'courses',
        targetId: parsed.data.courseId,
        details: 'Course submitted for Learning Manager review.',
    });
    return { ok: true, status: 'pending_approval' };
});
exports.reviewCoursePublication = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['learning_manager', 'admin']);
    const schema = zod_1.z.object({
        courseId: zod_1.z.string().min(1),
        status: zod_1.z.enum(['published', 'unpublished', 'archived', 'draft']),
        approvalNotes: zod_1.z.string().max(400).transform(sanitize).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid publication decision.');
    const courseRef = db.collection('courses').doc(parsed.data.courseId);
    const courseSnap = await courseRef.get();
    if (!courseSnap.exists)
        throw new https_1.HttpsError('not-found', 'Course not found.');
    const courseData = courseSnap.data();
    await courseRef.update({
        status: parsed.data.status,
        approvedBy: caller.fullName,
        ...(parsed.data.approvalNotes ? { approvalNotes: parsed.data.approvalNotes } : {}),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    if (courseData.createdBy) {
        await db.collection('learningNotifications').add({
            userId: courseData.createdBy,
            courseId: parsed.data.courseId,
            title: `Course ${parsed.data.status.replace('_', ' ')}`,
            message: `Course "${courseData.title}" status updated to ${parsed.data.status}.${parsed.data.approvalNotes ? ` Notes: ${parsed.data.approvalNotes}` : ''}`,
            category: 'announcement',
            read: false,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
        });
    }
    await writeAuditLog({
        action: `COURSE_STATUS_${parsed.data.status.toUpperCase()}`,
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'courses',
        targetId: parsed.data.courseId,
        details: `Course set to ${parsed.data.status}.`,
    });
    return { ok: true, status: parsed.data.status };
});
// 42. assignCourseInstructor (Explicit Mentor -> Instructor authorization supported)
exports.assignCourseInstructor = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['learning_manager', 'admin']);
    const schema = zod_1.z.object({
        courseId: zod_1.z.string().min(1),
        instructorUid: zod_1.z.string().min(1),
        roleType: zod_1.z.enum(['lead_instructor', 'co_instructor']).default('lead_instructor'),
        authorizeMentorForInstruction: zod_1.z.boolean().default(true),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'courseId and instructorUid are required.');
    const { courseId, instructorUid, roleType, authorizeMentorForInstruction } = parsed.data;
    const [courseSnap, targetUserSnap] = await Promise.all([
        db.collection('courses').doc(courseId).get(),
        db.collection('users').doc(instructorUid).get(),
    ]);
    if (!courseSnap.exists || !targetUserSnap.exists) {
        throw new https_1.HttpsError('not-found', 'Course or target instructor account not found.');
    }
    const targetUser = targetUserSnap.data();
    if (targetUser.role === 'mentor' && !authorizeMentorForInstruction && !targetUser.instructorAuthorized) {
        throw new https_1.HttpsError('failed-precondition', 'Mentors require explicit instructor authorization before assignment.');
    }
    if (targetUser.role === 'mentor' && authorizeMentorForInstruction) {
        await targetUserSnap.ref.update({ instructorAuthorized: true, updatedAt: firestore_1.FieldValue.serverTimestamp() });
        await adminAuth
            .setCustomUserClaims(instructorUid, {
            role: targetUser.role,
            safeguardingCleared: Boolean(targetUser.safeguardingCleared),
            instructorAuthorized: true,
        })
            .catch(() => undefined);
    }
    const courseData = courseSnap.data();
    const existingIds = Array.isArray(courseData.instructorIds) ? courseData.instructorIds : [];
    const existingNames = Array.isArray(courseData.instructorNames) ? courseData.instructorNames : [];
    const nextIds = existingIds.includes(instructorUid) ? existingIds : [...existingIds, instructorUid];
    const nextNames = existingNames.includes(targetUser.fullName) ? existingNames : [...existingNames, targetUser.fullName];
    await db.runTransaction(async (tx) => {
        tx.set(db.collection('instructorAssignments').doc(`${courseId}_${instructorUid}`), {
            id: `${courseId}_${instructorUid}`,
            courseId,
            courseTitle: courseData.title,
            instructorUid,
            instructorName: targetUser.fullName,
            roleType,
            assignedBy: caller.uid,
            assignedByName: caller.fullName,
            status: 'active',
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.update(courseSnap.ref, {
            instructorIds: nextIds,
            instructorNames: nextNames,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'INSTRUCTOR_ASSIGNED_TO_COURSE',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'courses',
        targetId: courseId,
        details: `Assigned ${targetUser.fullName} (${roleType}) to ${courseData.title}`,
    });
    return { ok: true };
});
// 43. applyOrEnrollCourse (Age Eligibility + Minor Guardian Consent + Capacity Enforcement)
exports.applyOrEnrollCourse = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({ courseId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'courseId is required.');
    const { courseId } = parsed.data;
    const userSnap = await db.collection('users').doc(caller.uid).get();
    if (!userSnap.exists)
        throw new https_1.HttpsError('not-found', 'User account not found.');
    const userData = userSnap.data();
    const isMinor = userData.ageCategory === 'child_5_17' || Number(userData.calculatedAge || 18) < 18;
    if (isMinor && userData.status !== 'active') {
        throw new https_1.HttpsError('failed-precondition', 'Verified guardian consent is required before a minor can enrol in courses.');
    }
    let resultStatus = 'enrolled';
    await db.runTransaction(async (tx) => {
        const courseRef = db.collection('courses').doc(courseId);
        const courseSnap = await tx.get(courseRef);
        if (!courseSnap.exists)
            throw new https_1.HttpsError('not-found', 'Course not found.');
        const course = courseSnap.data();
        if (course.status !== 'published') {
            throw new https_1.HttpsError('failed-precondition', 'This course is not open for enrolment.');
        }
        if (course.ageEligibility === 'children_5_17' && !isMinor) {
            throw new https_1.HttpsError('failed-precondition', 'This course is tailored exclusively for boys aged 5–17.');
        }
        if ((course.ageEligibility === 'young_adults_18_35' || course.ageEligibility === 'adults_18_plus') && isMinor) {
            throw new https_1.HttpsError('failed-precondition', 'Age eligibility requires participants to be 18 or older.');
        }
        const capacity = Number(course.enrolmentCapacity || 100);
        const enrolled = Number(course.enrolledCount || 0);
        if (enrolled >= capacity) {
            throw new https_1.HttpsError('failed-precondition', 'Course enrolment capacity has been reached.');
        }
        const enrollRef = db.collection('courseEnrollments').doc(`${courseId}_${caller.uid}`);
        const existingEnroll = await tx.get(enrollRef);
        if (existingEnroll.exists && ['enrolled', 'approved', 'completed', 'pending'].includes(existingEnroll.data()?.status)) {
            resultStatus = existingEnroll.data().status;
            return;
        }
        resultStatus = course.learningFormat === 'self_paced' ? 'enrolled' : 'pending';
        tx.set(enrollRef, {
            id: `${courseId}_${caller.uid}`,
            courseId,
            courseTitle: course.title,
            userId: caller.uid,
            learnerName: userData.fullName || caller.fullName,
            learnerDistrict: userData.district || 'Kampala',
            ageCategory: userData.ageCategory || 'young_adult_18_35',
            isMinor,
            guardianConsentVerified: isMinor ? userData.status === 'active' : true,
            status: resultStatus,
            progressPercent: 0,
            completedLessonsCount: 0,
            totalLessonsCount: 0,
            learningMinutes: 0,
            enrolledAt: new Date().toISOString(),
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        if (resultStatus === 'enrolled') {
            tx.update(courseRef, { enrolledCount: firestore_1.FieldValue.increment(1), updatedAt: firestore_1.FieldValue.serverTimestamp() });
        }
    });
    await db.collection('learningNotifications').add({
        userId: caller.uid,
        courseId,
        title: resultStatus === 'enrolled' ? 'Course Enrolment Confirmed' : 'Enrolment Request Received',
        message: resultStatus === 'enrolled'
            ? 'You are enrolled and can start your lessons immediately.'
            : 'Your enrolment request is awaiting Learning Manager approval.',
        category: 'enrolment',
        read: false,
        createdAt: firestore_1.FieldValue.serverTimestamp(),
    });
    return { status: resultStatus };
});
// 44. reviewCourseEnrollment
exports.reviewCourseEnrollment = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['learning_manager', 'admin']);
    const schema = zod_1.z.object({
        enrollmentId: zod_1.z.string().min(1),
        decision: zod_1.z.enum(['approved', 'rejected']),
        reason: zod_1.z.string().max(300).transform(sanitize).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid enrolment review payload.');
    let courseTitle = '';
    let userId = '';
    let courseId = '';
    await db.runTransaction(async (tx) => {
        const ref = db.collection('courseEnrollments').doc(parsed.data.enrollmentId);
        const snap = await tx.get(ref);
        if (!snap.exists)
            throw new https_1.HttpsError('not-found', 'Enrolment not found.');
        const data = snap.data();
        courseTitle = data.courseTitle;
        userId = data.userId;
        courseId = data.courseId;
        const nextStatus = parsed.data.decision === 'approved' ? 'enrolled' : 'rejected';
        tx.update(ref, {
            status: nextStatus,
            ...(parsed.data.reason ? { rejectionReason: parsed.data.reason } : {}),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        if (parsed.data.decision === 'approved' && data.status === 'pending') {
            tx.update(db.collection('courses').doc(courseId), {
                enrolledCount: firestore_1.FieldValue.increment(1),
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            });
        }
    });
    await db.collection('learningNotifications').add({
        userId,
        courseId,
        title: parsed.data.decision === 'approved' ? 'Enrolment Approved' : 'Enrolment Update',
        message: parsed.data.decision === 'approved'
            ? `Your enrolment in ${courseTitle} is approved.`
            : `Your enrolment in ${courseTitle} was declined.${parsed.data.reason ? ` Reason: ${parsed.data.reason}` : ''}`,
        category: 'enrolment',
        read: false,
        createdAt: firestore_1.FieldValue.serverTimestamp(),
    });
    return { ok: true };
});
// 45. getAuthorizedMediaUrl
exports.getAuthorizedMediaUrl = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({ assetId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'assetId is required.');
    const assetSnap = await db.collection('courseAssets').doc(parsed.data.assetId).get();
    if (!assetSnap.exists)
        throw new https_1.HttpsError('not-found', 'Asset not found.');
    const asset = assetSnap.data();
    if (asset.visibility !== 'course_thumbnail') {
        const isManager = caller.role === 'admin' || caller.role === 'learning_manager';
        if (!isManager) {
            const enrollSnap = await db.collection('courseEnrollments').doc(`${asset.courseId}_${caller.uid}`).get();
            const enrolled = enrollSnap.exists && ['approved', 'enrolled', 'completed'].includes(enrollSnap.data()?.status);
            if (!enrolled) {
                await assertCourseInstructorOrManager(caller, asset.courseId);
            }
        }
    }
    try {
        const file = (0, storage_1.getStorage)().bucket().file(asset.storagePath);
        const [signedUrl] = await file.getSignedUrl({
            action: 'read',
            expires: Date.now() + 15 * 60 * 1000,
        });
        return { url: signedUrl, mimeType: asset.mimeType, storagePath: asset.storagePath };
    }
    catch {
        return { url: null, mimeType: asset.mimeType, storagePath: asset.storagePath };
    }
});
// 46. upsertAssessmentQuestion (Separates question prompt from backend answer key)
exports.upsertAssessmentQuestion = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'mentor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({
        questionId: zod_1.z.string().optional(),
        assessmentId: zod_1.z.string().min(1),
        courseId: zod_1.z.string().min(1),
        orderIndex: zod_1.z.number().int().min(1),
        questionType: zod_1.z.enum(['mcq', 'true_false', 'short_answer', 'written']),
        prompt: zod_1.z.string().min(4).max(1000).transform(sanitize),
        options: zod_1.z.array(zod_1.z.string().max(300)).max(6).optional(),
        points: zod_1.z.number().int().min(1).max(100),
        correctOptionIndex: zod_1.z.number().int().min(0).max(5).optional(),
        correctBoolean: zod_1.z.boolean().optional(),
        expectedKeywords: zod_1.z.array(zod_1.z.string().max(80)).max(10).optional(),
        explanation: zod_1.z.string().max(500).transform(sanitize).optional(),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid question payload.');
    const d = parsed.data;
    await assertCourseInstructorOrManager(caller, d.courseId);
    const qRef = d.questionId ? db.collection('assessmentQuestions').doc(d.questionId) : db.collection('assessmentQuestions').doc();
    const keyRef = db.collection('assessmentAnswerKeys').doc(qRef.id);
    await db.runTransaction(async (tx) => {
        tx.set(qRef, {
            id: qRef.id,
            assessmentId: d.assessmentId,
            courseId: d.courseId,
            orderIndex: d.orderIndex,
            questionType: d.questionType,
            prompt: d.prompt,
            options: d.options || [],
            points: d.points,
            createdBy: caller.uid,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        }, { merge: true });
        tx.set(keyRef, {
            questionId: qRef.id,
            assessmentId: d.assessmentId,
            courseId: d.courseId,
            ...(d.correctOptionIndex !== undefined ? { correctOptionIndex: d.correctOptionIndex } : {}),
            ...(d.correctBoolean !== undefined ? { correctBoolean: d.correctBoolean } : {}),
            ...(d.expectedKeywords ? { expectedKeywords: d.expectedKeywords } : {}),
            ...(d.explanation ? { explanation: d.explanation } : {}),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    return { questionId: qRef.id };
});
// 47. submitAssessmentAttempt (Server-side Auto-Grading)
exports.submitAssessmentAttempt = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    const schema = zod_1.z.object({
        assessmentId: zod_1.z.string().min(1),
        courseId: zod_1.z.string().min(1),
        answers: zod_1.z.record(zod_1.z.string(), zod_1.z.union([zod_1.z.string(), zod_1.z.number(), zod_1.z.boolean()])),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Invalid assessment submission.');
    const { assessmentId, courseId, answers } = parsed.data;
    const enrollSnap = await db.collection('courseEnrollments').doc(`${courseId}_${caller.uid}`).get();
    if (!enrollSnap.exists || !['approved', 'enrolled', 'completed'].includes(enrollSnap.data()?.status)) {
        throw new https_1.HttpsError('permission-denied', 'Enrolment in this course is required.');
    }
    const [assessmentSnap, questionsSnap, keysSnap, prevAttemptsSnap] = await Promise.all([
        db.collection('assessments').doc(assessmentId).get(),
        db.collection('assessmentQuestions').where('assessmentId', '==', assessmentId).get(),
        db.collection('assessmentAnswerKeys').where('assessmentId', '==', assessmentId).get(),
        db.collection('assessmentAttempts').where('assessmentId', '==', assessmentId).where('userId', '==', caller.uid).get(),
    ]);
    if (!assessmentSnap.exists)
        throw new https_1.HttpsError('not-found', 'Assessment not found.');
    const assessment = assessmentSnap.data();
    const maxAttempts = Number(assessment.maxAttempts || 3);
    if (prevAttemptsSnap.size >= maxAttempts) {
        throw new https_1.HttpsError('failed-precondition', `Maximum attempt limit (${maxAttempts}) reached.`);
    }
    const keyByQid = new Map(keysSnap.docs.map((d) => [d.id, d.data()]));
    let totalPoints = 0;
    let earnedPoints = 0;
    let hasManualQuestion = false;
    for (const qDoc of questionsSnap.docs) {
        const q = qDoc.data();
        const pts = Number(q.points || 1);
        totalPoints += pts;
        const key = keyByQid.get(qDoc.id);
        const ans = answers[qDoc.id];
        if (q.questionType === 'mcq' && key && Number(ans) === Number(key.correctOptionIndex)) {
            earnedPoints += pts;
        }
        else if (q.questionType === 'true_false' && key && Boolean(ans) === Boolean(key.correctBoolean)) {
            earnedPoints += pts;
        }
        else if (q.questionType === 'short_answer' && key && Array.isArray(key.expectedKeywords) && typeof ans === 'string') {
            const lower = ans.toLowerCase();
            if (key.expectedKeywords.some((kw) => lower.includes(String(kw).toLowerCase()))) {
                earnedPoints += pts;
            }
        }
        else if (q.questionType === 'written') {
            hasManualQuestion = true;
        }
    }
    const scorePercent = totalPoints === 0 ? 100 : Math.round((earnedPoints / totalPoints) * 100);
    const passMark = Number(assessment.passMarkPercent || 70);
    const passed = !hasManualQuestion && scorePercent >= passMark;
    const attemptRef = db.collection('assessmentAttempts').doc();
    await attemptRef.set({
        id: attemptRef.id,
        assessmentId,
        courseId,
        userId: caller.uid,
        learnerName: caller.fullName,
        attemptNumber: prevAttemptsSnap.size + 1,
        answers,
        scorePercent,
        earnedPoints,
        totalPoints,
        passed,
        status: hasManualQuestion ? 'submitted' : 'graded',
        submittedAt: firestore_1.FieldValue.serverTimestamp(),
        ...(hasManualQuestion ? {} : { gradedAt: firestore_1.FieldValue.serverTimestamp(), gradedBy: 'Auto-Grader' }),
    });
    if (!hasManualQuestion) {
        await recalculateCourseProgressAndIssue(courseId, caller.uid);
    }
    return { attemptId: attemptRef.id, scorePercent, earnedPoints, totalPoints, passed };
});
// 48. gradeAssignmentSubmission
exports.gradeAssignmentSubmission = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'mentor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({
        submissionId: zod_1.z.string().min(1),
        scorePercent: zod_1.z.number().min(0).max(100),
        instructorFeedback: zod_1.z.string().min(2).max(1000).transform(sanitize),
        requestResubmit: zod_1.z.boolean().default(false),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid grade and feedback required.');
    const subRef = db.collection('assignmentSubmissions').doc(parsed.data.submissionId);
    const subSnap = await subRef.get();
    if (!subSnap.exists)
        throw new https_1.HttpsError('not-found', 'Assignment submission not found.');
    const sub = subSnap.data();
    await assertCourseInstructorOrManager(caller, sub.courseId);
    const nextStatus = parsed.data.requestResubmit ? 'resubmit_requested' : 'graded';
    await subRef.update({
        status: nextStatus,
        scorePercent: parsed.data.scorePercent,
        instructorFeedback: parsed.data.instructorFeedback,
        gradedBy: caller.fullName,
        gradedAt: firestore_1.FieldValue.serverTimestamp(),
    });
    await db.collection('learningNotifications').add({
        userId: sub.userId,
        courseId: sub.courseId,
        title: nextStatus === 'graded' ? 'Assignment Graded' : 'Resubmission Requested',
        message: `Your assignment was reviewed (${parsed.data.scorePercent}%). Feedback: ${parsed.data.instructorFeedback}`,
        category: 'assessment',
        read: false,
        createdAt: firestore_1.FieldValue.serverTimestamp(),
    });
    if (nextStatus === 'graded') {
        await recalculateCourseProgressAndIssue(sub.courseId, sub.userId);
    }
    return { ok: true, status: nextStatus };
});
// 49. issueCourseCertificate & 50. revokeCourseCertificate
exports.issueCourseCertificate = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['learning_manager', 'admin']);
    const schema = zod_1.z.object({ courseId: zod_1.z.string().min(1), userId: zod_1.z.string().min(1) });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'courseId and userId required.');
    const [courseSnap, userSnap] = await Promise.all([
        db.collection('courses').doc(parsed.data.courseId).get(),
        db.collection('users').doc(parsed.data.userId).get(),
    ]);
    if (!courseSnap.exists || !userSnap.exists)
        throw new https_1.HttpsError('not-found', 'Course or learner not found.');
    const courseData = courseSnap.data();
    const userData = userSnap.data();
    const isMinor = userData.ageCategory === 'child_5_17' || Number(userData.calculatedAge || 18) < 18;
    const certificateNumber = `BCA-CERT-${new Date().getFullYear()}-${(0, crypto_1.randomInt)(1000, 10000)}`;
    const qrToken = `CERTQR-${(0, crypto_1.randomBytes)(5).toString('hex').toUpperCase()}`;
    const completionDate = new Date().toISOString().slice(0, 10);
    const learnerDisplayName = maskDisplayNameForMinorCertificate(userData.fullName || 'BCA Learner', isMinor);
    const instructorSignatory = Array.isArray(courseData.instructorNames) && courseData.instructorNames[0]
        ? String(courseData.instructorNames[0])
        : 'BCA Lead Instructor';
    await db.runTransaction(async (tx) => {
        tx.set(db.collection('certificates').doc(`${parsed.data.courseId}_${parsed.data.userId}`), {
            id: `${parsed.data.courseId}_${parsed.data.userId}`,
            certificateNumber,
            courseId: parsed.data.courseId,
            courseTitle: courseData.title,
            userId: parsed.data.userId,
            learnerDisplayName,
            completionDate,
            instructorSignatory,
            learningManagerSignatory: caller.fullName,
            qrToken,
            status: 'issued',
            issuedAt: new Date().toISOString(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.set(db.collection('certificateVerifications').doc(certificateNumber), {
            certificateNumber,
            courseTitle: courseData.title,
            learnerDisplayName,
            completionDate,
            instructorSignatory,
            status: 'issued',
            qrToken,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'LMS_CERTIFICATE_ISSUED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'certificates',
        targetId: certificateNumber,
        details: `Issued certificate ${certificateNumber} for course ${courseData.title}`,
    });
    return { certificateNumber, qrToken };
});
exports.revokeCourseCertificate = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['learning_manager', 'admin']);
    const schema = zod_1.z.object({
        certificateId: zod_1.z.string().min(1),
        reason: zod_1.z.string().min(5).max(300).transform(sanitize),
    });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'Valid certificateId and reason are required.');
    const certRef = db.collection('certificates').doc(parsed.data.certificateId);
    const certSnap = await certRef.get();
    if (!certSnap.exists)
        throw new https_1.HttpsError('not-found', 'Certificate not found.');
    const cert = certSnap.data();
    await db.runTransaction(async (tx) => {
        tx.update(certRef, {
            status: 'revoked',
            revokedReason: parsed.data.reason,
            revokedBy: caller.fullName,
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
        tx.update(db.collection('certificateVerifications').doc(cert.certificateNumber), {
            status: 'revoked',
            revokedAt: new Date().toISOString(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await writeAuditLog({
        action: 'LMS_CERTIFICATE_REVOKED',
        performedBy: caller.fullName,
        performedByRole: caller.role,
        targetEntity: 'certificates',
        targetId: cert.certificateNumber,
        details: `Revoked certificate ${cert.certificateNumber}: ${parsed.data.reason}`,
    });
    return { ok: true };
});
// 51. dispatchLiveClassReminders
exports.dispatchLiveClassReminders = (0, https_1.onCall)(async (request) => {
    const caller = await getCallerContext(request);
    assertRole(caller.role, ['instructor', 'learning_manager', 'admin']);
    const schema = zod_1.z.object({ sessionId: zod_1.z.string().min(1), leadTime: zod_1.z.enum(['24h', '1h', 'immediate']).default('1h') });
    const parsed = schema.safeParse(request.data);
    if (!parsed.success)
        throw new https_1.HttpsError('invalid-argument', 'sessionId required.');
    const sessionSnap = await db.collection('courseSessions').doc(parsed.data.sessionId).get();
    if (!sessionSnap.exists)
        throw new https_1.HttpsError('not-found', 'Session not found.');
    const session = sessionSnap.data();
    await assertCourseInstructorOrManager(caller, session.courseId);
    const enrollSnap = await db
        .collection('courseEnrollments')
        .where('courseId', '==', session.courseId)
        .where('status', 'in', ['enrolled', 'approved'])
        .get();
    const batch = db.batch();
    enrollSnap.docs.forEach((docSnap) => {
        const notifId = `rem_${session.id}_${parsed.data.leadTime}_${docSnap.data().userId}`;
        batch.set(db.collection('learningNotifications').doc(notifId), {
            id: notifId,
            userId: docSnap.data().userId,
            courseId: session.courseId,
            sessionId: session.id,
            title: `Live Class Reminder (${parsed.data.leadTime})`,
            message: `${session.title} starts ${session.scheduledDate} at ${session.startTimeKampala} (Kampala EAT).`,
            category: 'live_class_reminder',
            reminderLeadTime: parsed.data.leadTime,
            read: false,
            createdAt: firestore_1.FieldValue.serverTimestamp(),
        });
    });
    await batch.commit();
    return { notifiedCount: enrollSnap.size };
});
// 52. ensureUserProfile (Secure least-privileged post-authentication profile bootstrap)
exports.ensureUserProfile = (0, https_1.onCall)(async (request) => {
    if (!request.auth) {
        throw new https_1.HttpsError('unauthenticated', 'Authentication is required to initialize profile.');
    }
    if (request.auth.token.suspended === true) {
        throw new https_1.HttpsError('permission-denied', 'Account is suspended.');
    }
    const uid = request.auth.uid;
    const tokenEmail = typeof request.auth.token.email === 'string' ? request.auth.token.email : '';
    const emailVerified = Boolean(request.auth.token.email_verified);
    const displayNameRaw = typeof request.auth.token.name === 'string' && request.auth.token.name.trim().length >= 2
        ? request.auth.token.name
        : tokenEmail
            ? tokenEmail.split('@')[0]
            : 'BCA Member';
    const fullName = sanitize(displayNameRaw).slice(0, 80) || 'BCA Member';
    const phone = typeof request.auth.token.phone_number === 'string' ? request.auth.token.phone_number : undefined;
    const userRef = db.collection('users').doc(uid);
    const existingSnap = await userRef.get();
    if (existingSnap.exists) {
        const existingData = existingSnap.data() || {};
        if (existingData.status === 'suspended' || request.auth.token.suspended === true) {
            throw new https_1.HttpsError('permission-denied', 'Account is suspended.');
        }
        const patch = {};
        if (existingData.emailVerified !== emailVerified) {
            patch.emailVerified = emailVerified;
            patch.updatedAt = firestore_1.FieldValue.serverTimestamp();
            await userRef.update(patch);
        }
        return {
            created: false,
            profile: {
                ...existingData,
                uid,
                emailVerified,
            },
        };
    }
    const validRoles = [
        'boy',
        'guardian',
        'mentor',
        'partner',
        'coordinator',
        'instructor',
        'learning_manager',
        'admin',
    ];
    const claimRole = request.auth.token.role;
    const isBootstrapAdmin = tokenEmail.toLowerCase() === 'mukuladavid6@gmail.com' && emailVerified;
    const resolvedRole = isBootstrapAdmin
        ? 'admin'
        : claimRole && validRoles.includes(claimRole)
            ? claimRole
            : 'boy';
    // Least-privileged initial status: preserve verification & guardian consent gates for non-admin accounts
    const initialStatus = resolvedRole === 'admin'
        ? 'active'
        : resolvedRole === 'boy'
            ? 'pending_guardian_consent'
            : 'pending_vetting';
    const safeguardingCleared = resolvedRole === 'admin' || Boolean(request.auth.token.safeguardingCleared);
    const instructorAuthorized = resolvedRole === 'admin' ||
        resolvedRole === 'instructor' ||
        resolvedRole === 'learning_manager' ||
        Boolean(request.auth.token.instructorAuthorized);
    const newProfile = {
        uid,
        email: tokenEmail,
        fullName,
        ...(phone ? { phone } : {}),
        role: resolvedRole,
        status: initialStatus,
        ageCategory: resolvedRole === 'boy' ? 'child_5_17' : 'adult',
        safeguardingCleared,
        instructorAuthorized,
        emailVerified,
        district: 'Kampala',
        createdAt: firestore_1.FieldValue.serverTimestamp(),
        updatedAt: firestore_1.FieldValue.serverTimestamp(),
        createdBy: uid,
    };
    await userRef.set(newProfile);
    if (isBootstrapAdmin) {
        await adminAuth
            .setCustomUserClaims(uid, {
            role: 'admin',
            safeguardingCleared: true,
            instructorAuthorized: true,
        })
            .catch(() => undefined);
    }
    await writeAuditLog({
        action: 'USER_PROFILE_INITIALIZED',
        performedBy: fullName,
        performedByRole: resolvedRole,
        targetEntity: 'users',
        targetId: uid,
        details: `Initialized profile with least-privileged status ${initialStatus} and role ${resolvedRole}`,
    });
    return {
        created: true,
        profile: {
            ...newProfile,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        },
    };
});
//# sourceMappingURL=index.js.map