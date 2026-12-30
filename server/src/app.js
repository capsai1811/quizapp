import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { authMiddleware } from './middleware/auth.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { HttpError } from './lib/httpError.js';
import { moved } from './middleware/moved.js';
import { noStore, requireAppHeader, securityHeaders } from './middleware/security.js';
import { proctorAssets } from './middleware/proctorAssets.js';
import { authController } from './modules/auth/auth.controller.js';
import { authModel } from './modules/auth/auth.model.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { authService } from './modules/auth/auth.service.js';
import { createSessions } from './modules/auth/session.js';
import { attemptsModel } from './modules/attempts/attempts.model.js';
import { attemptRoutes, myQuizRoutes } from './modules/attempts/attempts.routes.js';
import { attemptsService } from './modules/attempts/attempts.service.js';
import { accountsModel } from './modules/accounts/accounts.model.js';
import { accountRoutes } from './modules/accounts/accounts.routes.js';
import { accountsService } from './modules/accounts/accounts.service.js';
import { backupRoutes } from './modules/backup/backup.routes.js';
import { backupService } from './modules/backup/backup.service.js';
import { classesModel } from './modules/classes/classes.model.js';
import { classesRoutes } from './modules/classes/classes.routes.js';
import { classesService } from './modules/classes/classes.service.js';
import { subjectRoutes } from './modules/subjects/subjects.routes.js';
import { profileRoutes } from './modules/profile/profile.routes.js';
import { questionsService } from './modules/quizzes/questions.service.js';
import { quizzesModel } from './modules/quizzes/quizzes.model.js';
import { quizRoutes } from './modules/quizzes/quizzes.routes.js';
import { quizzesService } from './modules/quizzes/quizzes.service.js';
import { createCodeforces } from './modules/coding/codeforces.js';
import { codingModel } from './modules/coding/coding.model.js';
import { codingRoutes, practiceRoutes } from './modules/coding/coding.routes.js';
import { labRoutes, myLabRoutes } from './modules/labs/labs.routes.js';
import { labsModel } from './modules/labs/labs.model.js';
import { labsService } from './modules/labs/labs.service.js';
import { codingService } from './modules/coding/coding.service.js';
import { proofModel } from './modules/coding/proof.model.js';
import { proofService } from './modules/coding/proof.service.js';
import { healthRoutes } from './modules/health/health.routes.js';
// The same small file store keeps proctoring photos and team files, each in its own folder.
import { photoStore, photoStore as fileStore } from './modules/proctoring/photoStore.js';
import { proctoringModel } from './modules/proctoring/proctoring.model.js';
import { integrityRoutes, reviewRoutes, watchRoutes } from './modules/proctoring/proctoring.routes.js';
import { reviewService } from './modules/proctoring/review.service.js';
import { watchService } from './modules/proctoring/watch.service.js';
import { reportsService } from './modules/results/reports.service.js';
import { rewardsModel } from './modules/rewards/rewards.model.js';
import { achievementRoutes, leaderboardRoutes, quizRankingRoutes } from './modules/rewards/rewards.routes.js';
import { rewardsService } from './modules/rewards/rewards.service.js';
import { settingsRoutes } from './modules/settings/settings.routes.js';
import { settingsService } from './modules/settings/settings.service.js';
import { teamAccess } from './modules/teams/access.js';
import { learningModel } from './modules/teams/learning.model.js';
import { learningService } from './modules/teams/learning.service.js';
import { teamsModel } from './modules/teams/teams.model.js';
import { myTeamRoutes, teamRoutes, workspaceRoutes } from './modules/teams/teams.routes.js';
import { teamsService } from './modules/teams/teams.service.js';
import { resultsModel } from './modules/results/results.model.js';
import { reportRoutes, resultRoutes } from './modules/results/results.routes.js';
import { resultsService } from './modules/results/results.service.js';

const CLIENT_DIST = fileURLToPath(new URL('../../client/dist', import.meta.url));

// Route groups per role. Later milestones add their routers here.
const FACULTY_AREAS = ['students', 'faculty', 'subjects', 'classes', 'quizzes', 'reports', 'settings', 'proctoring', 'teams', 'coding', 'labs', 'backup'];
const STUDENT_AREAS = ['my-quizzes', 'attempts', 'achievements', 'my-team', 'practice', 'lab'];

/** `codeforces` is replaced in tests, so they never call the real site. */
export function createApp({ config, db, codeforces = createCodeforces({ base: config.codeforcesApi }) }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  const model = authModel(db);
  const sessions = createSessions(config, model);
  const { requireSession, requirePasswordSet, requireRole } = authMiddleware(sessions);
  // Set once the rewards service exists; a failure to note a visit never stops a sign-in.
  let rewards;
  const visited = (user) => {
    if (user.role === 'student') rewards.visit(user.id).catch((error) => console.error('could not note a visit:', error.code || error.message));
  };
  const controller = authController({ service: authService({ config, model, sessions }), sessions, visited });

  app.use(securityHeaders(config));
  app.use(compression());
  // A replaced site shows where to go and takes nothing more.
  if (config.movedTo) app.use(moved(config));

  const api = express.Router();
  api.use(noStore);
  api.use('/health', healthRoutes(db));
  api.use(requireAppHeader);
  const smallJson = express.json({ limit: '100kb' });
  // Uploads and long exam papers have their own larger limit, applied after the sign-in and role checks.
  const ownLimit = /^\/((students|faculty|teams)\/upload|coding\/problems\/upload|teams\/tasks\/upload|quizzes\/\d+\/questions\/upload|attempts\/\d+\/(state|submit)|lab\/\d+\/(problems\/\d+|extra)|backup\/check)\/?$/;
  api.use((req, res, next) => (ownLimit.test(req.path) ? next() : smallJson(req, res, next)));
  api.use(cookieParser());
  api.use('/auth', authRoutes({ controller, requireSession }));

  const perUser = rateLimit({
    windowMs: 60_000,
    limit: 240,
    keyGenerator: (req) => `user:${req.user.id}`,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Slow down a little' },
  });
  api.use('/profile', requireSession, requirePasswordSet, perUser, profileRoutes(db, sessions));

  const accounts = accountsModel(db);
  const people = accountsService({ db, config, model: accounts, sessions });
  const quizModel = quizzesModel(db);
  const examModel = attemptsModel(db);
  const proctorModel = proctoringModel(db);
  const exams = attemptsService({ db, model: examModel, photos: proctorModel, timeZone: config.timeZone });
  rewards = rewardsService({ config, db, model: rewardsModel(db), exams, attempts: examModel });
  const store = photoStore(config.photoDir);
  const watch = watchService({ db, exams, attempts: examModel, model: proctorModel, store });
  const resultModel = resultsModel(db);
  const results = resultsService({ db, model: resultModel, quizzes: quizModel, exams });
  const review = reviewService({ db, model: proctorModel, quizzes: quizModel, questions: resultModel.questions, exams, store });
  // The server runs this on a timer; the tests call it directly.
  app.locals.purgePhotos = review.purgeExpired;
  const teamModel = teamsModel(db);
  const learnModel = learningModel(db);
  const access = teamAccess(teamModel);
  const codeModel = codingModel(db);
  // Screenshots sit in their own folder beside the team files, so one folder holds all uploads to back up.
  const proof = proofService({ db, model: proofModel(db), coding: codeModel, store: fileStore(join(config.fileDir, 'coding')), timeZone: config.timeZone });
  const coding = codingService({ db, model: codeModel, codeforces, proof, timeZone: config.timeZone });
  // Lab screenshots sit beside the coding ones, under the same folder that is backed up.
  const labs = labsService({ db, model: labsModel(db), store: fileStore(join(config.fileDir, 'lab')) });
  app.locals.sweepLabs = labs.sweep;
  // The server runs this on a timer too.
  app.locals.purgeShots = proof.purge;
  app.locals.checksDone = proof.checksDone;
  // Deleting a quiz or a student forever takes their files too. A failure here is retried by the timer.
  const erased = () => Promise.all([
    review.sweep().catch((error) => console.error('photo clean-up failed:', error.code || error.message)),
    proof.purge().catch((error) => console.error('screenshot clean-up failed:', error.code || error.message)),
    labs.sweep().catch((error) => console.error('lab screenshot clean-up failed:', error.code || error.message)),
  ]);
  // The server runs this on a timer; the tests call it directly.
  app.locals.checkCodeforces = coding.sweep;
  const learning = learningService({ config, db, model: learnModel, teams: teamModel, store: fileStore(config.fileDir), access, coding, codingModel: codeModel });
  const teams = teamsService({ config, db, model: teamModel, access, learning, learningModel: learnModel });
  const backups = backupService({ config, db, sessions });
  const routers = {
    teams: teamRoutes(teams),
    'my-team': myTeamRoutes(teams),
    coding: codingRoutes(coding, proof),
    practice: practiceRoutes(coding, proof),
    labs: labRoutes(labs),
    lab: myLabRoutes(labs),
    'my-quizzes': [myQuizRoutes(exams), quizRankingRoutes(rewards)],
    achievements: achievementRoutes(rewards),
    settings: settingsRoutes(settingsService(db)),
    attempts: [attemptRoutes(exams), watchRoutes(watch)],
    proctoring: reviewRoutes(review),
    quizzes: [resultRoutes(results), integrityRoutes(review), quizRoutes({ quizzes: quizzesService({ db, model: quizModel }), questions: questionsService({ db, model: quizModel }), results, erased })],
    reports: reportRoutes(reportsService({ model: resultModel, quizzes: quizModel, results, exams })),
    students: accountRoutes({ role: 'student', model: accounts, service: people, erased }),
    faculty: accountRoutes({ role: 'faculty', model: accounts, service: people, erased }),
    subjects: subjectRoutes(db),
    backup: backupRoutes({ backup: backups, sessions }),
    classes: classesRoutes(classesService({ db, model: classesModel(db), sessions })),
  };
  // A computer that keeps daily copies: no sign-in, only the BACKUP_TOKEN key. Off when it is not set.
  const pullLimit = rateLimit({ windowMs: 60 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'rate_limited', message: 'Too many backup downloads' } });
  const digest = (text) => createHash('sha256').update(String(text)).digest();
  api.get('/backup-pull', pullLimit, async (req, res) => {
    if (!config.backupToken) throw new HttpError(404, 'not_found', 'Not found');
    const given = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1];
    if (!given || !timingSafeEqual(digest(given), digest(config.backupToken))) throw new HttpError(401, 'bad_key', 'Wrong backup key');
    try {
      await backups.download({ id: null }, req.query, res);
    } catch (error) {
      if (res.headersSent) res.destroy(error);
      else throw error;
    }
  });
  api.use('/leaderboard', requireSession, requirePasswordSet, perUser, leaderboardRoutes(rewards, requireRole), notFound);
  api.use('/workspace', requireSession, requirePasswordSet, perUser, workspaceRoutes(teams, learning), notFound);
  for (const [role, areas] of [['faculty', FACULTY_AREAS], ['student', STUDENT_AREAS]]) {
    for (const area of areas) {
      const guards = [requireSession, requirePasswordSet, perUser, requireRole(role)];
      api.use(`/${area}`, ...guards, ...[routers[area] ?? []].flat(), notFound);
    }
  }
  api.use(notFound);

  app.use(`${config.basePath}/api`, api);

  // The built React app, when present (client arrives after the design is approved).
  const index = join(CLIENT_DIST, 'index.html');
  if (existsSync(index)) {
    const base = config.basePath || '/';
    app.use(`${config.basePath}/proctor`, proctorAssets(join(CLIENT_DIST, 'proctor')), notFound);
    // The screenshot reader for faculty: versioned files, kept by the browser like the proctor ones.
    app.use(`${config.basePath}/ocr`, proctorAssets(join(CLIENT_DIST, 'ocr')), notFound);
    // Python for a student's "Run", in their own browser.
    app.use(`${config.basePath}/pyodide`, proctorAssets(join(CLIENT_DIST, 'pyodide')), notFound);
    app.use(base, express.static(CLIENT_DIST, {
      index: false,
      setHeaders(res, path) {
        if (path.includes(`${join(CLIENT_DIST, 'assets')}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }));
    app.use(base, (req, res, next) => {
      if (req.method !== 'GET' || !req.accepts('html')) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(index);
    });
  }

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
