# Boy Child Association (BCA) Uganda — Community & Safeguarding Platform

**Website:** https://boy-child-association.ai.studio/  
**Motto:** Standing Up As A Man  
**Mission:** Support, unite, guide, and empower the boy child across Uganda (ages 5–35) through supervised community mentorship circles, life skills, vocational crafts, and rigorous child safeguarding.  
**Community WhatsApp:** `0732320190` (`+256732320190`) · **Uganda Child Helpline:** Toll-free `116` · **Police CFPU:** `0800 199 699`

---

## Architecture & Tech Stack
- **Frontend**: React 19 + TypeScript (strict mode), Vite 8, Tailwind CSS v4, React Router v7 (lazy-loaded routes)
- **Forms & Validation**: React Hook Form + Zod (`@hookform/resolvers/zod`), `DOMPurify`
- **State & Caching**: TanStack Query + React Context + privacy-hardened Workbox PWA (`vite-plugin-pwa`)
- **Backend & Security**: Firebase Authentication (Email/Password, Google, Phone OTP), Cloud Firestore (`ai-studio-boychildassociat-e2cf5f8e-ec8b-4c04-89e0-7eec41b5c3d0`), Cloud Storage, App Check (reCAPTCHA Enterprise), Cloud Functions (`functions/src/index.ts`)
- **Testing & Quality**: Vitest 5, React Testing Library, `@firebase/eslint-plugin-security-rules`, `@firebase/rules-unit-testing`

---

## Firestore Data Schema (`firebase-blueprint.json`)
Core community, safeguarding, and Online Skilling LMS collections designed with `createdAt`, `updatedAt`, and `createdBy` fields:
`users`, `memberProfiles`, `guardianLinks`, `guardianLinkSecrets` (server-only), `consentRecords`, `membershipApplications`, `mentorApplications`, `mentorReferees`, `partners`, `partnerApplications`, `mentorshipCircles`, `circleMemberships`, `sessions`, `attendance`, `goals`, `questions`, `learningResources`, `announcements`, `events`, `eventRegistrations`, `notifications`, `concernReports`, `safeguardingCases`, `auditLogs`, `systemSettings`, `newsletterSubscribers`, `dataProtectionRequests`, `membershipVerifications`, plus LMS collections (`courses`, `courseModules`, `courseLessons`, `courseAssets`, `instructorAssignments`, `courseEnrollments`, `lessonProgress`, `courseSessions`, `zoomMeetings`, `zoomMeetingSecrets`, `sessionAttendance`, `assessments`, `assessmentQuestions`, `assessmentAnswerKeys`, `assessmentAttempts`, `assignmentSubmissions`, `certificates`, `certificateVerifications`, `learningNotifications`).

---

## Role & Permission Matrix (`security_spec.md`)

| Role | Age / Verification | Key Access & Boundaries |
| --- | --- | --- |
| `boy` (Child 5–17) | Guardian consent locked until verified | Member Hub (`/hub`), Goals, Circle Q&A, Calendar & Attendance, Profile, DPPA export, Report Concern. Cannot access circles or courses before consent or view directories. |
| `boy` (Young Adult 18–35) | Self-consent | Full Member Hub, vocational programmes, Online Skilling LMS, peer leadership track, Report Concern. |
| `guardian` | Adult | Guardian Portal (`/guardian`), cryptographically hashed `BCA-XXXXXX` child linking, grant/withdraw consent (cascades to pause minor access), attendance history, notifications, DPPA requests. |
| `mentor` | Two verified referees + clearance | Mentor Portal (`/mentor`), assigned circles ONLY (`leadMentorId` / `coMentorIds`), attendance register, session planner, supervised Q&A (no 1:1 minor DM or minor PII). |
| `partner` | Verified institution | Partner Portal (`/partner`), School Vanguard Club charter, event collaboration proposals, published events. |
| `coordinator` | Staff role | Coordinator Console (`/coordinator`), membership/mentor/partner vetting, circle matching, analytics. **Safeguarding cases require explicit `safeguardingCleared` claim.** |
| `instructor` | LMS instructor / authorized mentor | Instructor Console (`/instructor`), course creation/drafts, assigned course lessons/assessments/Zoom scheduling/grading. |
| `learning_manager` | LMS oversight | Learning Manager Console (`/learning-manager`), course publication approvals, instructor assignments, enrolment reviews, Zoom integration setup, certificate governance. |
| `admin` | Elevated governance (`mukuladavid6@gmail.com`) | Full Admin Console (`/admin`), RBAC role & clearance assignment, account suspension with token revocation, Safeguarding Cases, Admin CMS, Audit Log exports (CSV/JSON). |

---

## Environment Variables (`.env.example`)
Copy `.env.example` to `.env.local` and supply project values:
- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID` (`boy-child-association-9a36f`)
- `VITE_FIREBASE_DATABASE_ID` (`ai-studio-boychildassociat-e2cf5f8e-ec8b-4c04-89e0-7eec41b5c3d0`)
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`
- `VITE_FIREBASE_MEASUREMENT_ID`
- `VITE_FIREBASE_RECAPTCHA_SITE_KEY`
- `VITE_USE_DEMO_STORE` (`"false"` in production; `"true"` only in local development)
- Server-side Cloud Functions secrets (Secret Manager / `functions/.env`, never `VITE_`-prefixed): `GUARDIAN_LINK_PEPPER`, `ZOOM_ACCOUNT_ID`, `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_WEBHOOK_SECRET_TOKEN`

---

## Firebase Deployment, Emulators & Verification Commands

```bash
# 1. Install frontend & Cloud Functions dependencies
npm install
cd functions && npm install && cd ..

# 2. Validate Firestore Security Rules & run TypeScript / Unit Test checks
npx eslint --config eslint.rules.config.mjs firestore.rules
npx vitest run
npm run lint
npm run build

# 3. Run Firebase Emulator Security Rules tests (requires Java 17+ and firebase-tools)
firebase emulators:exec --only firestore,storage "npm run test:rules"

# 4. Deploy Firestore Rules, Storage Rules, and Cloud Functions (Blaze plan required for Functions)
firebase use boy-child-association-9a36f
firebase deploy --only firestore:rules,firestore:indexes,storage
cd functions && npm run build && cd ..
firebase deploy --only functions
```

---

## Completed Deliverables Summary
1. React 19 + TypeScript strict (`"strict": true`) + Vite 8 + Tailwind CSS v4 frontend with all public and protected routes.
2. Complete Firestore blueprint (`firebase-blueprint.json`) and strict TypeScript types (`src/types/index.ts`).
3. Production `firestore.rules` audited cleanly by `@firebase/eslint-plugin-security-rules` (0 errors, 0 warnings) and deployed to the named Firestore database.
4. Hardened `storage.rules` protecting minor avatars, verification uploads, safeguarding evidence, and enrolled-only LMS media via cross-service Firestore checks.
5. Trusted Cloud Functions in `functions/src/index.ts` enforcing transactions, merged custom claims (`role`, `safeguardingCleared`, `instructorAuthorized`, `suspended`), token revocation on suspension, cryptographic guardian link verification (`guardianLinkSecrets`), consent-withdrawal cascading, rate limits, and audit logging.
6. Comprehensive Role & Permission Matrix (`security_spec.md`).
7. Firebase Authentication with email verification/resend, password reset, Google Sign-In, Uganda Phone OTP integration, REST connectivity fallback for blocked WebChannel networks, and suspension blocking.
8. Eight functional role portals: Member Hub (5–17 vs 18–35), Guardian Portal, Mentor Portal, Partner Portal, Coordinator Console, Instructor Console, Learning Manager Console, and Admin Console.
9. Admin CMS Editor (`CmsEditorTab.tsx`) supporting Draft / Preview / Published / Archived workflows for programmes, events, announcements, resources, stats, and FAQs.
10. Child Safeguarding & Case Management queue (`safeguardingCases`), access audit logging, zero 1:1 minor DMs, Sauti 116 & Police CFPU escalation guidance.
11. Uganda DPPA 2019 & Children Act Cap 59 architecture documentation (`docs/PRIVACY_AND_SECURITY.md`), personal JSON export, correction/deletion requests, logout cache/store purging, and explicit newsletter opt-in.
12. `firebase.json` emulator & multi-target deployment configuration, updated `.env.example`, and automated security test suites (`src/tests/`).

## Remaining Limitations & Manual Configuration Requirements
- **Firebase Cloud Functions & Storage Rules Deployment**: `functions/src/index.ts` and `storage.rules` require running `firebase deploy --only functions,storage` on a project upgraded to the Firebase **Blaze** plan. Until deployed, `tryCallable()` gracefully falls back where supported while keeping production rules enforced.
- **Zoom & Secret Manager Provisioning**: Configure `ZOOM_ACCOUNT_ID`, `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_WEBHOOK_SECRET_TOKEN`, and optional `GUARDIAN_LINK_PEPPER` in Firebase Secret Manager prior to deploying Cloud Functions.
- **Phone Auth & App Check Activation**: Enabling SMS OTP sign-in and enforcing reCAPTCHA Enterprise App Check requires registering authorized domains and the reCAPTCHA site key in the Firebase Console (`Authentication -> Sign-in method` and `App Check`).
- **Local Emulator Rules Execution**: Running `@firebase/rules-unit-testing` against live Firebase Emulators requires a Java runtime (`java` >= 17) on the test runner host.
- **Legal Compliance Audits**: Software controls facilitate DPPA 2019 and Children Act Cap 59 workflows, but full compliance requires organizational registration with Uganda PDPO and human verification of background checks.

