# Security Summary

**Reviewed Files**: 19
**Issues Resolved**: 16

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Post-Auth DB Routing & Network Hang | `src/lib/firebase/config.ts` | 29, 195 | An environment value of `"(default)"` could override the named Firestore database ID, and `enableNetwork(db)` had no timeout when WebChannel stalled. | High | Fixed | Guarded `resolveFirestoreDatabaseId()` against `"(default)"` overriding a valid named DB and wrapped `enableNetwork(db)` in a 1500ms `Promise.race` timeout. |
| Post-Login Profile Stalls | `src/lib/firebase/firebase.ts` | 210, 260 | When WebChannel streaming stalled with `unavailable`, `getDoc`/`setDoc` failed on `users/{uid}` even when HTTPS Firestore endpoints were reachable. | High | Fixed | Added authenticated Firestore v1 REST fallback (`fetchUserDocViaRest` and `createUserDocViaRest`) using the user's ID token and server `REQUEST_TIME` transforms. |
| Auth Connectivity State Race | `src/hooks/useAuth.tsx` | 211 | A stale connection probe sequence left `"Checking Database Connection..."` spinning and blocked retry buttons during sign-in errors. | Medium | Fixed | Synchronized connection sequence tokens, bounded `ensureFirestoreNetworkEnabled(1500)`, and parallelized probe + profile recovery on retry. |
| Session & Cache Hygiene | `src/hooks/useAuth.tsx` | 240, 380 | Signing out left previous role records in TanStack Query and in-memory `mockStore` caches. | High | Fixed | Added `mockStore.resetSensitiveSessionData()` and `clearAppQueryCache()` on sign-out and unauthenticated state transitions. |
| Unscoped Client Listeners | `src/lib/firebase/firebase.ts` | 1060, 1423 | Mentor listeners used `in` or `leadMentorId` queries instead of assigned-circle equality filters matching security rules, omitting co-mentors or causing query rule rejections. | High | Fixed | Converted mentor and directory listeners to per-circle equality queries (`where('circleId', '==', cid)`) for both `leadMentorId` and `coMentorIds`. |
| PWA Cache Boundary | `vite.config.ts` | 105 | Workbox `NetworkOnly` rules covered specific Firebase hosts without a general `googleapis.com` catch-all fallback. | Medium | Fixed | Added a catch-all `NetworkOnly` runtime rule for `*.googleapis.com` API endpoints after public Google Fonts caching. |
| Mentor & Minor Record Isolation | `firestore.rules` | 383, 630, 753, 799 | Unrestricted or broad read/query paths could expose minor profiles, sessions, event registrations, or draft course modules beyond assigned personnel. | High | Fixed | Deployed Eight Pillars rules enforcing `isNotSuspended()`, `isActiveAccount()`, `isMentorOfCircle(...)`, `isVerifiedGuardianOf(...)`, schema field allowlists, and `auditLogs` write lockout (`allow create, update, delete: if false`). |
| Guardian Challenge Code Disclosure | `functions/src/index.ts` | 260, 315 | `requestGuardianLink` stored plaintext challenge codes in `guardianLinks` and returned `verificationCode` directly to the caller. | High | Fixed | Dispatches codes exclusively to the child's inbox, stores salted HMAC-SHA256 hashes in server-only `guardianLinkSecrets`, verifies in constant time (`timingSafeEqual`), and returns `codeDispatched: true`. |
| Consent Withdrawal Cascade | `functions/src/index.ts` | 444 | `withdrawGuardianConsent` updated only `users/{boyId}` without pausing active minor circle memberships, member profiles, cards, or course enrolments. | High | Fixed | Batches consent withdrawal across `users`, `memberProfiles`, `membershipVerifications`, active `circleMemberships`, and minor `courseEnrollments`. |
| Custom Claim Clobbering & Suspension | `functions/src/index.ts` | 62, 600, 938, 965 | `setCustomUserClaims` overwrote prior claims (`role`, `safeguardingCleared`, `instructorAuthorized`) and `suspendUserAccount` did not revoke active refresh tokens or cascade. | High | Fixed | Added `updateUserCustomClaims` to merge claims safely, called `adminAuth.revokeRefreshTokens(targetUid)`, and cascaded suspension across profiles, cards, circles, and enrolments. |
| Co-Mentor Access & PII Audit Logs | `functions/src/index.ts` | 750, 770, 825, 1280 | `recordAttendance` and `submitProgressReport` checked only `leadMentorId`, and `submitConcernReport` logged reporter names into `auditLogs`. | Medium | Fixed | Added `assertMentorOfCircle()` supporting `leadMentorId` and `coMentorIds`, replaced `reporterName` in `auditLogs` with `'Anonymous Reporter'` / `'Authenticated Reporter'`, and added per-caller hashed rate limits. |
| Duplicate Referee & Assessment/Cert Bypass | `functions/src/index.ts` | 490, 2645, 2750 | Mentor applications allowed identical referee phone numbers; assessments did not verify `courseId`/published status; `issueCourseCertificate` skipped completion verification. | Medium | Fixed | Enforced distinct normalized referee phones, verified `assessment.courseId === courseId && assessment.status === 'published'`, and required course completion or an audited override reason for certificates. |
| Zoom API Error Exposure & Replay | `functions/src/index.ts` | 1422, 1732, 1826, 1950, 2162 | Raw upstream Zoom error bodies were returned in `HttpsError` messages, and `processZoomWebhook` did not validate timestamp freshness. | Medium | Fixed | Logged Zoom upstream errors server-side with generic client messages and enforced a 5-minute timestamp window in `processZoomWebhook`. |
| Storage LMS Media & Avatar Limits | `storage.rules` | 1, 140, 190 | LMS module media allowed `allow read: if isSignedIn()`, avatars allowed GIFs up to 10 MB without `uploaderUid` checks, and suspension was unchecked. | High | Fixed | Added `isNotSuspended()`, `hasUploaderUid()`, 5 MB JPEG/PNG/WebP avatar limits, and cross-service Firestore enrolment/instructor verification targeting the named Firestore database. |
| Storage Fail-Closed Submission Upload | `src/lib/firebase/storage.ts` | 257 | `uploadLmsSubmissionFile` returned metadata without uploading if Firebase was configured without an active user session. | Low | Fixed | Requires `auth.currentUser` before returning upload metadata when Firebase Storage is configured. |
| Missing Multi-Target Deploy Config | `firebase.json` | 1 | Repository lacked unified `firebase.json` wiring the named Firestore DB rules/indexes, Storage rules, Functions predeploy, and emulator ports. | Low | Fixed | Added `firebase.json` binding the named Firestore database, Storage rules, Cloud Functions, and emulator configuration. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Named DB Rules Validation & Deployment | `firestore.rules` | Passed `@firebase/eslint-plugin-security-rules` (0 errors, 0 warnings) and deployed to `boy-child-association-9a36f`. |
| Client Error Sanitization | `src/lib/firebase/diagnostics.ts` | Strips `authInfo`, UIDs, emails, and raw JSON from user-facing messages and accurately distinguishes network vs rule vs auth errors. |
| Private Secret Boundaries | `.env.example` | Server-side Cloud Functions secrets (`GUARDIAN_LINK_PEPPER`, `ZOOM_*`) remain strictly server-only without `VITE_` prefixes. |
| Zero 1:1 Minor DM | `src/lib/validation/schemas.ts` | Real-time safeguarding regex blocks Ugandan phone numbers, emails, and off-platform social handles in supervised Q&A. |

---

## PoC Verification

### 1. Guardian Challenge Code Non-Disclosure & Hash Verification
#### Summary
| Field | Value |
|---|---|
| Issue Type | Sensitive Verification Token Exposure |
| Impact | High |
| Affected File | `functions/src/index.ts:253` |
| Test Scenario | Guardian calls `requestGuardianLink({ boyEmailOrUid: 'boy_123', relationship: 'father', ... })` attempting to read back the child's one-time verification code and self-verify. |

#### How It Was Fixed
The challenge code is written solely to the child's private notification document while a salted HMAC-SHA256 digest is saved in server-only `guardianLinkSecrets`. `verifyGuardianLink` rejects callers other than the child (`data.boyId === caller.uid`) or coordinator/admin and compares codes in constant time via `timingSafeEqual`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Guardian invokes `requestGuardianLink` | Server generates `BCA-XXXXXX`, stores `'DISPATCHED_TO_CHILD'` in `guardianLinks` and HMAC hash in `guardianLinkSecrets` |
| 2 | Guardian receives callable response | Returns `{ linkId, boyId, status: 'pending_verification', codeDispatched: true }` with no code |
| 3 | Guardian calls `verifyGuardianLink` directly | `isAllowed` check at `functions/src/index.ts:327` throws `permission-denied` |

#### Conclusion
**Fix Verified** - A requesting guardian cannot retrieve or self-verify a child's challenge code.

---

### 2. Private LMS Course Media Access Control
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Enrolment Authorization on Storage Read |
| Impact | High |
| Affected File | `storage.rules:190` |
| Test Scenario | A signed-in user who is not enrolled in `course_101` attempts to download `lms/courses/course_101/modules/mod_1/lesson.mp4`. |

#### How It Was Fixed
Replaced `allow read: if isSignedIn();` with `isNotSuspended() && (isEnrolledLearner(courseId) || isCourseInstructor(courseId))` backed by cross-service `firestore.exists` / `firestore.get` lookups targeting the named Firestore database.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Non-enrolled authenticated user requests object in `/lms/courses/{courseId}/modules/{moduleId}/{fileName}` | Storage rule evaluates `isNotSuspended()` |
| 2 | `isEnrolledLearner(courseId)` checks `courseEnrollments/$(courseId + '_' + request.auth.uid)` in named DB | Document absent or status not in `['approved', 'enrolled', 'completed']` |
| 3 | `isCourseInstructor(courseId)` evaluates `instructorAssignments` / `courses` | Caller not assigned; Storage denies read |

#### Conclusion
**Fix Verified** - Only active enrolled learners, assigned instructors, learning managers, or admins can read private course media assets.

---

### 3. Self-Privilege Escalation & Suspended User Lockout
#### Summary
| Field | Value |
|---|---|
| Issue Type | Client Role Escalation & Session Persistence After Suspension |
| Impact | High |
| Affected File | `firestore.rules:341`, `functions/src/index.ts:965` |
| Test Scenario | New or existing `boy` user attempts to set `role: 'admin'` on `users/{uid}`, or a suspended user attempts mutations using a cached ID token. |

#### How It Was Fixed
`firestore.rules` restricts `users/{uid}` creation to least-privileged `role in ['boy', 'guardian']` with `diff(resource.data).affectedKeys().hasOnly(...)` blocking role/status updates, while `isNotSuspended()` checks both `request.auth.token.suspended` and live `users/{uid}.status != 'suspended'`. `suspendUserAccount` additionally revokes Firebase refresh tokens and cascades suspension status across profiles and memberships.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Client sends `{ role: 'admin', status: 'active' }` to `users/{uid}` | Rejected by `request.resource.data.role in ['boy', 'guardian']` and `affectedKeys().hasOnly(...)` |
| 2 | Admin calls `suspendUserAccount` | Updates `users`, `memberProfiles`, `membershipVerifications`, `circleMemberships`, `courseEnrollments`, sets `suspended: true` claim, disables Auth user, and calls `revokeRefreshTokens` |
| 3 | Suspended user attempts any Firestore/Storage/Cloud Function operation | Denied by `isNotSuspended()` / `getCallerContext()` (`permission-denied`) |

#### Conclusion
**Fix Verified** - Neither client mutations nor stale session tokens permit privilege escalation or post-suspension access.
