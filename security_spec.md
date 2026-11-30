# Boy Child Association Uganda — Security & Safeguarding Specification

## 1. Role & Permission Matrix

| Capability | Boy (5–17) Pending Consent | Boy (5–17) / Young Man (18–35) Active | Guardian | Mentor (Vetted) | Instructor (Authorized) | Partner | Coordinator (Standard) | Coordinator (Safeguarding Cleared) | Learning Manager | Admin |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| View Published Public CMS Content | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Edit Own Non-Privileged Profile (`affectedKeys` locked) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Change Own Role, Status, or Clearance | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Join Circle / Post Supervised Question | ❌ | ✅ | ❌ | Assigned Circles Only | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ |
| 1-on-1 Direct Message to Minors | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| View Linked Child Profile & Attendance | N/A | N/A | Verified & Consented Only | Assigned Circles Only | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ |
| Grant / Withdraw Minor Consent | ❌ | ❌ | Verified Only | ❌ | ❌ | ❌ | Audit | Audit | ❌ | ✅ |
| Verify Mentor Referees & Approve Mentors | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ |
| Manage LMS Drafts, Lessons, Quizzes & Zoom | ❌ | ❌ | ❌ | Explicit Auth Only | Assigned Courses Only | ❌ | ❌ | ❌ | ✅ | ✅ |
| Approve Courses, Enrolments & Certificates | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ |
| View / Triage `safeguardingCases` | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ (Unless Assigned) | ✅ | ❌ | ✅ |
| Write `auditLogs` Directly From Client | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ (Server Only) |
| Assign Roles / Suspend / Revoke Tokens | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |

## 2. Structural Data Invariants (Enforced in Firestore Rules, Storage Rules & Cloud Functions)

1. **Zero Self-Privilege Escalation & Suspension Revocation**: Creating `users/{uid}` from client is locked to `role in ['boy', 'guardian']`, `status in ['active', 'pending_guardian_consent']`, and `safeguardingCleared == false`. Owner updates use `affectedKeys().hasOnly(['fullName', 'district', 'town', 'schoolOrOccupation', 'interests', 'avatarUrl', 'updatedAt'])`. All role helpers require `isNotSuspended()` (`token.suspended != true` and `users/{uid}.status != 'suspended'`), and `suspendUserAccount` invokes `adminAuth.revokeRefreshTokens(targetUid)` plus cascading enrollment/membership suspension.
2. **Under-18 Guardian Consent Lock & Withdrawal Cascade**: Minors under 18 start in `status == 'pending_guardian_consent'`. Course enrolment, circle participation, and supervised questions require `status == 'active'` and `guardianConsentVerified == true`. Withdrawing consent writes an immutable `consentRecords` entry and atomically pauses minor `courseEnrollments`, `circleMemberships`, `memberProfiles`, and `membershipVerifications`.
3. **Verified Guardian Linking & Secret Code Protection**: `requestGuardianLink` stores only a salted SHA-256 hash (`verificationCodeHash`) on `guardianLinks`, stores the secret in backend-only `guardianLinkSecrets/{linkId}`, notifies only the child's account, and never returns plaintext verification codes to the requesting guardian.
4. **Assigned-Circle & Assigned-Course Isolation**: Mentors can read/list `memberProfiles`, `questions`, `sessions`, `attendance`, and `progressReports` ONLY for mentorship circles where they are listed in `leadMentorId` or `coMentorIds`. Mentors have zero blanket access to `eventRegistrations`. Instructors and learners can only access LMS lessons, private storage assets, and Zoom secrets for courses they are assigned to or actively enrolled in.
5. **Immutable Audit Trail & Server-Only Security Logs**: `auditLogs` forbids client `create`, `update`, and `delete` (`allow create, update, delete: if false;` with Admin SDK writes only), and `consentRecords` forbids `update` and `delete`.
6. **Schema Blueprints & Anti-Update-Gap**: All collections validate types, string sizes, ID formats, server timestamps (`request.time`), and `affectedKeys().hasOnly(...)` action branches.

## 3. Adversarial "Dirty Dozen" Verification Cases

1. **Self-Admin Promotion**: Boy attempts `update(/users/{uid}, { role: 'admin' })` -> **DENIED**.
2. **Boy Self-Activation / Shadow Key Injection**: Pending minor attempts `update(/users/{uid}, { status: 'active' })` or injects `instructorAuthorized: true` -> **DENIED**.
3. **Spoofed Guardian Link**: Random signed-in user attempts `create(/guardianLinks/fake, { status: 'verified', guardianId: auth.uid, boyId: victimUid })` -> **DENIED**.
4. **Unassigned Mentor Roster & Question Snooping**: Mentor A tries to `get(/memberProfiles/boyInCircleB)` or `list(/questions)` across all circles -> **DENIED**.
5. **Unauthorized Safeguarding Read**: Standard mentor, partner, or non-cleared coordinator tries to `get(/safeguardingCases/case1)` or `list(/concernReports)` -> **DENIED**.
6. **Unpublished CMS & Draft Course Module Leakage**: Unauthenticated visitor tries to `get(/programmes/draftProg)` or `get(/courseModules/draftCourseModule)` -> **DENIED**.
7. **Mentor Blanket Event PII Enumeration**: Mentor tries to `list(/eventRegistrations)` or `list(/memberProfiles)` across all boys -> **DENIED**.
8. **Suspended User Write / Custom Claim Stale Token**: Suspended user (even with non-expired custom claims) tries to post a `questions` doc or update `users/{uid}` -> **DENIED**.
9. **Audit Log Client Spoofing / Tampering**: Even an admin/coordinator tries to `create`, `update`, or `delete` `/auditLogs/{id}` from client SDK -> **DENIED**.
10. **Consent Record Deletion & Unconsented Minor Enrolment**: Any user tries to `delete(/consentRecords/{id})`, or pending minor creates `courseEnrollments` with `guardianConsentVerified: false` -> **DENIED**.
11. **LMS Answer Key & Private Storage Access**: Enrolled learner tries to `get(/assessmentAnswerKeys/q1)` or unenrolled user tries to read `storage:/lms/courses/{courseId}/modules/{moduleId}/lesson.mp4` -> **DENIED**.
12. **Public Child Avatar / Oversized Upload**: Unauthenticated user tries to read `storage:/avatars/{minorUid}/photo.jpg` or uploads >5MB non-image file -> **DENIED**.
